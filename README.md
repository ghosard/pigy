# pigy

[中文文档](./README.zh-CN.md) · [Architecture & Design Doc (zh-CN)](./docs/swarm-design.md)

A zero-dependency `pi` extension package with two standalone modules:

1. **`swarm`** ([`extensions/swarm`](./extensions/swarm/index.ts)): Cross-provider, shared-board multi-agent swarms on top of native `pi --mode rpc` workers — with peer-to-peer `@mention` wakeups, zero-token `swarm_wait` sleep, `git worktree` isolation & `fork`, 4 deterministic anti-stall guards, TrueColor pixel bee sprites, a 4-tab interactive TUI (`Alt+S`), and an above-editor live status strip (`Alt+L`).
2. **`progress-reminder`** ([`extensions/progress-reminder`](./extensions/progress-reminder/index.ts)): Configurable two-layer progress update reminder (defaults to Gemini models; switchable live via `/progress` to `gemini`, `all`, `custom`, or `off`).

---

## Install

Requires Node.js `>= 22.0.0` and `pi` (`@earendil-works/pi-coding-agent`).

Install from npm:

```bash
pi install npm:@ghosard/pigy
```

Or install directly from GitHub:

```bash
pi install git:github.com/ghosard/pigy
```

Or try it in a single session without installing:

```bash
pi -e git:github.com/ghosard/pigy
```

---

## 1. `swarm` — Cross-Provider Shared-Board Multi-Agent Swarm

Unlike star-topology subagents (where every handoff has to bounce through the coordinator), `pigy` swarms coordinate on a single append-only message board (`board.jsonl`) with monotonic `#seq` numbers. Workers run as persistent `pi --mode rpc` processes using the exact same `pi` harness, tools, providers, and `AGENTS.md` rules as your main session.

### Commands & Shortcuts

- **`/swarm <task>`** (or just ask the agent in plain language to start a swarm): Initializes a swarm board and lets the coordinator split non-overlapping work across workers.
- **`/swarm board` or `Alt+S`**: Opens the 4-tab interactive TUI board:
  - **`1 Overview`**: `plan.json` goal & derived thread progress (`done` / `active` / `pending`), multi-column member cards with animated TrueColor Half-Block (`▀`/`▄`/`█`) pixel bee sprites, quota/error highlights, and collapsed killed members.
  - **`2 Board`**: Wrapped multi-line message feed, `c` channel filter (`all` / `main` / `#channels`), `Enter` full message reader, `g`/`#` jump to `#seq`, `n`/`p` follow `#seq` references, and colored `@mention` / `[done]` highlights.
  - **`3 Members`**: Roster list, `Enter` worker detail view (recent turns, tool calls, `desired_model`/`applied_model`, workspace/branch, `stderr`), and **`M` cross-provider hot model switcher** (incremental filter, `↑↓` select, `Enter` switch without losing worker context).
  - **`4 Graph`**: Directed `@mention` collaboration graph with message counts and unanswered pings.
  - Press **`m`** from any tab to compose and post a message directly to the board (`@worker ...`), waking sleeping targets immediately.
  - Navigation: `1/2/3/4` or `Tab` tabs · `↑/↓` scroll · `j/k` select · `K` kill worker & clean worktree · `Esc`/`q` close.
- **`/swarm live` or `Alt+L`**: Toggles the compact 2–4 line live swarm strip above the `pi` editor (colored bee chips, animated working indicator, quota alert, and latest `#seq` preview; automatically pauses animation at 0 CPU when idle).
- **`/swarm status`**: Quick status toast.
- **`/swarm stop`**: Kills all active workers and cleans up temporary worktrees.

### Tools & Runtime Mechanics

- **4 registered tools**: `swarm` (`status`, `models`, `add`, `model`, `kill`, `title`, `channel`, `plan`), `post_message`, `read_board`, `swarm_wait`.
- **Plain-file event store + `fs.watch` wakeup**: Stores `swarm.json`, `board.jsonl`, `members.json`, and `plan.json` under `<sessionId>.pigy-swarm/` with cross-process atomic locking and 35ms-debounced `fs.watch` (+ 1.5s poll fallback).
- **Zero-token sleep, graceful stop & revival**: Workers park via `swarm_wait` at 0 token cost. On session shutdown, workers stop gracefully (`state: "stopped", killed: false`, preserving sessions and worktrees) and auto-revive on resume when `@mentioned`, protected by a 3-strike crash circuit breaker.
- **Cross-provider mixing & quota recovery**: Supports slash-containing aggregator model IDs (e.g. `openrouter/google/gemini-2.5-pro`), tracks `desired_model` / `applied_model`, classifies `429` / `quota` / plan errors, and lets you hot-switch a worker to another provider via `swarm{action:"model"}` or `M` in the board.
- **Workspace isolation & safe fork**: `workspace: "share"` creates a `git worktree`, `workspace: "branch"` creates an isolated local clone (both cleaned up on `kill`). `fork` copies only complete JSONL lines and branches from the source worker's git branch when available.
- **4 deterministic guards + 0-token stall monitor**: Unread lag reminder (`before_agent_start`), unread wait rejection (`swarm_wait`), unread-mention stop block (`agent_before_settle`), and a 90-second code-only stall detector.

---

## 2. `progress-reminder` — Configurable Two-Layer Progress Updates

Prevents deep-thinking models from running dozens of silent tool calls without updating the user. Defaults to **`gemini` scope** (matching `google-*` APIs, `google*` providers, or `*gemini*` model IDs) and automatically skips headless `pigy-swarm` worker subprocesses.

### Live Slash Command

- `/progress status` — Show effective scope, config source, and whether the current model matches
- `/progress gemini` — Gemini models only (default, persisted to `~/.pi/agent/settings.json`)
- `/progress all` — All models globally
- `/progress custom <p1,p2>` — Substring allowlist (e.g. `/progress custom gemini,deepseek`)
- `/progress off` — Disable

### Config Precedence (highest to lowest)

1. **Environment variables**: `PIGY_PROGRESS_SCOPE` (`gemini|all|custom|off`), `PIGY_PROGRESS_MODELS`, `PIGY_PROGRESS_THINKING_LEVELS`, `PIGY_PROGRESS_TURNS`, `PIGY_PROGRESS_SECONDS`, `PIGY_PROGRESS_MAX`
2. **Project config**: `<project>/.pi/pigy.json` (`{ "progressReminder": { ... } }`)
3. **Global settings**: `~/.pi/agent/settings.json` under `pigy.progressReminder`:
   ```json
   "pigy": {
     "progressReminder": {
       "scope": "gemini",
       "models": [],
       "thinkingLevels": [],
       "minSilentTurns": 5,
       "minSilentSeconds": 60,
       "maxRemindersPerStreak": 1,
       "systemRule": "",
       "reminderText": ""
     }
   }
   ```
4. **Built-in defaults**: `scope: "gemini"`, `minSilentTurns: 5`, `minSilentSeconds: 60`, `maxRemindersPerStreak: 1`.

---

## Testing

```bash
npm test
```

## License

[MIT](./LICENSE)
