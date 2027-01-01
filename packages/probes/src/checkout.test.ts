import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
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
