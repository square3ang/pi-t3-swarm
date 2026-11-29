# pi-t3-swarm

An AGY-style multi-agent swarm skill for [Pi](https://github.com/badlogic/pi-mono) running inside [T3 Code](https://github.com/pingdotgg/t3code), powered by T3 Code's native orchestration tools (`orchestrator_capabilities`, `delegate_task`, `t3_thread_send`, `task_cancel`, `preview_open`, and `html_render`).

## What It Includes

- **Shared public message board** (`scripts/board.mjs`): zero-dependency, directory-locked JSONL board stored outside git (`/tmp/t3-swarm/<swarmId>/`) so worktrees stay clean.
- **Persistent workers (`working` ↔ `waiting`)**: workers keep their conversation history across turns inside their `childThreadId` and wake on `@mention` via `t3_thread_send` (while independent reviews/re-checks always spawn a fresh `delegate_task`).
- **Worktree isolation & cross-provider routing**: concurrent writers run in `isolation: "worktree"`; scouts/reviewers run in `isolation: "shared"`; optional per-worker provider/model selection from `orchestrator_capabilities`.
- **Worker-spawned helpers & ownership**: workers granted `--allow-helpers` can spawn and cancel bounded depth-1 helpers for their own slice.
- **Stall detection**: `board.mjs stalled` flags idle `working` members and full-swarm `waiting` deadlocks (optionally paired with `schedule_task`).
- **Live Swarm Panel + inline snapshot** (`scripts/panel.mjs` + `assets/swarm_board/`):
  - Loopback (`127.0.0.1`) server serving the authentic `swarm_board` UI (ported from [opencode-swarm](https://github.com/aankekek/opencode-swarm) / Antigravity's `swarm_board` sidecar): **Overview** (Goal, work groups, task cards, Progress Reel screenshots), **Board** (search, filters, `#<seq>` citations, `@mention` highlights), **Members**, **Graph** (**Hive** thread-cell view, **@mention** graph, **Replay** scrubber, **Export GIF**), and **Raw** (`members.json`, `board.jsonl`, `view.json`).
  - Static T3 theme-compliant HTML renderer (`panel.mjs render`) for inline `html_render` thread snapshots.

## Install

Clone directly into your Pi skills directory:

```sh
git clone https://github.com/square3ang/pi-t3-swarm.git ~/.pi/agent/skills/t3-swarm
```

Start a new Pi thread inside T3 Code and invoke:

```text
$t3-swarm <your goal>
```

Pass `no panel` in your prompt to skip opening the live Preview side pane.

## Requirements

- Node.js 20+ (zero npm dependencies)
- Pi running inside T3 Code with T3 orchestration MCP tools enabled

## Tests

```sh
npm test
# or
node --test scripts/*.test.mjs
```

## Known T3 Code Limits vs Native AGY Swarm

- **No push-on-write daemon**: writing to `board.jsonl` does not auto-wake threads; posters call `t3_thread_send` for `WAKE` targets printed by `board.mjs post`.
- **No thread `fork`**: approximate by spawning a new `delegate_task` referencing `board.mjs read <swarmId>`.
- **No in-place `model` hot-swap**: mark the old worker `stopped`/`killed` and spawn a replacement on the new model.

## Credits

Live panel frontend `assets/swarm_board/` and mention/channel helpers adapted from [opencode-swarm](https://github.com/aankekek/opencode-swarm) / Antigravity's `swarm_board` sidecar.

## License

MIT
