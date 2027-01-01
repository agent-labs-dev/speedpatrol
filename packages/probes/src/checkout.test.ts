import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '@speedpatrol/core';
import { expect, test, vi } from 'vitest';
import { checkout, checkoutLeased, pruneCheckouts, removeCheckout } from './compare.js';

test('measured source copies live outside the repository and remain reusable', async () => {
  const scratch = join(homedir(), '.cache', 'agent-scratch');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'speedpatrol-checkout-'));
  const repo = join(root, 'repo');
  let worktree: string | undefined;
  try {
    await mkdir(repo);
    execFileSync('git', ['init', '-q', repo]);
    await writeFile(join(repo, 'source.ts'), 'export const measured = true;\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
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
        'fixture',
      ],
      { cwd: repo },
    );
    vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
    const store = new Store(join(repo, '.speedpatrol'));
    const first = await checkout(repo, store, 'HEAD');
    worktree = first.dir;
    expect(relative(repo, first.dir).startsWith('..')).toBe(true);
    expect(await readFile(join(first.dir, 'source.ts'), 'utf8')).toContain('measured');
    expect(await checkout(repo, store, 'HEAD')).toEqual(first);
    // A copied source directory can survive after its git administration disappears.
    await rm(join(first.dir, '.git'));
    const recreated = await checkout(repo, store, 'HEAD');
    expect(recreated).toEqual(first);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: recreated.dir, encoding: 'utf8' }).trim()).toBe(first.sha);
    expect(store.path('runs')).toBe(join(repo, '.speedpatrol', 'runs', 'runs'));
  } finally {
    vi.unstubAllEnvs();
    if (worktree) await removeCheckout(repo, worktree);
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneCheckouts removes older cached worktrees while keeping pinned and newest entries', async () => {
  const scratch = join(homedir(), '.cache', 'agent-scratch');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'speedpatrol-prune-'));
  const repo = join(root, 'repo');
  try {
    await mkdir(repo);
    execFileSync('git', ['init', '-q', repo]);
    const commit = async (name: string) => {
      await writeFile(join(repo, 'step.txt'), `${name}\n`);
      execFileSync('git', ['add', '.'], { cwd: repo });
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
          name,
        ],
        { cwd: repo },
      );
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    };
    const sha1 = await commit('one');
    const sha2 = await commit('two');
    const sha3 = await commit('three');
    const sha4 = await commit('four');

    vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
    const store = new Store(join(repo, '.speedpatrol'));
    const c1 = await checkout(repo, store, sha1);
    const c2 = await checkout(repo, store, sha2);
    const c3 = await checkout(repo, store, sha3);
    const c4 = await checkout(repo, store, sha4);

    // Reusing c2 refreshes its recency so pruning to max 2 with c4 pinned keeps c4 and c2.
    await new Promise((done) => setTimeout(done, 30));
    await checkout(repo, store, sha2);

    const removed = await pruneCheckouts(repo, store, { keep: [sha4], max: 2 });
    expect(removed.sort()).toEqual([c1.dir, c3.dir].sort());
    expect(existsSync(c1.dir)).toBe(false);
    expect(existsSync(c3.dir)).toBe(false);
    expect(existsSync(c2.dir)).toBe(true);
    expect(existsSync(c4.dir)).toBe(true);

    const listed = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    expect(listed).not.toContain(c1.dir);
    expect(listed).not.toContain(c3.dir);
    expect(listed).toContain(c2.dir);
    expect(listed).toContain(c4.dir);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneCheckouts respects live checkout leases and cleans stale dead-PID leases', async () => {
  const scratch = join(homedir(), '.cache', 'agent-scratch');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'speedpatrol-leases-'));
  const repo = join(root, 'repo');
  try {
    await mkdir(repo);
    execFileSync('git', ['init', '-q', repo]);
    const commit = async (name: string) => {
      await writeFile(join(repo, 'step.txt'), `${name}\n`);
      execFileSync('git', ['add', '.'], { cwd: repo });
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
          name,
        ],
        { cwd: repo },
      );
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    };
    const sha1 = await commit('one');
    const sha2 = await commit('two');
    const sha3 = await commit('three');

    vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
    const store = new Store(join(repo, '.speedpatrol'));
    const leased = await checkoutLeased(repo, store, sha1);
    const c2 = await checkout(repo, store, sha2);
    const c3 = await checkout(repo, store, sha3);

    // Write a stale lease file for an already-exited PID on c2; pruning must clean it and prune c2.
    const deadPid = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
    }).trim();
    const staleLease = store.workspacePath('checkouts', '.leases', `${sha2.slice(0, 12)}.${deadPid}.1.lease`);
    await writeFile(staleLease, `${deadPid}\n`);

    const removedWhileLeased = await pruneCheckouts(repo, store, { keep: [sha3], max: 1 });
    expect(removedWhileLeased).toEqual([c2.dir]);
    expect(existsSync(leased.dir)).toBe(true);
    expect(existsSync(c3.dir)).toBe(true);
    expect(existsSync(staleLease)).toBe(false);

    await leased.release();
    const removedAfterRelease = await pruneCheckouts(repo, store, { keep: [sha3], max: 1 });
    expect(removedAfterRelease).toEqual([leased.dir]);
    expect(existsSync(leased.dir)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

test('a lease acquired while pruning is starting removal coordinates via cache lock and preserves the checkout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'speedpatrol-lease-race-'));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const started = join(root, 'remove-started');
  const proceed = join(root, 'remove-proceed');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  let pruning: Promise<unknown> | undefined;
  let acquiring: ReturnType<typeof checkoutLeased> | undefined;
  let leased: Awaited<ReturnType<typeof checkoutLeased>> | undefined;
  try {
    await mkdir(repo);
    await mkdir(bin);
    execFileSync(realGit, ['init', '-q', repo]);
    await writeFile(join(repo, 'app.cjs'), 'console.log(1);\n');
    execFileSync(realGit, ['add', '.'], { cwd: repo });
    execFileSync(
      realGit,
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'fixture',
      ],
      { cwd: repo },
    );
    vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
    const store = new Store(join(repo, '.speedpatrol'));
    const cached = await checkout(repo, store, 'HEAD');

    await writeFile(
      join(bin, 'git'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
if (process.argv[2] === 'worktree' && process.argv[3] === 'remove') {
  fs.writeFileSync(${JSON.stringify(started)}, 'ready');
  const deadline = Date.now() + 10000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(${JSON.stringify(proceed)}) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
}
const result = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
    );
    await chmod(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    pruning = pruneCheckouts(repo, store, { max: 0 });
    await expect.poll(() => existsSync(started)).toBe(true);
    acquiring = checkoutLeased(repo, store, cached.sha);
    await Promise.race([acquiring, delay(200)]);
    await writeFile(proceed, 'continue');
    await pruning;
    leased = await acquiring;
    expect(existsSync(join(leased.dir, 'app.cjs'))).toBe(true);
  } finally {
    await writeFile(proceed, 'continue');
    await pruning;
    leased ??= await acquiring;
    await leased?.release();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.each(['dead', 'missing', 'empty'] as const)(
  'concurrent recovery of a %s cache lock owner preserves exclusion between pruning and lease acquisition',
  async (owner) => {
    const root = await mkdtemp(join(tmpdir(), `speedpatrol-lock-${owner}-`));
    const repo = join(root, 'repo');
    let running: Promise<unknown> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
      await mkdir(repo);
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
          { cwd: repo, encoding: 'utf8' },
        ).trim();
      git('init', '-q');
      await writeFile(join(repo, 'app.cjs'), 'console.log(1);\n');
      git('add', '.');
      git('commit', '-qm', 'fixture');
      const store = new Store(join(repo, '.speedpatrol'));
      const cached = await checkout(repo, store, 'HEAD');
      const deadPid = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
        encoding: 'utf8',
      }).trim();

      for (let round = 0; round < 20; round++) {
        const lock = store.workspacePath('checkouts', '.lock');
        await mkdir(lock);
        if (owner === 'dead') await writeFile(join(lock, 'owner'), `${deadPid}\n`);
        else if (owner === 'empty') await writeFile(join(lock, 'owner'), '');
        const stale = new Date(Date.now() - 60_000);
        await utimes(lock, stale, stale);
        const leases: Array<Awaited<ReturnType<typeof checkoutLeased>> & { marker: string }> = [];
        const batch = Promise.allSettled(
          Array.from({ length: 24 }, (_, index) =>
            index % 2 === 0
              ? pruneCheckouts(repo, store, { max: 0 })
              : checkoutLeased(repo, store, cached.sha).then(async (leased) => {
                  const marker = join(leased.dir, `active-${round}-${index}`);
                  leases.push({ ...leased, marker });
                  await writeFile(marker, 'active comparison scratch data\n');
                  return leased;
                }),
          ),
        );
        running = batch;
        const results = await Promise.race([
          batch,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error(`cache recovery blocked for ${owner} owner`)), 5000);
          }),
        ]);
        clearTimeout(timeout);
        try {
          expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
          expect(existsSync(join(cached.dir, 'app.cjs'))).toBe(true);
          for (const leased of leases) {
            expect(existsSync(leased.marker)).toBe(true);
          }
        } finally {
          await Promise.all(leases.map((leased) => leased.release()));
        }
      }
    } finally {
      clearTimeout(timeout);
      await running;
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
