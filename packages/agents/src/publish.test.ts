import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { type Comparison, configSchema, type Experiment, type MetricComparison, Store } from '@speedpatrol/core';
import { describe, expect, it } from 'vitest';
import { ensureLabels, experimentBody, experimentTitle, publish, syncGithub } from './publish.js';
import { rejectionReason, subject } from './roles/optimizer.js';

const exec = promisify(execFile);

/** Stands in for `gh`: records each call, then fails like gh does when told to. */
function fakeGh(stderr?: string) {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (!stderr) return;
    await exec(process.execPath, ['-e', `process.stderr.write(${JSON.stringify(stderr)}); process.exit(1)`]);
  };
  return { calls, run };
}

describe('ensureLabels', () => {
  it('creates each label with the Speedpatrol colour and description', async () => {
    const gh = fakeGh();
    await ensureLabels(gh.run, ['speedpatrol']);
    expect(gh.calls).toEqual([
      ['label', 'create', 'speedpatrol', '--color', '5319e7', '--description', 'Filed by Speedpatrol'],
    ]);
  });

  it('leaves a label that already exists alone', async () => {
    const gh = fakeGh(
      'label with name "speedpatrol" already exists; use `--force` to update its color and description\n',
    );
    await expect(ensureLabels(gh.run, ['speedpatrol', 'perf'])).resolves.toBeUndefined();
    expect(gh.calls).toHaveLength(2);
  });

  it('surfaces any other failure', async () => {
    const gh = fakeGh('HTTP 403: Resource not accessible by integration\n');
    await expect(ensureLabels(gh.run, ['speedpatrol'])).rejects.toThrow(/403/);
  });
});

describe('experimentTitle', () => {
  const experiment = {
    target: { benchmark: 'mobile.navigate', metric: 'flow_ms' },
    deltaPct: -0.114,
  } as Experiment;

  it('names the code change and leaves measurements in the body', () => {
    expect(experimentTitle({ ...experiment, title: 'fetch the user before the router loads' }, 'mobile')).toBe(
      'perf(mobile): fetch the user before the router loads',
    );
  });

  it('keeps size measurements out of the title too', () => {
    expect(experimentTitle({ ...experiment, title: 'drop the unused locale data' }, 'web')).toBe(
      'perf(web): drop the unused locale data',
    );
  });

  it('falls back to the benchmark when the optimizer gave no title', () => {
    expect(experimentTitle(experiment, 'mobile.navigate')).toBe('perf(mobile.navigate): speed up mobile.navigate');
  });
});

describe('subject', () => {
  it('keeps a short title as it is', () => {
    expect(subject('  batch the order lookups\nmore text')).toBe('batch the order lookups');
  });

  it('lowers a capital first word, but not an identifier', () => {
    expect(subject('Batch the order lookups')).toBe('batch the order lookups');
    expect(subject('HTTP responses stream')).toBe('HTTP responses stream');
    expect(subject('MyCache skips the disk')).toBe('MyCache skips the disk');
  });

  it('cuts a long title at a word boundary, within 60 characters', () => {
    const long = 'fetch the user from the entry before the router and load the syntax highlighter on first use';
    const cut = subject(long);
    expect(cut.length).toBeLessThanOrEqual(60);
    expect(long.startsWith(cut)).toBe(true);
    expect(long[cut.length]).toBe(' ');
  });
});

describe('experimentBody', () => {
  const experiment = {
    target: { benchmark: 'mobile.navigate', metric: 'flow_ms' },
    deltaPct: -0.114,
    baseSha: '0cee930aa2b1',
  } as Experiment;
  const metric = (name: string, primary: boolean, base: number, head: number, verdict: string) =>
    ({
      benchmark: 'mobile.navigate',
      metric: name,
      unit: 'ms',
      primary,
      base: { median: base },
      head: { median: head },
      deltaPct: head / base - 1,
      ci: [0, 0],
      pValue: 0,
      verdict,
    }) as MetricComparison;
  const compare = (metrics: MetricComparison[]) =>
    ({
      verdict: 'improvement',
      base: { label: 'base', sha: '0cee930aa2b1', runs: [] },
      head: { label: 'head', sha: '5f21766d0000', runs: [] },
      metrics,
      warnings: [],
    }) as unknown as Comparison;
  const tradeOffs = (body: string) => body.split('## Trade-offs')[1]?.split('\n## ')[0];
  const target = metric('flow_ms', true, 2000, 1772, 'improvement');

  it('lists each secondary metric that got slower', () => {
    const comparison = compare([
      target,
      metric('tbt_ms', false, 57.5, 123.5, 'regression'),
      metric('fcp_ms', false, 1010, 804, 'improvement'),
    ]);
    const section = tradeOffs(experimentBody(experiment, comparison, target));
    expect(section).toContain('`mobile.navigate` total blocking time (`tbt_ms`): **+114.8%** (57.5 ms to 123.5 ms)');
    expect(section).not.toContain('fcp_ms');
  });

  it('has no trade-offs section when no secondary metric got slower', () => {
    expect(tradeOffs(experimentBody(experiment, compare([target]), target))).toBeUndefined();
  });
});

describe('verification rejection reason', () => {
  it('asks for evidence when a large apparent gain is inconclusive', () => {
    const target = { verdict: 'noisy', deltaPct: -0.12, pValue: 0.2, ci: [-0.2, 0.04] } as MetricComparison;
    expect(rejectionReason(target, 0.05, 0.05)).toContain('not statistically conclusive');
    expect(rejectionReason(target, 0.05, 0.05)).not.toContain('did not meet');
  });
  it('explains an insufficient effect separately', () => {
    const target = { verdict: 'unchanged', deltaPct: -0.02, pValue: 0.001, ci: [-0.03, -0.01] } as MetricComparison;
    expect(rejectionReason(target, 0.05, 0.05)).toContain('did not meet the 5%');
  });
});

describe('publish worktree cleanup', () => {
  it('removes experiment worktree and branch after opening a PR, keeps them on failure, and cleans lingering published worktrees', async () => {
    const root = await mkdtemp(join(tmpdir(), 'speedpatrol-publish-cleanup-'));
    const remote = join(root, 'remote.git');
    const source = join(root, 'repo');
    const fakeBin = join(root, 'bin');
    const previousPath = process.env.PATH ?? '';
    try {
      await mkdir(source, { recursive: true });
      await mkdir(fakeBin, { recursive: true });
      execFileSync('git', ['init', '--bare', '-q', remote]);
      execFileSync('git', ['init', '-q', source]);
      execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: source });
      await writeFile(join(source, 'app.js'), 'export const fast = false;\n');
      execFileSync('git', ['add', '.'], { cwd: source });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-qm',
          'init',
        ],
        { cwd: source },
      );
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
      execFileSync('git', ['push', '-q', '-u', 'origin', 'HEAD'], { cwd: source });

      const ghScript = join(fakeBin, 'gh');
      await writeFile(
        ghScript,
        `#!/bin/sh
if [ "$1" = "label" ]; then exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  if [ "$FAKE_GH_FAIL" = "1" ]; then
    echo "GitHub unavailable" >&2
    exit 1
  fi
  echo "https://github.com/example/repo/pull/42"
  exit 0
fi
exit 0
`,
      );
      await chmod(ghScript, 0o755);
      process.env.PATH = `${fakeBin}:${previousPath}`;

      const store = new Store(join(source, '.speedpatrol'));
      const loaded = {
        dir: join(source, '.speedpatrol'),
        file: join(source, '.speedpatrol', 'speedpatrol.yml'),
        source,
        benchmarks: [],
        config: configSchema.parse({
          project: { source: '.' },
          agents: { github: { enabled: true } },
        }),
      };

      const makeExperiment = (id: string, branch: string, status: Experiment['status']): Experiment => {
        const worktree = join(root, `wt-${id}`);
        execFileSync('git', ['worktree', 'add', '-q', '-b', branch, worktree, baseSha], { cwd: source });
        return {
          id,
          status,
          target: { benchmark: 'api.items', metric: 'total_ms' },
          baseSha,
          branch,
          worktree,
          deltaPct: -0.15,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...(status === 'published' ? { prUrl: 'https://github.com/example/repo/pull/9' } : {}),
        };
      };

      // 1. Failed PR creation preserves worktree and local branch for retry.
      const retryExp = makeExperiment('exp_retry', 'speedpatrol/retry', 'improved');
      await store.saveExperiment(retryExp);
      process.env.FAKE_GH_FAIL = '1';
      const failed = await publish(loaded, store, { log: () => {} });
      expect(failed.pullRequests).toEqual([]);
      expect(failed.errors).toHaveLength(1);
      expect(existsSync(retryExp.worktree)).toBe(true);
      expect(execFileSync('git', ['branch', '--list', retryExp.branch], { cwd: source, encoding: 'utf8' })).toContain(
        retryExp.branch,
      );

      // 2. Successful PR creation removes worktree and local branch immediately.
      delete process.env.FAKE_GH_FAIL;
      const ok = await publish(loaded, store, { log: () => {} });
      expect(ok.pullRequests).toEqual(['https://github.com/example/repo/pull/42']);
      expect(existsSync(retryExp.worktree)).toBe(false);
      expect(execFileSync('git', ['branch', '--list', retryExp.branch], { cwd: source, encoding: 'utf8' }).trim()).toBe(
        '',
      );
      expect((await store.listExperiments()).find((e) => e.id === retryExp.id)?.status).toBe('published');

      // 3. syncGithub cleans up a lingering worktree/branch on an already-published experiment.
      const legacy = makeExperiment('exp_legacy', 'speedpatrol/legacy', 'published');
      await store.saveExperiment(legacy);
      expect(existsSync(legacy.worktree)).toBe(true);
      await syncGithub(loaded, store);
      expect(existsSync(legacy.worktree)).toBe(false);
      expect(execFileSync('git', ['branch', '--list', legacy.branch], { cwd: source, encoding: 'utf8' }).trim()).toBe(
        '',
      );
    } finally {
      delete process.env.FAKE_GH_FAIL;
      process.env.PATH = previousPath;
      await rm(root, { recursive: true, force: true });
    }
  });
});
