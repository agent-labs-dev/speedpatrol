import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, Store } from '@speedpatrol/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runOptimizer } from './roles/optimizer.js';

let cache: string;
beforeAll(() => {
  cache = mkdtempSync(join(tmpdir(), 'speedpatrol-opt-policy-cache-'));
  vi.stubEnv('XDG_CACHE_HOME', cache);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});

const fakeAgent = resolve(import.meta.dirname, 'testing/fake-agent.mjs');

function gitIn(dir: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
}

describe('optimizer enforced policy visibility (#75)', () => {
  it('exposes exact allowedPaths, checks, and protectedPaths before editing and blocks disallowed measurements early', async () => {
    const root = mkdtempSync(join(tmpdir(), 'speedpatrol-opt-policy-'));
    const repo = join(root, 'repo');
    const profileDir = join(root, 'external-profile');
    const promptOut = join(root, 'initial-prompt.txt');
    const benchMarker = join(root, 'benchmark-ran.marker');
    try {
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'bench'), { recursive: true });
      mkdirSync(join(profileDir, '.speedpatrol'), { recursive: true });

      writeFileSync(join(repo, 'src/allowed.mjs'), 'export const value = 1;\n');
      writeFileSync(join(repo, 'src/disallowed.mjs'), 'export const other = 1;\n');
      writeFileSync(
        join(repo, 'bench/run.mjs'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(benchMarker)}, 'ran');\n`,
      );

      gitIn(repo, 'init', '-q', '-b', 'main');
      gitIn(repo, 'add', '-A');
      gitIn(repo, 'commit', '-q', '-m', 'initial');
      const baseSha = gitIn(repo, 'rev-parse', 'HEAD');

      // External operator profile (outside the candidate worktree, like Eng Computer).
      writeFileSync(
        join(profileDir, '.speedpatrol/speedpatrol.yml'),
        JSON.stringify({
          version: 1,
          project: { name: 'demo', source: repo },
          defaults: { iterations: 1, warmup: 0 },
          benchmarks: [
            {
              id: 'app.nav',
              kind: 'command',
              run: 'node bench/run.mjs',
              measures: ['src/allowed.mjs'],
              protectedPaths: ['bench/run.mjs'],
            },
          ],
          agents: {
            optimizer: {
              enabled: true,
              use: {
                runtime: 'cli',
                command: `cp {prompt} ${JSON.stringify(promptOut)} && node ${fakeAgent} {mcp}`,
              },
              timeoutMinutes: 5,
              checks: ['node -e "process.exit(0)"', 'test -f src/allowed.mjs'],
              allowedPaths: ['src/allowed.mjs'],
            },
          },
        }),
      );

      process.env.FAKE_AGENT_SCRIPT = JSON.stringify([
        { tool: 'get_target' },
        { tool: 'check_policy' },
        { edit: { file: 'src/disallowed.mjs', from: 'other = 1', to: 'other = 2' } },
        { tool: 'check_policy' },
        { tool: 'measure_change' },
        { tool: 'finish', input: { title: 'Edit disallowed hotspot', summary: 'Edited disallowed file.' } },
      ]);

      const loaded = await loadConfig(profileDir);
      const store = new Store(loaded.dir);
      const result = await runOptimizer({
        loaded,
        store,
        benchmark: loaded.benchmarks[0]!,
        baseSha,
        log: () => {},
      });

      // 1. Initial prompt exposes exact allowedPaths, required checks, and protectedPaths.
      const initialPrompt = readFileSync(promptOut, 'utf8');
      expect(initialPrompt).toContain('## Enforced policy');
      expect(initialPrompt).toContain('test the next hypothesis inside Allowed paths');
      expect(initialPrompt).toContain('- src/allowed.mjs');
      expect(initialPrompt).toContain('- node -e "process.exit(0)"');
      expect(initialPrompt).toContain('- test -f src/allowed.mjs');
      expect(initialPrompt).toContain('- bench/run.mjs');

      const sessions = await store.sessions();
      expect(sessions).toHaveLength(1);
      const events = await store.events(sessions[0]!);
      const toolResults = (name: string) =>
        events
          .filter((event) => event.kind === 'tool-result' && event.tool === name)
          .map((event) => event.output ?? '');

      // 2. get_target exposes the exact enforced policy as well.
      const [targetOutput] = toolResults('get_target');
      expect(targetOutput).toContain('## Enforced policy');
      expect(targetOutput).toContain('test the next hypothesis inside Allowed paths');
      expect(targetOutput).toContain('- src/allowed.mjs');
      expect(targetOutput).toContain('- node -e "process.exit(0)"');
      expect(targetOutput).toContain('- bench/run.mjs');

      // 3. check_policy passes before editing and flags disallowed edits immediately.
      const policyChecks = toolResults('check_policy');
      expect(policyChecks[0]).toContain('Policy OK');
      expect(policyChecks[1]).toContain('Changed paths are outside allowedPaths: src/disallowed.mjs');
      expect(policyChecks[1]).toContain('Allowed paths: src/allowed.mjs');

      // 4. measure_change blocks before executing the benchmark when disallowed paths are modified.
      const [measureOutput] = toolResults('measure_change');
      expect(measureOutput).toContain('Refused to measure: Changed paths are outside allowedPaths: src/disallowed.mjs');
      expect(existsSync(benchMarker)).toBe(false);

      // 5. The final enforced guard still rejects the disallowed candidate.
      expect(result.experiment.status).toBe('rejected');
      expect(result.experiment.reason).toBe('Changed paths are outside allowedPaths: src/disallowed.mjs');
    } finally {
      delete process.env.FAKE_AGENT_SCRIPT;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports directory prefixes in allowedPaths while blocking sibling prefixes and nested protectedPaths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'speedpatrol-opt-dirs-'));
    const repo = join(root, 'repo');
    const profileDir = join(root, 'external-profile');
    try {
      mkdirSync(join(repo, 'src/nav/stage'), { recursive: true });
      mkdirSync(join(repo, 'src/nav-extra'), { recursive: true });
      mkdirSync(join(profileDir, '.speedpatrol'), { recursive: true });

      writeFileSync(join(repo, 'src/nav/stage/width.mjs'), 'export const width = 1;\n');
      writeFileSync(join(repo, 'src/nav/bench-driver.mjs'), 'export const driver = true;\n');
      writeFileSync(join(repo, 'src/nav-extra/other.mjs'), 'export const other = 1;\n');

      gitIn(repo, 'init', '-q', '-b', 'main');
      gitIn(repo, 'add', '-A');
      gitIn(repo, 'commit', '-q', '-m', 'initial');
      const baseSha = gitIn(repo, 'rev-parse', 'HEAD');

      writeFileSync(
        join(profileDir, '.speedpatrol/speedpatrol.yml'),
        JSON.stringify({
          version: 1,
          project: { name: 'demo', source: repo },
          defaults: { iterations: 1, warmup: 0 },
          benchmarks: [
            {
              id: 'app.nav',
              kind: 'command',
              run: 'node -e "process.exit(0)"',
              measures: ['src/nav'],
              protectedPaths: ['src/nav/bench-driver.mjs'],
            },
          ],
          agents: {
            optimizer: {
              enabled: true,
              use: { runtime: 'cli', command: `node ${fakeAgent} {mcp}` },
              timeoutMinutes: 5,
              checks: ['node -e "process.exit(0)"'],
              allowedPaths: ['src/nav/'],
            },
          },
        }),
      );

      process.env.FAKE_AGENT_SCRIPT = JSON.stringify([
        { edit: { file: 'src/nav/stage/width.mjs', from: 'width = 1', to: 'width = 2' } },
        { tool: 'check_policy' },
        { edit: { file: 'src/nav/bench-driver.mjs', from: 'driver = true', to: 'driver = false' } },
        { tool: 'check_policy' },
        { edit: { file: 'src/nav/bench-driver.mjs', from: 'driver = false', to: 'driver = true' } },
        { edit: { file: 'src/nav-extra/other.mjs', from: 'other = 1', to: 'other = 2' } },
        { tool: 'check_policy' },
        { tool: 'finish', input: { title: 'Touch sibling prefix', summary: 'Touched sibling folder.' } },
      ]);

      const loaded = await loadConfig(profileDir);
      const store = new Store(loaded.dir);
      const result = await runOptimizer({
        loaded,
        store,
        benchmark: loaded.benchmarks[0]!,
        baseSha,
        log: () => {},
      });

      const sessions = await store.sessions();
      const events = await store.events(sessions[0]!);
      const policyChecks = events
        .filter((event) => event.kind === 'tool-result' && event.tool === 'check_policy')
        .map((event) => event.output ?? '');

      expect(policyChecks[0]).toContain('Policy OK. Changed allowed paths: src/nav/stage/width.mjs');
      expect(policyChecks[1]).toContain('Changed paths hit protectedPaths: src/nav/bench-driver.mjs');
      expect(policyChecks[2]).toContain('Changed paths are outside allowedPaths: src/nav-extra/other.mjs');
      expect(result.experiment.status).toBe('rejected');
      expect(result.experiment.reason).toBe('Changed paths are outside allowedPaths: src/nav-extra/other.mjs');
    } finally {
      delete process.env.FAKE_AGENT_SCRIPT;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['broader than measures', ['src/nav'], ['src'], []],
    ['dot root', ['src/nav'], ['.'], []],
    ['config directory', ['.speedpatrol'], ['.speedpatrol'], []],
    ['protected subpath', ['src/nav'], ['src/nav/bench.mjs'], ['src/nav/bench.mjs']],
  ])('rejects invalid directory policy: %s', async (_label, measures, allowedPaths, protectedPaths) => {
    const root = mkdtempSync(join(tmpdir(), 'speedpatrol-opt-bad-dir-'));
    try {
      mkdirSync(join(root, 'src/nav'), { recursive: true });
      mkdirSync(join(root, '.speedpatrol'), { recursive: true });
      writeFileSync(join(root, 'src/nav/a.mjs'), 'export const a = 1;\n');
      writeFileSync(join(root, 'src/nav/bench.mjs'), 'export const b = 1;\n');
      writeFileSync(
        join(root, '.speedpatrol/speedpatrol.yml'),
        JSON.stringify({
          version: 1,
          project: { name: 'demo', source: '.' },
          defaults: { iterations: 1, warmup: 0 },
          benchmarks: [
            {
              id: 'app.nav',
              kind: 'command',
              run: 'node -e "process.exit(0)"',
              measures,
              protectedPaths,
            },
          ],
          agents: {
            optimizer: {
              enabled: true,
              use: { runtime: 'cli', command: `node ${fakeAgent} {mcp}` },
              timeoutMinutes: 5,
              checks: ['node -e "process.exit(0)"'],
              allowedPaths,
            },
          },
        }),
      );
      gitIn(root, 'init', '-q', '-b', 'main');
      gitIn(root, 'add', '-A');
      gitIn(root, 'commit', '-q', '-m', 'initial');
      const baseSha = gitIn(root, 'rev-parse', 'HEAD');

      const loaded = await loadConfig(root);
      const result = await runOptimizer({
        loaded,
        store: new Store(loaded.dir),
        benchmark: loaded.benchmarks[0]!,
        baseSha,
        log: () => {},
      });
      expect(result.experiment.status).toBe('rejected');
      expect(result.experiment.reason).toBe('Optimizer checks and allowedPaths must be declared.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['src/nav/../nav/bench.mjs', '/src/nav/bench.mjs', 'src//nav/bench.mjs'])(
    'rejects malformed protectedPaths entry before starting the optimizer: %s',
    async (protectedPath) => {
      const root = mkdtempSync(join(tmpdir(), 'speedpatrol-opt-bad-protected-'));
      const repo = join(root, 'repo');
      const profileDir = join(root, 'external-profile');
      try {
        mkdirSync(join(repo, 'src/nav'), { recursive: true });
        mkdirSync(join(profileDir, '.speedpatrol'), { recursive: true });
        writeFileSync(join(repo, 'src/nav/bench.mjs'), 'export const harness = true;\n');
        gitIn(repo, 'init', '-q', '-b', 'main');
        gitIn(repo, 'add', '-A');
        gitIn(repo, 'commit', '-q', '-m', 'initial');
        const baseSha = gitIn(repo, 'rev-parse', 'HEAD');

        writeFileSync(
          join(profileDir, '.speedpatrol/speedpatrol.yml'),
          JSON.stringify({
            version: 1,
            project: { name: 'demo', source: repo },
            defaults: { iterations: 1, warmup: 0 },
            benchmarks: [
              {
                id: 'app.nav',
                kind: 'command',
                run: 'node -e "process.exit(0)"',
                measures: ['src/nav'],
              },
              {
                id: 'app.other',
                kind: 'command',
                run: 'node src/nav/bench.mjs',
                protectedPaths: [protectedPath],
              },
            ],
            agents: {
              optimizer: {
                enabled: true,
                use: { runtime: 'cli', command: `node ${fakeAgent} {mcp}` },
                timeoutMinutes: 5,
                checks: ['node -e "process.exit(0)"'],
                allowedPaths: ['src/nav'],
              },
            },
          }),
        );

        process.env.FAKE_AGENT_SCRIPT = JSON.stringify([
          { edit: { file: 'src/nav/bench.mjs', from: 'true', to: 'false' } },
          { tool: 'check_policy' },
          { tool: 'finish', input: { title: 'No change', summary: 'No candidate.' } },
        ]);

        const loaded = await loadConfig(profileDir);
        const store = new Store(loaded.dir);
        const result = await runOptimizer({
          loaded,
          store,
          benchmark: loaded.benchmarks[0]!,
          baseSha,
          log: () => {},
        });

        expect(result.experiment.status).toBe('rejected');
        expect(result.experiment.reason).toBe('Optimizer checks and allowedPaths must be declared.');
        expect(await store.sessions()).toHaveLength(0);
      } finally {
        delete process.env.FAKE_AGENT_SCRIPT;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([['.speedpatrol'], ['.speedpatrol/bench.mjs']])(
    'rejects source .speedpatrol in allowedPaths even when an external profile is active: %s',
    async (allowedPath) => {
      const root = mkdtempSync(join(tmpdir(), 'speedpatrol-opt-ext-dotdir-'));
      const repo = join(root, 'repo');
      const profileDir = join(root, 'external-profile');
      try {
        mkdirSync(join(repo, '.speedpatrol'), { recursive: true });
        mkdirSync(join(profileDir, '.speedpatrol'), { recursive: true });
        writeFileSync(join(repo, '.speedpatrol/bench.mjs'), 'export const harness = true;\n');
        gitIn(repo, 'init', '-q', '-b', 'main');
        gitIn(repo, 'add', '-A');
        gitIn(repo, 'commit', '-q', '-m', 'initial');
        const baseSha = gitIn(repo, 'rev-parse', 'HEAD');

        writeFileSync(
          join(profileDir, '.speedpatrol/speedpatrol.yml'),
          JSON.stringify({
            version: 1,
            project: { name: 'demo', source: repo },
            defaults: { iterations: 1, warmup: 0 },
            benchmarks: [
              {
                id: 'app.nav',
                kind: 'command',
                run: 'node .speedpatrol/bench.mjs',
                measures: ['.speedpatrol'],
              },
            ],
            agents: {
              optimizer: {
                enabled: true,
                use: { runtime: 'cli', command: `node ${fakeAgent} {mcp}` },
                timeoutMinutes: 5,
                checks: ['node -e "process.exit(0)"'],
                allowedPaths: [allowedPath],
              },
            },
          }),
        );

        process.env.FAKE_AGENT_SCRIPT = JSON.stringify([
          { edit: { file: '.speedpatrol/bench.mjs', from: 'true', to: 'false' } },
          { tool: 'check_policy' },
          { tool: 'finish', input: { title: 'No change', summary: 'No candidate.' } },
        ]);

        const loaded = await loadConfig(profileDir);
        const store = new Store(loaded.dir);
        const result = await runOptimizer({
          loaded,
          store,
          benchmark: loaded.benchmarks[0]!,
          baseSha,
          log: () => {},
        });

        expect(result.experiment.status).toBe('rejected');
        expect(result.experiment.reason).toBe('Optimizer checks and allowedPaths must be declared.');
        expect(await store.sessions()).toHaveLength(0);
      } finally {
        delete process.env.FAKE_AGENT_SCRIPT;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('refuses premature clean finish with zero measurements while time remains, then accepts finish after measuring', async () => {
    const root = mkdtempSync(join(tmpdir(), 'speedpatrol-opt-continue-'));
    const repo = join(root, 'repo');
    const profileDir = join(root, 'external-profile');
    const benchMarker = join(root, 'measured.marker');
    try {
      mkdirSync(join(repo, 'src/nav'), { recursive: true });
      mkdirSync(join(repo, 'bench'), { recursive: true });
      mkdirSync(join(profileDir, '.speedpatrol'), { recursive: true });
      writeFileSync(join(repo, 'src/nav/stage.mjs'), 'export const value = 1;\n');
      writeFileSync(
        join(repo, 'bench/run.mjs'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(benchMarker)}, 'ran');\n`,
      );

      gitIn(repo, 'init', '-q', '-b', 'main');
      gitIn(repo, 'add', '-A');
      gitIn(repo, 'commit', '-q', '-m', 'initial');
      const baseSha = gitIn(repo, 'rev-parse', 'HEAD');

      writeFileSync(
        join(profileDir, '.speedpatrol/speedpatrol.yml'),
        JSON.stringify({
          version: 1,
          project: { name: 'demo', source: repo },
          defaults: { iterations: 1, warmup: 0 },
          benchmarks: [
            {
              id: 'app.nav',
              kind: 'command',
              run: 'node bench/run.mjs',
              measures: ['src/nav'],
              protectedPaths: ['bench/run.mjs'],
            },
          ],
          agents: {
            optimizer: {
              enabled: true,
              use: { runtime: 'cli', command: `node ${fakeAgent} {mcp}` },
              timeoutMinutes: 5,
              checks: ['node -e "process.exit(0)"'],
              allowedPaths: ['src/nav'],
            },
          },
        }),
      );

      // First idea needed a file outside allowedPaths, so the agent tries to finish cleanly.
      // finish refuses once; the agent then tests an in-policy idea, reverts it, and finishes cleanly.
      process.env.FAKE_AGENT_SCRIPT = JSON.stringify([
        { tool: 'finish', input: { title: 'Blocked by allowedPaths', summary: 'First idea needed outside files.' } },
        { edit: { file: 'src/nav/stage.mjs', from: 'value = 1', to: 'value = 2' } },
        { tool: 'measure_change' },
        { edit: { file: 'src/nav/stage.mjs', from: 'value = 2', to: 'value = 1' } },
        { tool: 'finish', input: { title: 'Tested next in-policy idea', summary: 'Tested stage.mjs; no gain.' } },
      ]);

      const loaded = await loadConfig(profileDir);
      const store = new Store(loaded.dir);
      const result = await runOptimizer({
        loaded,
        store,
        benchmark: loaded.benchmarks[0]!,
        baseSha,
        log: () => {},
      });

      const sessions = await store.sessions();
      const events = await store.events(sessions[0]!);
      const finishOutputs = events
        .filter((event) => event.kind === 'tool-result' && event.tool === 'finish')
        .map((event) => event.output ?? '');

      expect(finishOutputs).toHaveLength(2);
      expect(finishOutputs[0]).toContain('Refused to finish yet: no in-policy candidate has been measured');
      expect(finishOutputs[1]).toBe('Tested stage.mjs; no gain.');
      expect(existsSync(benchMarker)).toBe(true);
      expect(result.experiment.status).toBe('rejected');
      expect(result.experiment.reason).toBe('The optimizer made no change.');
      expect(result.experiment.summary).toBe('Tested stage.mjs; no gain.');
    } finally {
      delete process.env.FAKE_AGENT_SCRIPT;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows a second clean finish when no further in-policy idea exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'speedpatrol-opt-exhausted-'));
    const repo = join(root, 'repo');
    const profileDir = join(root, 'external-profile');
    try {
      mkdirSync(join(repo, 'src/nav'), { recursive: true });
      mkdirSync(join(profileDir, '.speedpatrol'), { recursive: true });
      writeFileSync(join(repo, 'src/nav/stage.mjs'), 'export const value = 1;\n');

      gitIn(repo, 'init', '-q', '-b', 'main');
      gitIn(repo, 'add', '-A');
      gitIn(repo, 'commit', '-q', '-m', 'initial');
      const baseSha = gitIn(repo, 'rev-parse', 'HEAD');

      writeFileSync(
        join(profileDir, '.speedpatrol/speedpatrol.yml'),
        JSON.stringify({
          version: 1,
          project: { name: 'demo', source: repo },
          defaults: { iterations: 1, warmup: 0 },
          benchmarks: [
            {
              id: 'app.nav',
              kind: 'command',
              run: 'node -e "process.exit(0)"',
              measures: ['src/nav'],
            },
          ],
          agents: {
            optimizer: {
              enabled: true,
              use: { runtime: 'cli', command: `node ${fakeAgent} {mcp}` },
              timeoutMinutes: 5,
              checks: ['node -e "process.exit(0)"'],
              allowedPaths: ['src/nav'],
            },
          },
        }),
      );

      process.env.FAKE_AGENT_SCRIPT = JSON.stringify([
        { tool: 'finish', input: { title: 'Blocked by allowedPaths', summary: 'First idea blocked.' } },
        { tool: 'finish', input: { title: 'Exhausted allowedPaths', summary: 'No in-policy idea remained.' } },
      ]);

      const loaded = await loadConfig(profileDir);
      const store = new Store(loaded.dir);
      const result = await runOptimizer({
        loaded,
        store,
        benchmark: loaded.benchmarks[0]!,
        baseSha,
        log: () => {},
      });

      const sessions = await store.sessions();
      const events = await store.events(sessions[0]!);
      const finishOutputs = events
        .filter((event) => event.kind === 'tool-result' && event.tool === 'finish')
        .map((event) => event.output ?? '');

      expect(finishOutputs).toHaveLength(2);
      expect(finishOutputs[0]).toContain('Refused to finish yet');
      expect(finishOutputs[1]).toBe('No in-policy idea remained.');
      expect(result.experiment.status).toBe('rejected');
      expect(result.experiment.reason).toBe('The optimizer made no change.');
    } finally {
      delete process.env.FAKE_AGENT_SCRIPT;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
