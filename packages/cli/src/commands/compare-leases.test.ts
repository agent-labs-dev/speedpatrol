import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, Store } from '@speedpatrol/core';
import { expect, test, vi } from 'vitest';
import { compareCommand } from './measure.js';

test('finishing a comparison preserves checkouts used by another active comparison', async () => {
  const root = await mkdtemp(join(tmpdir(), 'speedpatrol-active-checkouts-'));
  const repo = join(root, 'repo');
  const started = join(root, 'started');
  const release = join(root, 'release');
  let running: Promise<{ value?: unknown; error?: unknown }> | undefined;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
    await mkdir(join(repo, '.speedpatrol'), { recursive: true });
    await writeFile(join(repo, '.gitignore'), '.speedpatrol/runs/\n');
    await writeFile(
      join(repo, '.speedpatrol/speedpatrol.yml'),
      JSON.stringify({
        project: { source: '.' },
        defaults: { iterations: 1, warmup: 0, rounds: 1 },
        benchmarks: [{ id: 'cli', kind: 'command', run: 'node app.cjs', profile: { enabled: false } }],
      }),
    );
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
        { cwd: repo, encoding: 'utf8' },
      ).trim();
    git('init', '-q');
    const shas: string[] = [];
    for (let i = 0; i < 4; i++) {
      await writeFile(join(repo, 'app.cjs'), `console.log(${i});\n`);
      git('add', '.');
      git('commit', '-qm', `commit ${i}`);
      shas.push(git('rev-parse', 'HEAD'));
    }
    const blocker = join(root, 'block.cjs');
    await writeFile(
      blocker,
      `const fs = require('node:fs');
if (!fs.readFileSync('app.cjs', 'utf8').includes('console.log(0)')) process.exit(0);
fs.writeFileSync(${JSON.stringify(started)}, 'ready');
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer);
}, 10);
setTimeout(() => process.exit(1), 15000).unref();
`,
    );
    const loaded = await loadConfig(repo);
    const store = new Store(loaded.dir);
    loaded.config.app.prepare = [
      { run: `node '${blocker}'`, env: {}, capture: {}, background: false, timeoutMs: 20000 },
    ];
    running = compareCommand({ loaded, store, base: shas[0], head: shas[1], only: [], log: () => {} }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await expect.poll(() => existsSync(started)).toBe(true);
    releaseTimer = setTimeout(() => {
      void writeFile(release, 'continue');
    }, 5000);
    await compareCommand({ loaded, store, base: shas[2], head: shas[3], only: [], log: () => {} });
    // Active leases from the paused comparison kept shas[0] and shas[1] intact.
    expect(existsSync(store.workspacePath('checkouts', shas[0]!.slice(0, 12)))).toBe(true);
    expect(existsSync(store.workspacePath('checkouts', shas[1]!.slice(0, 12)))).toBe(true);
    await writeFile(release, 'continue');
    expect(await running).not.toHaveProperty('error');
    // After the paused comparison finishes, cache is pruned back down to 2 checkouts.
    expect(existsSync(store.workspacePath('checkouts', shas[0]!.slice(0, 12)))).toBe(true);
    expect(existsSync(store.workspacePath('checkouts', shas[1]!.slice(0, 12)))).toBe(true);
    expect(existsSync(store.workspacePath('checkouts', shas[2]!.slice(0, 12)))).toBe(false);
    expect(existsSync(store.workspacePath('checkouts', shas[3]!.slice(0, 12)))).toBe(false);
  } finally {
    clearTimeout(releaseTimer);
    await writeFile(release, 'continue');
    await running;
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
