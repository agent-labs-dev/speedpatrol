import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type BaselineEntry,
  type Comparison,
  git,
  type LoadedConfig,
  loadWarning,
  MeasureError,
  type Run,
  type Store,
  type Thresholds,
  tryGit,
} from '@speedpatrol/core';
import { compareRuns } from '@speedpatrol/stats';
import { AppSession } from './app.js';
import { changedBenchmarks } from './benchmark-changes.js';
import { type MeasureOptions, measure } from './runner.js';

/** Runs `app.prepare` in a checkout: install, build. Not timed. */
export async function prepare(loaded: LoadedConfig, source: string, log: (line: string) => void): Promise<void> {
  if (loaded.config.app.prepare.length === 0) return;
  const session = new AppSession({
    setup: loaded.config.app.prepare,
    teardown: [],
    env: loaded.config.app.env,
    secrets: [...loaded.config.app.secrets],
    source,
    log,
  });
  try {
    await session.start();
  } finally {
    await session.stop();
  }
}

/**
 * Records a clean, complete, quiet run as the baseline of its commit. `force`
 * overrides machine load and a noisy metric, never a failed, dirty or
 * unknown commit.
 */
export async function recordBaseline(
  store: Store,
  run: Run,
  options: { thresholds: Thresholds; force: boolean },
): Promise<{ entry: BaselineEntry } | { refused: string }> {
  const fatal: string[] = [];
  if (run.failed) fatal.push(`Run failed: ${run.failed}`);
  if (run.source.dirty) fatal.push('Source is dirty.');
  if (run.source.sha === 'unknown') fatal.push('Source SHA is unknown.');
  if (fatal.length) return { refused: fatal.join(' ') };
  const overridable: string[] = [];
  const highLoad = loadWarning(run.machine);
  if (highLoad) overridable.push(highLoad);
  const { maxCv } = options.thresholds;
  for (const result of run.results) {
    // Only the primary metric gates: secondaries such as cpu_sys_ms are jittery at small values and would block
    // every baseline. The run table still flags each noisy metric.
    const series = result.metrics[result.primary];
    if (!series || series.summary.cv <= maxCv) continue;
    overridable.push(
      `Benchmark ${result.benchmark}, metric ${result.primary}, cv ${(series.summary.cv * 100).toFixed(1)}%, above maxCv ${(maxCv * 100).toFixed(1)}%.`,
    );
  }
  if (!options.force && overridable.length) return { refused: overridable.join(' ') };
  const entry: BaselineEntry = {
    sha: run.source.sha,
    runId: run.id,
    machine: run.machine.fingerprint,
    benchmarksHash: run.benchmarksHash,
    branch: run.source.branch,
    subject: run.source.subject,
    at: run.finishedAt,
  };
  await store.addBaseline(entry);
  return { entry };
}

/**
 * Compares a run with the newest baseline of another commit on the same
 * machine. Returns a reason when there is no such baseline yet or its run is
 * missing, so callers can explain why comparison did not happen.
 */
export async function compareWithBaseline(
  loaded: LoadedConfig,
  store: Store,
  run: Run,
  against?: string,
): Promise<{ comparison: Comparison } | { skipped: string }> {
  const entry = against
    ? await store.baselineFor(against, run.machine.fingerprint)
    : await store.latestBaseline(run.machine.fingerprint, run.source.sha);
  if (!entry) {
    if (against) return { skipped: `No baseline for ${against} on this machine.` };
    const recorded = (await store.baselines()).some((baseline) => baseline.runId === run.id);
    const none = `No baseline from another commit on machine ${run.machine.fingerprint} yet`;
    return { skipped: recorded ? `${none}: this run becomes the first.` : `${none}.` };
  }
  const baseRun = await store.getRun(entry.runId);
  if (!baseRun) return { skipped: `Baseline run ${entry.runId} is missing from the store.` };
  const comparison = compareRuns([baseRun], [run], {
    mode: 'baseline',
    thresholds: loaded.config.thresholds,
    baseLabel: entry.branch ?? 'baseline',
    headLabel: run.source.branch ?? run.source.sha.slice(0, 8),
    benchmarks: run.results.map((result) => result.benchmark),
  });
  await store.saveComparison(comparison);
  return { comparison };
}

let nextLeaseId = 0;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function withCheckoutCacheLock<T>(store: Store, fn: () => Promise<T>): Promise<T> {
  const root = store.workspacePath('checkouts');
  const lockDir = join(root, '.lock');
  const ownerFile = join(lockDir, 'owner');
  await mkdir(root, { recursive: true });
  let acquired = false;
  while (!acquired) {
    try {
      await mkdir(lockDir);
      await writeFile(ownerFile, `${process.pid}\n`);
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const ownerText = await readFile(ownerFile, 'utf8').catch(() => undefined);
      const ownerPid = ownerText ? Number(ownerText.trim()) : Number.NaN;
      if (Number.isInteger(ownerPid) && !isPidAlive(ownerPid)) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (ownerText === undefined) {
        const info = await stat(lockDir).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > 5_000) {
          await rm(lockDir, { recursive: true, force: true }).catch(() => {});
          continue;
        }
      }
      await delay(15);
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockDir, { recursive: true, force: true }).catch(() => {});
  }
}

function checkoutEntryName(store: Store, dirOrName: string): string | undefined {
  const root = resolve(store.workspacePath('checkouts'));
  const resolved = resolve(dirOrName);
  if (dirname(resolved) === root) {
    const name = basename(resolved);
    return name.startsWith('.') ? undefined : name;
  }
  if (!dirOrName.includes('/') && !dirOrName.includes('\\') && !dirOrName.startsWith('.')) {
    return dirOrName.length > 12 ? dirOrName.slice(0, 12) : dirOrName;
  }
  return undefined;
}

async function leaseCheckoutUnlocked(store: Store, ...dirs: Array<string | undefined>): Promise<() => Promise<void>> {
  const names = new Set<string>();
  for (const dir of dirs) {
    if (!dir) continue;
    const name = checkoutEntryName(store, dir);
    if (name) names.add(name);
  }
  if (names.size === 0) return async () => {};
  const leaseDir = store.workspacePath('checkouts', '.leases');
  await mkdir(leaseDir, { recursive: true });
  const files: string[] = [];
  for (const name of names) {
    const file = join(leaseDir, `${name}.${process.pid}.${++nextLeaseId}.lease`);
    await writeFile(file, `${process.pid}\n`);
    files.push(file);
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await Promise.all(files.map((file) => rm(file, { force: true })));
  };
}

/**
 * Marks one or more cached checkouts as actively used by this process so
 * concurrent `pruneCheckouts()` calls (in this process or another) do not
 * delete them until `release()` runs.
 */
async function leaseCheckout(store: Store, ...dirs: Array<string | undefined>): Promise<() => Promise<void>> {
  return await withCheckoutCacheLock(store, () => leaseCheckoutUnlocked(store, ...dirs));
}

async function activeLeasedCheckouts(store: Store): Promise<Set<string>> {
  const leaseDir = store.workspacePath('checkouts', '.leases');
  const active = new Set<string>();
  if (!existsSync(leaseDir)) return active;
  const entries = await readdir(leaseDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^([^.]+)\.(\d+)\.(\d+)\.lease$/.exec(entry.name);
    if (!match) continue;
    const name = match[1]!;
    const pid = Number(match[2]);
    if (isPidAlive(pid)) {
      active.add(name);
    } else {
      await rm(join(leaseDir, entry.name), { force: true });
    }
  }
  return active;
}

async function ensureCheckoutUnlocked(repo: string, store: Store, sha: string): Promise<{ dir: string; sha: string }> {
  const dir = store.workspacePath('checkouts', sha.slice(0, 12));
  if (existsSync(dir)) {
    const currentCommon = await tryGit(repo, ['rev-parse', '--git-common-dir']);
    const cachedCommon = await tryGit(dir, ['rev-parse', '--git-common-dir']);
    const cachedHead = await tryGit(dir, ['rev-parse', 'HEAD']);
    const sameRepository =
      currentCommon &&
      cachedCommon &&
      (await realpath(resolve(repo, currentCommon))) === (await realpath(resolve(dir, cachedCommon)));
    if (!sameRepository || cachedHead !== sha) await removeCheckout(repo, dir);
  }
  if (!existsSync(dir)) {
    await mkdir(store.workspacePath('checkouts'), { recursive: true });
    await git(repo, ['worktree', 'add', '--detach', '--force', dir, sha]);
  } else {
    const now = new Date();
    await utimes(dir, now, now).catch(() => {});
  }
  return { dir, sha };
}

/**
 * A detached worktree of `ref`, so a ref can be measured next to the working
 * checkout. Speedpatrol keeps them in the profile's external cache and reuses one per sha.
 */
export async function checkout(repo: string, store: Store, ref: string): Promise<{ dir: string; sha: string }> {
  const sha = await tryGit(repo, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (!sha) throw new MeasureError(`Unknown git ref: ${ref}`);
  return await withCheckoutCacheLock(store, () => ensureCheckoutUnlocked(repo, store, sha));
}

/**
 * Checks out a ref and holds an active checkout lease before returning so
 * concurrent callers cannot prune the worktree while it is in use.
 */
export async function checkoutLeased(
  repo: string,
  store: Store,
  ref: string,
): Promise<{ dir: string; sha: string; release: () => Promise<void> }> {
  const sha = await tryGit(repo, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (!sha) throw new MeasureError(`Unknown git ref: ${ref}`);
  const dir = store.workspacePath('checkouts', sha.slice(0, 12));
  return await withCheckoutCacheLock(store, async () => {
    const release = await leaseCheckoutUnlocked(store, dir);
    try {
      const result = await ensureCheckoutUnlocked(repo, store, sha);
      return { ...result, release };
    } catch (error) {
      await release();
      throw error;
    }
  });
}

export async function removeCheckout(repo: string, dir: string): Promise<void> {
  const removed = await tryGit(repo, ['worktree', 'remove', '--force', dir]);
  await rm(dir, { recursive: true, force: true });
  if (removed === undefined) await tryGit(repo, ['worktree', 'prune']);
}

/**
 * Removes older cached detached checkouts under `checkouts/`, keeping every
 * entry named in `keep`, every checkout with a live process lease, and the
 * most recently used checkouts up to `max`.
 */
export async function pruneCheckouts(
  repo: string,
  store: Store,
  options: { keep?: Iterable<string | undefined>; max?: number } = {},
): Promise<string[]> {
  const root = store.workspacePath('checkouts');
  if (!existsSync(root)) return [];
  return await withCheckoutCacheLock(store, async () => {
    const active = await activeLeasedCheckouts(store);
    const keep = new Set<string>(active);
    for (const item of options.keep ?? []) {
      if (!item) continue;
      const base = basename(item);
      keep.add(base);
      if (base.length > 12) keep.add(base.slice(0, 12));
    }
    const max = Math.max(0, options.max ?? 2);
    const entries = await readdir(root, { withFileTypes: true });
    const candidates: Array<{ name: string; dir: string; mtimeMs: number }> = [];
    let kept = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = join(root, entry.name);
      if (keep.has(entry.name)) {
        kept++;
        continue;
      }
      const info = await stat(dir).catch(() => undefined);
      candidates.push({ name: entry.name, dir, mtimeMs: info?.mtimeMs ?? 0 });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const spare = Math.max(0, max - kept);
    const removed: string[] = [];
    for (const item of candidates.slice(spare)) {
      await removeCheckout(repo, item.dir);
      removed.push(item.dir);
    }
    return removed;
  });
}

export type Side = { label: string; dir: string };

export type AbOptions = Omit<MeasureOptions, 'source' | 'purpose'> & {
  base: Side;
  head: Side;
  rounds?: number;
};

/**
 * An A/B comparison of two checkouts on this machine. The sides alternate
 * (A B, B A, A B...), so a drift of the machine during the comparison, a
 * thermal throttle or a noisy neighbour, falls on both sides equally rather
 * than on whichever side ran second. Each side is prepared once.
 */
export async function abCompare(options: AbOptions): Promise<{ comparison: Comparison; runs: Run[] }> {
  const { loaded, store } = options;
  const log = options.log ?? (() => {});
  const rounds = options.rounds ?? loaded.config.defaults.rounds;
  const base = { ...options.base, dir: resolve(options.base.dir) };
  const head = { ...options.head, dir: resolve(options.head.dir) };
  const release = await leaseCheckout(store, base.dir, head.dir);
  try {
    for (const side of [base, head]) {
      log(`prepare ${side.label} (${side.dir})`);
      await prepare(loaded, side.dir, log);
    }
    const baseRuns: Run[] = [];
    const headRuns: Run[] = [];
    for (let round = 0; round < rounds; round++) {
      const order = round % 2 === 0 ? [base, head] : [head, base];
      for (const side of order) {
        log(`round ${round + 1}/${rounds}: ${side.label}`);
        const run = await measure({
          ...options,
          source: side.dir,
          purpose: 'compare',
          profile: options.profile !== false && round === 0,
        });
        if (run.failed) throw new MeasureError(`${side.label}: ${run.failed}`);
        (side === base ? baseRuns : headRuns).push(run);
      }
    }
    const incomparable = await changedBenchmarks(loaded, base.dir, head.dir, options.only, [store.root]);
    const comparison = compareRuns(baseRuns, headRuns, {
      mode: 'ab',
      thresholds: loaded.config.thresholds,
      baseLabel: base.label,
      headLabel: head.label,
      incomparable,
    });
    await store.saveComparison(comparison);
    return { comparison, runs: [...baseRuns, ...headRuns] };
  } finally {
    await release();
  }
}

export function profilePath(store: Store, relativePath: string): string {
  return join(store.root, relativePath);
}
