import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, Store } from '@speedpatrol/core';
import { pruneCheckouts } from '@speedpatrol/probes';
import { expect, test, vi } from 'vitest';
import { runOptimizer } from './roles/optimizer.js';

test('an optimizer rejected before creating its worktree releases its base checkout lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'speedpatrol-optimizer-lease-'));
  const repo = join(root, 'repo');
  try {
    await mkdir(join(repo, '.speedpatrol'), { recursive: true });
    await writeFile(join(repo, '.gitignore'), '.speedpatrol/runs/\n');
    await writeFile(join(repo, 'app.cjs'), 'console.log(1);\n');
    await writeFile(
      join(repo, '.speedpatrol', 'speedpatrol.yml'),
      JSON.stringify({
        project: { source: '.' },
        benchmarks: [{ id: 'cli', kind: 'command', run: 'node app.cjs', measures: ['app.cjs'] }],
        agents: { optimizer: { enabled: true, allowedPaths: ['app.cjs'], checks: [] } },
      }),
    );
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
        { cwd: repo, encoding: 'utf8' },
      ).trim();
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
    const loaded = await loadConfig(repo);
    const store = new Store(loaded.dir);
    const { experiment } = await runOptimizer({
      loaded,
      store,
      benchmark: loaded.benchmarks[0]!,
      baseSha: sha,
      log: () => {},
    });
    expect(experiment.status).toBe('rejected');
    expect(experiment.reason).toBe('Optimizer checks and allowedPaths must be declared.');
    await pruneCheckouts(repo, store, { max: 0 });
    expect(existsSync(store.workspacePath('checkouts', sha.slice(0, 12)))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
