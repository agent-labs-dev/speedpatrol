import { existsSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import {
  type Benchmark,
  type Comparison,
  ConfigError,
  type Experiment,
  git,
  type LoadedConfig,
  type MetricComparison,
  newId,
  type Run,
  type Store,
  tryGit,
} from '@speedpatrol/core';
import { abCompare, checkoutLeased, prepare, removeCheckout, runTimed } from '@speedpatrol/probes';
import { comparisonMarkdown, formatPct } from '@speedpatrol/stats';
import { loadMeasuredConfig } from '../measured-config.js';
import { runRole } from '../session.js';
import { readInstructions } from '../tools/benchmarks.js';
import { profileDiffText } from '../tools/measure.js';
import { repoTools } from '../tools/repo.js';
import { optionalStr, str, tool } from '../tools/schema.js';

const SYSTEM = `You are the optimizer of Speedpatrol, a team of agents that keeps an app fast.
You work in your own git worktree (the current directory), on a branch made for you. Your job: make one benchmark faster without making anything else slower, with a change a reviewer would merge.

How to work:
1. get_target shows the primary metric, latest numbers, CPU hotspots, remaining working time, and the exact enforced policy (allowed paths, required checks, and protected paths). Read the enforced policy before choosing a hypothesis: only tracked files matching allowed paths (exact files or directory prefixes) may be changed, never protected paths, and no untracked files may remain. Trace what the primary metric actually times, including its wait conditions; a CPU hotspot alone is not evidence that removing it can clear the improvement threshold.
2. Call set_hypothesis with one hypothesis (e.g. "loadOrders queries once per row; batch it") and why it can materially improve the primary metric. If an idea requires editing files outside allowed paths, do not edit disallowed files and do not stop: note those files for your final summary and immediately pick the next hypothesis that fits within allowed paths. Prefer algorithmic and I/O fixes (N+1 queries, repeated work, oversized payloads, blocking calls, needless re-renders) over micro-tuning or speculative import rewrites.
3. Edit only files matching allowed paths. Keep behaviour identical, keep the change small, and run the exact required checks listed in the enforced policy before finishing a candidate for publication. Call check_policy to verify path compliance before costly validation or measurement. Do not fix unrelated lint or test failures.
4. Call measure_change to A/B your worktree against the base. It checks the path policy first, then prepares both sides and measures one round without profiling. Wait without editing files or running builds, tests or other CPU-heavy work during measurement.
5. When the primary metric improves without collateral regressions and the required checks pass, call finish promptly: Speedpatrol runs a separate full A/B verification after the session, outside your working-time limit. Do not spend the remaining budget remeasuring an unchanged candidate. For an unchanged or regressed result, revert it before trying a different hypothesis, and keep testing distinct in-policy hypotheses while the remaining time covers the last A/B duration plus edits, required checks and finish. Only call finish with no change after you have tested at least one in-policy candidate or the remaining working time cannot cover another attempt; revert unsuccessful edits and explain every tested candidate and any blocked out-of-policy paths.

Call finish with a title and what changed. The title says what the code change does, for a reviewer who does not know the benchmark. Do not commit, push or open a PR: Speedpatrol verifies and publishes.

The measurement and the declared checks and path policy decide whether the change is kept: an improvement smaller than the threshold, any regression elsewhere, failed checks, or undeclared changes discards it.`;

function normalizePolicyPath(entry: string): string {
  return entry
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
}

function isValidPolicyPath(entry: string): boolean {
  if (!entry || entry.startsWith('/') || entry.startsWith('\\') || /^[A-Za-z]:/.test(entry)) return false;
  const clean = normalizePolicyPath(entry);
  if (!clean || clean === '.') return false;
  return clean.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function pathMatchesEntry(repoPath: string, entry: string): boolean {
  const normalized = normalizePolicyPath(repoPath);
  const clean = normalizePolicyPath(entry);
  if (!normalized || !clean) return false;
  return normalized === clean || normalized.startsWith(`${clean}/`);
}

function policyDescription(
  allowedPaths: readonly string[],
  checks: readonly string[],
  protectedPaths: ReadonlySet<string>,
): string {
  const list = (items: readonly string[]) => (items.length ? items.map((item) => `- ${item}`).join('\n') : '- (none)');
  return [
    '## Enforced policy',
    'Only tracked files matching Allowed paths (exact file or directory prefix) may be modified, never Protected paths, and no untracked files may remain. If an idea requires files outside Allowed paths, do not edit disallowed files and do not stop: skip that idea, note those files for your final summary, and test the next hypothesis inside Allowed paths while working time remains.',
    '',
    '### Allowed paths',
    list(allowedPaths),
    '',
    '### Required checks',
    list(checks),
    '',
    '### Protected paths (never edit)',
    list([...protectedPaths].sort()),
  ].join('\n');
}

async function worktreePolicyViolation(
  worktree: string,
  allowedPaths: readonly string[],
  protectedPaths: ReadonlySet<string>,
  configGuards: readonly string[],
): Promise<string | undefined> {
  const status = await git(worktree, ['status', '--porcelain', '--untracked-files=all']);
  const untracked = status
    .split('\n')
    .filter((line) => line.startsWith('?? '))
    .map((line) => line.slice(3));
  if (untracked.length > 0) {
    return `Untracked scratch files in experiment: ${untracked.join(', ')}`;
  }
  const [workingDiff, stagedDiff] = await Promise.all([
    git(worktree, ['diff', '--no-renames', '--name-only', 'HEAD']),
    git(worktree, ['diff', '--no-renames', '--cached', '--name-only', 'HEAD']),
  ]);
  const changedTracked = new Set([...workingDiff.split('\n'), ...stagedDiff.split('\n')].filter(Boolean));
  const protectedHits = [...changedTracked].filter(
    (path) =>
      [...protectedPaths].some((protectedPath) => pathMatchesEntry(path, protectedPath)) ||
      configGuards.some((guard) => pathMatchesEntry(path, guard)),
  );
  if (protectedHits.length > 0) {
    return `Changed paths hit protectedPaths: ${protectedHits.join(', ')}`;
  }
  const invalidPaths = [...changedTracked].filter(
    (path) => !allowedPaths.some((allowed) => pathMatchesEntry(path, allowed)),
  );
  if (invalidPaths.length > 0) {
    return `Changed paths are outside allowedPaths: ${invalidPaths.join(', ')}`;
  }
  return undefined;
}

function targetDescription(benchmark: Benchmark, run: Run | undefined): string {
  const result = run?.results.find((item) => item.benchmark === benchmark.id);
  const metrics = result
    ? Object.entries(result.metrics)
        .map(
          ([name, series]) =>
            `${name}: median ${series.summary.median.toFixed(2)} ${series.unit}, p95 ${series.summary.p95.toFixed(2)}`,
        )
        .join('\n')
    : 'not measured yet';
  return `# Target\n\n${JSON.stringify(benchmark, null, 2)}\n\n## Primary metric\n${result?.primary ?? benchmark.primary ?? 'Not measured yet.'}\n\n## Latest numbers\n${metrics}\n\n## Profile\n${profileDiffText(undefined, run, benchmark.id)}`;
}

/**
 * The first line, cut to 60 characters at a word boundary: one subject for the
 * commit and the PR. A capital first word is lowered, as commitlint's
 * subject-case wants; an identifier such as `HTTP` or `MyCache` is kept.
 */
export function subject(text: string): string {
  const line = text
    .split('\n')[0]!
    .trim()
    .replace(/^[A-Z][a-z]*\b/, (word) => word.toLowerCase());
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  const space = cut.lastIndexOf(' ');
  return (space > 20 ? cut.slice(0, space) : cut).trimEnd();
}

/** Explains the measured gate that failed, so more evidence is not mistaken for a small effect. */
export function rejectionReason(target: MetricComparison | undefined, min: number, alpha: number): string {
  if (!target || target.verdict === 'missing') return 'The target was not measured.';
  const change = formatPct(target.deltaPct);
  if (target.pValue >= alpha || (target.ci[0] <= 0 && target.ci[1] >= 0)) {
    return `The target change (${change}) is not statistically conclusive (p=${target.pValue.toPrecision(3)}, confidence interval ${formatPct(target.ci[0])} to ${formatPct(target.ci[1])}). Collect more independent rounds.`;
  }
  return `The target did not meet the ${(min * 100).toFixed(0)}% improvement requirement (${target.verdict}, ${change}).`;
}

export type OptimizerResult = { experiment: Experiment; comparison?: Comparison };

/**
 * One experiment: a worktree, an optimizer session, then a verification that
 * is all code. The final A/B covers the target and every critical benchmark,
 * so a speed-up that slows a critical path is rejected.
 */
export async function runOptimizer(options: {
  loaded: LoadedConfig;
  store: Store;
  benchmark: Benchmark;
  baseSha: string;
  baseRun?: Run;
  log: (line: string) => void;
}): Promise<OptimizerResult> {
  const { loaded: sourceLoaded, store, log } = options;
  if (await tryGit(sourceLoaded.source, ['status', '--porcelain', '--untracked-files=all'])) {
    const experiment = {
      id: newId(),
      target: { benchmark: options.benchmark.id, metric: '' },
      status: 'rejected' as const,
      reason: 'The source checkout has uncommitted changes.',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      branch: '',
      worktree: '',
      baseSha: options.baseSha,
    };
    await store.saveExperiment(experiment);
    return { experiment };
  }
  const loaded = await loadMeasuredConfig(sourceLoaded, store, options.baseSha);
  const base = await checkoutLeased(sourceLoaded.source, store, options.baseSha);
  try {
    const benchmark = loaded.benchmarks.find((item) => item.id === options.benchmark.id);
    if (!benchmark) {
      throw new ConfigError(`Benchmark ${options.benchmark.id} is absent from the measured policy.`);
    }
    const config = loaded.config.agents.optimizer;
    const protectedPaths = new Set(loaded.benchmarks.flatMap((item) => item.protectedPaths));
    const id = newId();
    const branch = `speedpatrol/speedup-${benchmark.id.replace(/[^a-z0-9-]+/g, '-')}-${id.slice(-4)}`;
    const worktree = store.workspacePath('worktrees', id);
    const verificationDir = store.workspacePath('worktrees', `${id}-verify`);
    const verificationBaseDir = store.workspacePath('worktrees', `${id}-verify-base`);
    const now = () => new Date().toISOString();
    let experiment: Experiment = {
      id,
      target: {
        benchmark: benchmark.id,
        metric: options.baseRun?.results.find((r) => r.benchmark === benchmark.id)?.primary ?? '',
      },
      status: 'proposed',
      createdAt: now(),
      updatedAt: now(),
      branch,
      worktree,
      baseSha: options.baseSha,
    };
    const save = async (patch: Partial<Experiment>) => {
      experiment = { ...experiment, ...patch, updatedAt: now() };
      await store.saveExperiment(experiment);
    };
    const rawConfigFile = relative(loaded.source, `${loaded.dir}/speedpatrol.yml`);
    const configInRepo = rawConfigFile !== '..' && !rawConfigFile.startsWith(`..${sep}`) && !isAbsolute(rawConfigFile);
    const configFile = configInRepo ? normalizePolicyPath(rawConfigFile) : undefined;
    const configDir = configInRepo ? normalizePolicyPath(relative(loaded.source, loaded.dir)) : undefined;
    const configGuards = [
      ...new Set(['.speedpatrol', ...(configDir ? [configDir] : []), ...(configFile ? [configFile] : [])]),
    ];
    if (
      config.checks.length === 0 ||
      config.allowedPaths.length === 0 ||
      benchmark.measures.length === 0 ||
      benchmark.measures.some((path) => !isValidPolicyPath(path)) ||
      [...protectedPaths].some((path) => !isValidPolicyPath(path)) ||
      config.allowedPaths.some(
        (path) =>
          !isValidPolicyPath(path) ||
          !benchmark.measures.some((measured) => pathMatchesEntry(path, measured)) ||
          [...protectedPaths].some((protectedPath) => pathMatchesEntry(path, protectedPath)) ||
          configGuards.some((guard) => pathMatchesEntry(path, guard) || pathMatchesEntry(guard, path)),
      )
    ) {
      await save({ status: 'rejected', reason: 'Optimizer checks and allowedPaths must be declared.' });
      return { experiment };
    }
    await save({});
    await git(loaded.source, ['worktree', 'add', '-b', branch, worktree, options.baseSha]);
    const critical = loaded.benchmarks.filter((b) => b.critical && b.id !== benchmark.id).map((b) => b.id);
    const guard = [benchmark.id, ...critical];
    try {
      await prepare(loaded, worktree, log);
      if (await git(worktree, ['diff', '--no-renames', '--name-only', 'HEAD'])) {
        await save({ status: 'rejected', reason: 'Preparation modified tracked files before the optimizer started.' });
        return { experiment };
      }
      const deadline = Date.now() + config.timeoutMinutes * 60_000;
      const remaining = () =>
        `Working time remaining: ${Math.max(0, (deadline - Date.now()) / 60_000).toFixed(1)} minutes.`;
      const policy = policyDescription(config.allowedPaths, config.checks, protectedPaths);
      const target = () =>
        `${policy}\n\n## Working budget\n${remaining()}\nSession limit: ${config.timeoutMinutes} minutes. Final A/B verification runs after finish.\n\n## Improvement requirements\n${JSON.stringify(loaded.config.thresholds)}\nOptimizer minimum improvement: ${(config.minImprovement * 100).toFixed(1)}%. The primary metric must also receive an improvement verdict.\n\n${targetDescription(benchmark, options.baseRun)}`;
      let hypothesis: string | undefined;
      let measurements = 0;
      let emptyFinishRefused = false;
      const tools = [
        tool(
          'get_target',
          'The benchmark, primary metric, latest numbers, CPU hotspots, enforced policy (allowed paths, required checks, protected paths), improvement requirements and remaining working time.',
          {},
          [],
          async () => ({ text: target() }),
        ),
        tool(
          'check_policy',
          'Read-only check of your current worktree edits against the enforced allowedPaths and untracked-file policy before running checks or measurement.',
          {},
          [],
          async () => {
            const violation = await worktreePolicyViolation(
              worktree,
              config.allowedPaths,
              protectedPaths,
              configGuards,
            );
            if (violation) {
              return {
                text: `Policy violation: ${violation}\nAllowed paths: ${config.allowedPaths.join(', ')}`,
                summary: 'Policy violation detected.',
              };
            }
            const changed = (await git(worktree, ['diff', '--no-renames', '--name-only', 'HEAD']))
              .split('\n')
              .filter(Boolean);
            return {
              text:
                changed.length > 0
                  ? `Policy OK. Changed allowed paths: ${changed.join(', ')}`
                  : `Policy OK (no changes yet). Allowed paths: ${config.allowedPaths.join(', ')}`,
              summary: 'Policy OK.',
            };
          },
        ),
        tool(
          'measure_change',
          'A/B measure your worktree against the base commit, for the target and the critical benchmarks. Checks path policy first and returns duration and remaining working time. Keep the machine idle while it runs.',
          {},
          [],
          async () => {
            const violation = await worktreePolicyViolation(
              worktree,
              config.allowedPaths,
              protectedPaths,
              configGuards,
            );
            if (violation) {
              return {
                text: `Refused to measure: ${violation}\nAllowed paths: ${config.allowedPaths.join(', ')}\nRevert disallowed changes or remove untracked files before measuring.`,
                summary: 'Blocked by path policy.',
              };
            }
            const started = Date.now();
            const { comparison } = await abCompare({
              loaded,
              store,
              base: { label: 'base', dir: base.dir },
              head: { label: 'experiment', dir: worktree },
              only: guard,
              rounds: 1,
              profile: false,
              log,
            });
            measurements++;
            return {
              text: `${comparisonMarkdown(comparison)}\n\nA/B duration: ${((Date.now() - started) / 60_000).toFixed(1)} minutes. ${remaining()}\nFinish a promising candidate for full verification; revert unsuccessful edits and try another in-policy hypothesis while time remains.`,
              summary: `Measured: ${comparison.verdict}.`,
            };
          },
          { exclusive: true },
        ),
        tool('git_diff', 'Your changes so far.', {}, [], async () => ({
          text: (await tryGit(worktree, ['diff', 'HEAD'])) || 'No changes yet.',
        })),
        tool(
          'set_hypothesis',
          'Record the hypothesis you are testing.',
          { hypothesis: { type: 'string', description: 'One or two sentences.' } },
          ['hypothesis'],
          async (input) => {
            hypothesis = optionalStr(input, 'hypothesis');
            await save({ hypothesis });
            return { text: 'Recorded.' };
          },
        ),
        ...repoTools(worktree),
        tool(
          'finish',
          'Finish with a title and the change.',
          {
            title: {
              type: 'string',
              description:
                'What the code change does, in the imperative and under 60 characters, e.g. "batch the order lookups in loadOrders". No metric names or numbers: Speedpatrol adds the measured speed-up.',
            },
            summary: { type: 'string', description: 'What you changed and why it is faster, for the reviewer.' },
          },
          ['title', 'summary'],
          async (input) => {
            const summary = str(input, 'summary');
            const clean = !(await tryGit(worktree, ['status', '--porcelain', '--untracked-files=all']));
            if (clean && measurements === 0 && !emptyFinishRefused && deadline - Date.now() > 60_000) {
              emptyFinishRefused = true;
              return {
                text: `Refused to finish yet: no in-policy candidate has been measured and ${remaining()} Do not stop because an idea needed files outside Allowed paths. Pick the next hypothesis that fits within Allowed paths (${config.allowedPaths.join(', ')}), implement it, and run measure_change. Call finish again only if no further in-policy idea can be tested in the remaining time.`,
                done: false,
                summary: 'No candidate measured yet; test the next in-policy idea.',
              };
            }
            await save({ title: subject(str(input, 'title')), summary });
            return { text: summary, done: true, summary: 'Finished.' };
          },
        ),
      ];
      const outcome = await runRole({
        role: 'optimizer',
        use: config.use,
        system: `${SYSTEM}\n\n# App guide\n\n${await readInstructions(loaded)}`,
        prompt: `Make \`${benchmark.id}\` faster.\n\n${target()}`,
        tools,
        maxSteps: config.maxSteps,
        timeoutMinutes: config.timeoutMinutes,
        budgetUsd: config.budgetUsd,
        workdir: worktree,
        store,
        secrets: loaded.config.app.secrets.map((name) => process.env[name] ?? '').filter(Boolean),
        log,
      });
      if (outcome.stop !== 'done') {
        await save({ status: 'failed', reason: outcome.error });
        return { experiment };
      }
      if (!(await tryGit(worktree, ['status', '--porcelain', '--untracked-files=all']))) {
        await save({ status: 'rejected', reason: 'The optimizer made no change.' });
        return { experiment };
      }
      const violation = await worktreePolicyViolation(worktree, config.allowedPaths, protectedPaths, configGuards);
      if (violation) {
        await save({ status: 'rejected', reason: violation });
        return { experiment };
      }
      const candidateDiff = await git(worktree, ['diff', '--binary', 'HEAD']);
      await git(worktree, ['add', '--update']);
      // Supply a fallback identity only when the repo has none. Git controls signing.
      const identity = (await tryGit(worktree, ['config', 'user.email']))
        ? []
        : ['-c', 'user.name=Speedpatrol', '-c', 'user.email=speedpatrol@users.noreply.github.com'];
      await git(worktree, [
        ...identity,
        'commit',
        '-q',
        '-m',
        `perf(${loaded.config.agents.optimizer.commitScope ?? benchmark.id}): ${subject(experiment.title ?? hypothesis ?? experiment.summary ?? 'speed up')}`,
        '-m',
        `${experiment.summary ?? ''}\n\nProposed by the Speedpatrol optimizer.`,
      ]);
      if (
        (await git(worktree, ['status', '--porcelain', '--untracked-files=all'])) ||
        (await git(worktree, ['diff', '--binary', options.baseSha, 'HEAD'])) !== candidateDiff
      ) {
        await save({ status: 'rejected', reason: 'Repository hooks modified the validated experiment.' });
        return { experiment };
      }
      const headSha = await git(worktree, ['rev-parse', 'HEAD']);
      await save({ status: 'measuring', headSha });
      await git(loaded.source, ['worktree', 'add', '--detach', verificationDir, headSha]);
      await prepare(loaded, verificationDir, log);
      if (
        (await git(verificationDir, ['status', '--porcelain', '--untracked-files=all'])) ||
        (await git(verificationDir, ['rev-parse', 'HEAD'])) !== headSha
      ) {
        await save({ status: 'rejected', reason: 'Preparation modified the committed verification checkout.' });
        return { experiment };
      }
      for (const command of config.checks) {
        try {
          const result = await runTimed({ command, cwd: verificationDir, timeoutMs: config.timeoutMinutes * 60_000 });
          if (result.timedOut || result.code !== 0) {
            throw new Error(
              result.timedOut ? `timed out after ${config.timeoutMinutes * 60_000}ms` : `exit ${result.code}`,
            );
          }
        } catch (error) {
          await save({ status: 'rejected', reason: `Optimizer check failed: ${command}: ${(error as Error).message}` });
          return { experiment };
        }
      }
      if (
        (await git(verificationDir, ['status', '--porcelain', '--untracked-files=all'])) ||
        (await git(verificationDir, ['rev-parse', 'HEAD'])) !== headSha
      ) {
        await save({ status: 'rejected', reason: 'Optimizer checks modified the experiment worktree.' });
        return { experiment };
      }
      await git(loaded.source, ['worktree', 'remove', '--force', verificationDir]);
      await git(loaded.source, ['worktree', 'add', '--detach', verificationDir, headSha]);
      await git(loaded.source, ['worktree', 'add', '--detach', verificationBaseDir, options.baseSha]);
      return await verify(loaded, store, experiment, verificationBaseDir, verificationDir, guard, save, log);
    } catch (error) {
      await save({ status: 'failed', reason: (error as Error).message });
      return { experiment };
    } finally {
      for (const dir of [verificationDir, verificationBaseDir]) {
        if (existsSync(dir)) await removeCheckout(loaded.source, dir);
      }
      // A rejected or failed experiment leaves nothing behind; an improved one
      // keeps its branch for the PR.
      if (experiment.status !== 'improved') {
        if (existsSync(worktree)) await removeCheckout(loaded.source, worktree);
        await tryGit(loaded.source, ['branch', '-D', branch]);
      }
    }
  } finally {
    await base.release();
  }
}

async function verify(
  loaded: LoadedConfig,
  store: Store,
  experiment: Experiment,
  baseDir: string,
  headDir: string,
  guard: string[],
  save: (patch: Partial<Experiment>) => Promise<void>,
  log: (line: string) => void,
): Promise<OptimizerResult> {
  const { comparison } = await abCompare({
    loaded,
    store,
    base: { label: 'base', dir: baseDir },
    head: { label: experiment.branch, dir: headDir },
    only: guard,
    log,
  });
  for (const [dir, sha] of [
    [baseDir, experiment.baseSha],
    [headDir, experiment.headSha],
  ] as const) {
    if (
      (await git(dir, ['status', '--porcelain', '--untracked-files=all'])) ||
      (await git(dir, ['rev-parse', 'HEAD'])) !== sha
    ) {
      await save({
        status: 'rejected',
        comparisonId: comparison.id,
        reason: 'Verification modified a committed checkout.',
      });
      return { experiment, comparison };
    }
  }
  const primary = comparison.metrics.filter((metric) => metric.primary);
  const target = primary.find((metric) => metric.benchmark === experiment.target.benchmark);
  const collateral = primary
    .filter((metric) => metric.benchmark !== experiment.target.benchmark && metric.verdict === 'regression')
    .map((metric) => `${metric.benchmark} ${formatPct(metric.deltaPct)}`);
  const min = Math.max(loaded.config.agents.optimizer.minImprovement, loaded.config.thresholds.relative);
  const improved = target?.verdict === 'improvement' && -target.deltaPct >= min && collateral.length === 0;
  await save({
    status: improved ? 'improved' : 'rejected',
    comparisonId: comparison.id,
    deltaPct: target?.deltaPct,
    collateral,
    target: { benchmark: experiment.target.benchmark, metric: target?.metric ?? experiment.target.metric },
    reason: improved
      ? undefined
      : collateral.length
        ? `Slower elsewhere: ${collateral.join(', ')}`
        : rejectionReason(target, min, loaded.config.thresholds.alpha),
  });
  return { experiment: (await store.getExperiment(experiment.id))!, comparison };
}
