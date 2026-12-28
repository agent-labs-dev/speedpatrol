# Configuration

`.speedpatrol/speedpatrol.yml`, validated when Speedpatrol starts. An unknown kind, a missing field or a duplicate benchmark id is a config error (exit code 2).

```yaml
version: 1
project:
  name: my-app
  source: .                 # the repo, relative to the folder that holds .speedpatrol/
app:
  instructions: instructions.md
  prepare:                  # once per checkout, not timed
    - run: pnpm install --frozen-lockfile && pnpm build
  setup:                    # before the benchmarks
    - run: pnpm start
      background: true
      readyUrl: http://127.0.0.1:${PORT}/health
      env: { NODE_ENV: production }
    - run: node scripts/seed.js
      capture:
        TOKEN: 'token=(\S+)'   # regex, first group; a captured value is a secret
  teardown: []
  env:
    PORT: "3000"
  secrets: [API_KEY]        # env var names that never reach a log or a model
defaults:
  iterations: 15
  warmup: 2
  timeoutMs: 60000
  rounds: 8                 # Independent A/B rounds, default alpha 0.01
benchmarks: []              # see below; the scout writes to benchmarks.json
thresholds:
  relative: 0.05            # changes under 5% are never a verdict
  absolute: 1               # nor changes under 1 (in the metric's unit)
  alpha: 0.01
  maxCv: 0.15
agents:
  scout: { use: claude, maxSteps: 60, timeoutMinutes: 30 }
  analyst: { use: claude, timeoutMinutes: 30 }   # raise it when one A/B run takes minutes
  optimizer: { use: claude, enabled: false, maxPerCycle: 1, minImprovement: 0.05, checks: ['pnpm test'], allowedPaths: [src/app.ts] }
  # optimizer.commitScope: app   # commit/PR scope when the repo allows only its own (default: benchmark id)
  github: { enabled: false, pullRequests: ready, labels: [speedpatrol] }
  # github.labels are created on the repo before the first issue or PR; an existing label is left as is
  patrol: { intervalMinutes: 30, pull: origin/main, cycles: 0 }
```

`${NAME}` in commands, URLs, headers and bodies is replaced by an env var, an `app.env` value or a captured value.

Optimizer publication must clear both `thresholds.relative` and `agents.optimizer.minImprovement`: the larger is the effective percentage floor. The absolute threshold and significance checks also apply. For example, `relative: 0.10` with `minImprovement: 0.05` requires at least 10%; it cannot publish a 5–10% improvement. Set both to `0.05` when the intended floor is 5%.

An enabled optimizer must declare `checks` and `allowedPaths`. Checks use a fresh checkout of the committed candidate. Final measurements use fresh base and candidate checkouts, excluding ignored files left by the optimizer or declared checks, and any changed file outside `allowedPaths` (exact repo-relative files or directory prefixes) or inside `protectedPaths` rejects the experiment. Each allowed path must also be covered by the benchmark's `measures` list and must not be inside any benchmark's `protectedPaths` list or `.speedpatrol`. These declarations are fail-closed: they prevent a candidate from being accepted without an explicit validation command and measured production boundary. When one idea needs files outside `allowedPaths`, the optimizer skips it and tests the next in-policy idea while working time remains.

The source checkout must be clean, and preparation must leave tracked files unchanged. Untracked experiment files are rejected; staged additions must satisfy the same path policy as other changes. Checks must leave both the experiment's file status and diff unchanged.

## Benchmarks

Every benchmark has:

| Field | Default | |
| --- | --- | --- |
| `id` | | lowercase, digits, `.`, `-`, `_` |
| `kind` | | one of the kinds below |
| `title`, `description` | | for people and agents |
| `critical` | `false` | a user-critical path: guarded by every experiment, listed first |
| `tags` | `[]` | select with `speedpatrol run <tag>` |
| `iterations`, `warmup`, `timeoutMs` | `defaults` | |
| `primary` | the kind's | the metric that decides the verdict |
| `profile` | `{ enabled: true, mode: auto }` | `mode: node`, `command` (with `command: "py-spy record -o {out} -- {cmd}"`) or `off` |

### `http`

```yaml
- id: api.orders
  kind: http
  critical: true
  request:
    url: ${BASE_URL}/api/orders?limit=50
    method: GET
    headers: { authorization: Bearer ${TOKEN} }
  expectStatus: 200
  concurrency: 1            # above 1, also p95_ms and rps per batch
```

### `web`

```yaml
- id: web.inbox
  kind: web
  url: ${BASE_URL}/inbox
  setup:                    # before the timed load; not timed
    - { name: sign-in, goto: "${BASE_URL}/login" }
    - { name: email, fill: { selector: "#email", value: "${TEST_EMAIL}" } }
    - { name: submit, click: "button[type=submit]", waitFor: "#inbox" }
  steps:                    # timed one by one after the load
    - { name: open-thread, click: ".thread >> nth=0", waitFor: ".message" }
    - { name: back, press: "Escape", waitFor: "#inbox" }
  viewport: { width: 1280, height: 800 }
  cpuThrottle: 4
  network: 4g               # none | 4g | fast-3g | slow-3g
  warm: false               # true reuses the cache between iterations
```

Each step can `goto`, `click`, `fill`, `press`, then waits for `waitFor` (visible) and/or `waitForNetworkIdle`.

### `electron`

```yaml
- id: desktop.open
  kind: electron
  run: npx electron . --remote-debugging-port=9333
  cdpPort: 9333
  readySelector: "#app-shell"
  steps: [{ name: settings, click: "#settings", waitFor: ".settings" }]
```

Without `run`, the benchmark **attaches** to an app that is already running (started by you or an e2e harness) and never launches or stops it: each iteration runs the `steps` (screen navigation), and with `reload: true` first reloads the window and times it to `readySelector`. The steps must end where they started.

```yaml
- id: desktop.navigate
  kind: electron
  cdpPort: ${CDP_PORT}          # e.g. captured from app.setup output
  page: /chat                   # the window whose URL contains this
  readySelector: '[data-testid=room-rail]'
  steps:
    - { name: inbox, click: '[data-testid=rail-inbox]', waitFor: '[data-testid=inbox-view]' }
    - { name: home, click: 'nav button:has-text("Home")', waitFor: '[data-testid=home]' }
```

A step's clock starts after its target is found and visible, and the click skips Playwright's actionability wait: in a hidden or occluded window (an e2e quiet window, Xvfb) that wait added 1-2 s to a 40 ms screen switch. [examples/electron-app](../examples/electron-app) is a full config.

### `startup`

```yaml
- id: startup.api
  kind: startup
  run: node dist/server.js
  env: { PORT: "4999" }
  ready: { url: http://127.0.0.1:4999/health }   # or { output: "listening on" }
```

### `command`

```yaml
- id: build
  kind: command
  run: pnpm build
  before: rm -rf dist       # each iteration, not timed
```

### `android`, `ios`, `maestro`

```yaml
- { id: android.open, kind: android, activity: com.example/.MainActivity, cold: true }
- { id: ios.open, kind: ios, bundleId: com.example.app, readyOutput: "FIRST_SCREEN_READY" }
- { id: mobile.checkout, kind: maestro, flow: .maestro/checkout.yaml }
```

### `custom`

```yaml
- id: render.list
  kind: custom
  run: node bench/render-list.js
  metrics:
    render_ms: { unit: ms, better: lower }
    fps: { unit: count, better: higher }
```

The command prints `{"metrics": {"render_ms": 12.3, "fps": 58}}` (or the list form `{"metrics": [{"name": "render_ms", "value": 12.3}]}`) as a line of its output; the last such line counts.

### `pty`

```yaml
- id: tui.first-reply
  kind: pty
  run: node dist/cli.js chat
  before: rm -rf .cache     # each iteration, not timed
  ready: SP_READY           # optional: the clock starts here and input is typed
  input: "hello\r"
  marker: SP_REPLY          # exact text the app writes when the reply is visible
  cols: 120
  rows: 40
```

[Terminal first replies](benchmarks.md#terminal-first-replies) describes the marker contract.

## Agents

`use` is a preset (`claude`, `codex`, `opencode`), a command (`{ runtime: cli, command: "..." }` with `{prompt}`, `{mcp}`, `{mcpUrl}`, `{workdir}`, `{timeoutSeconds}`), or a model (`{ runtime: model, via: openrouter | openai | anthropic | custom, model: "...", endpoint: "..." }`, keys from `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `SPEEDPATROL_MODEL_API_KEY`).

Each role also takes `maxSteps` (60), `timeoutMinutes` (30) and `budgetUsd` (model runtime only). [Agent time limits](running-a-patrol.md#agent-time-limits) tells how to size them.

### Package-manager environment

Commands inherit the environment except `npm_config_user_agent`: that value describes the package manager that launched Speedpatrol (for example, `npx`), not the one preparing or running your app. Removing it lets a Bun command identify itself correctly. Other variables, including registry configuration and credentials, are preserved. An explicitly configured `env.npm_config_user_agent` still takes precedence.

This is the behavior from Speedpatrol 0.4.0. Speedpatrol 0.3.0 and earlier pass `npm_config_user_agent` through unchanged, so under `npx speedpatrol` a Bun command sees npm's user agent. On those versions, start the command with `env -u npm_config_user_agent` to remove it.
