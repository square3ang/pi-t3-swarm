---
name: t3-swarm
description: >
  Run a true AGY-style multi-agent swarm on T3 Code's native orchestration
  engine: shared public message board (`scripts/board.mjs`), persistent workers
  (`working` <-> `waiting` via `delegate_task` + `t3_thread_send`), direct
  `@mention` peer wakeups, isolated git worktrees, worker-spawned helpers,
  optional cross-provider routing, and stall monitoring. Trigger on `/t3-swarm`,
  `$t3-swarm`, "run a swarm", "parallel swarm", or multi-agent coordinated
  tasks in T3 Code.
---

# T3 Swarm (AGY-Style Multi-Agent Swarm on T3 Code)

Coordinate a team of persistent worker agents sharing a public message board using T3 Code's native orchestration tools (`orchestrator_capabilities`, `delegate_task`, `t3_thread_send`, `task_cancel`, `t3_thread_read`, and optional `schedule_task`).

## How AGY Swarm Maps to T3 Code

| AGY Swarm Concept | T3 Code Implementation |
| :--- | :--- |
| Shared message board | `node ~/.pi/agent/skills/t3-swarm/scripts/board.mjs` (locked `/tmp/t3-swarm/<swarmId>/` outside git) |
| `swarm add` (`workspace: "share"/"branch"`) | `delegate_task(..., { isolation: "worktree", mode: "async" })` + `board.mjs register` |
| `swarm add` (`workspace: "inherit"`) | `delegate_task(..., { isolation: "shared", mode: "async" })` + `board.mjs register` |
| Worker `working` <-> `waiting` | Worker finishes turn -> posts + marks `waiting`; conversation stays alive in its `childThreadId` |
| `@mention` wakeup | `board.mjs post` resolves mentions -> caller wakes `waiting` peer via `t3_thread_send(threadId, ..., mode: "auto")` |
| Worker helper spawn | Worker with `--allow-helpers` calls `delegate_task` + `board.mjs register --owner <self>` |
| `swarm kill` | Land branch first -> `task_cancel(taskId)` -> `board.mjs state <name> killed --by <caller>` |
| `swarm_monitor` | `board.mjs stalled` on wakeups, or optional `schedule_task` interval check for large/long runs |
| Swarm UI Pane | Live side panel (`panel.mjs serve` + `preview_open`) or inline snapshot (`panel.mjs render` + `html_preview`/`html_render`) |

## T3 Code Hard Rules (Never Violate)

1. **Capabilities once**: Call `orchestrator_capabilities` once per thread before the first `delegate_task`. Only re-call after a provider error or a user-requested provider switch.
2. **Never poll**: Start workers with `delegate_task(..., { mode: "async" })`, register them on the board, and **end your turn** so completion wakeups resume you. Never poll `task_status`, `sleep`, or busy-wait.
3. **Never fake worktrees**: Use `isolation: "worktree"` for any worker that edits files or runs builds concurrently. Never create git worktrees in the shell or inside a worker's prompt.
4. **Separate reviews (critical)**: Every independent review or re-check MUST be a **new** `delegate_task` (`role: "review"`, `isolation: "shared"`)—**never** `t3_thread_send`. Reserve `t3_thread_send` strictly for persistent non-review workers (waking a `waiting` implementer/researcher on `@mention`, peer handoffs, or follow-up work). Fix trivial 1–2 line review nits yourself during landing.
5. **Cancellation**: Stop a running or obsolete worker with `task_cancel(taskId)`—never `t3_thread_interrupt` on a `childThreadId`.
6. **Provider fidelity**: Use only providers, models, and `target.options` returned by `orchestrator_capabilities`. If a user-requested provider or model is unavailable, say so—never silently switch or fall back to CLIs.
7. **Thread links**: When referencing a worker thread in your reply to the user, mention it by its `link` verbatim.

## Board CLI Quick Reference

```sh
BOARD="node $HOME/.pi/agent/skills/t3-swarm/scripts/board.mjs"

# 1. Start a swarm
$BOARD init --title "Short Title" --goal "Concrete goal" [--id <slug>] [--coordinator-thread <id>]

# 2. Register a spawned worker (auto-posts public @<name> brief to the board)
$BOARD register <swarmId> --name <name> --role <role> \
  --isolation <shared|worktree> --model <model> \
  --thread-id <childThreadId> --task-id <taskId> \
  [--owner <coordinator|parent-worker>] [--allow-helpers] --brief "<assignment>"

# 3. Post to the shared board (parses @mentions & prints WAKEUP TARGETS)
$BOARD post <swarmId> --from <name> --body "@peer <message>" [--kind message|handoff|blocker|decision|nudge]

# 4. Update worker lifecycle state
$BOARD state <swarmId> <name> <working|waiting|stopped|killed> \
  [--by <caller>] [--task-id <newTaskId>] [--branch <git-branch>] [--note "<text>"]

# 5. Inspect board / roster / stalls / cleanup
$BOARD read <swarmId> [--since <seq>] [--tail <n>] [--mentions <name>]
$BOARD status <swarmId>
$BOARD stalled <swarmId> [--minutes 10]
$BOARD cleanup <swarmId>

# 6. Swarm Panel (live side panel or inline thread snapshot)
PANEL="node $HOME/.pi/agent/skills/t3-swarm/scripts/panel.mjs"
$PANEL serve <swarmId> [--port 0] [--json]       # start local loopback panel server (auto-stopped by board.mjs cleanup)
$PANEL stop <swarmId>                             # stop live panel server early
$PANEL render <swarmId> --out /tmp/swarm-<swarmId>.html [--tail 14]
```

Worker naming rule (enforced by `board.mjs`): lowercase `^[a-z0-9][a-z0-9_-]{0,23}$`, never `all`, `coordinator`, or `coordinator-*`.

## Execution Protocol

### Phase 0 — Orient, Plan & Initialize Board
1. Do a brief read-only orientation if the codebase layout is unknown (do not over-explore).
2. Partition the goal into **non-overlapping** worker slices:
   - Authors / implementers / fixers -> `isolation: "worktree"`, `role: "implementation"` or `"test"`.
   - Scouts / investigators / verifiers -> `isolation: "shared"`, `role: "research"` or `"general"`.
   - Shard homogeneous work as `<name>-1`..`<name>-k` with explicit file/module boundaries so merges stay conflict-free.
3. Call `orchestrator_capabilities` once if assigning specific providers/models.
4. Initialize the board: `$BOARD init --title "<title>" --goal "<goal>"`. Record `SWARM_ID`.
5. **Always open the live Swarm Panel** (unless the user explicitly opts out, e.g. "no panel"):
   - Start `$PANEL serve <swarmId> --port 0 --json` as a background daemon (`nohup ... >/tmp/swarm-panel-<swarmId>.log 2>&1 &` or daemon shell task) and read the bound `port` (from stdout or `/tmp/t3-swarm/<swarmId>/panel.port`).
   - Open it immediately in T3 Code's Preview side pane: `preview_open({ target: { kind: "environment-port", port }, open: true })`.
   - If `preview_open` is unavailable or unsupported in the current client, log the local URL once and continue without blocking the swarm (optionally render an inline snapshot with `$PANEL render` + `html_preview` + `html_render`).

### Phase 1 — Spawn Persistent Workers (`add`)
Spawn ready workers in **one parallel turn** via `delegate_task` (`mode: "async"`):
- `title`: `[swarm:<swarmId>] <name> — <role>`
- `role`: `implementation` | `research` | `test` | `design` | `general` (use `review` only for one-shot reviewers)
- `isolation`: `"worktree"` for writers, `"shared"` for readers
- `target`: optional `{ providerInstanceId, model, options }`
- `task`: self-contained brief (children see **no** parent history and **no** secrets). Use the **Worker Brief Template** below.

Right after `delegate_task` returns each `{ taskId, childThreadId }`, register every worker with `$BOARD register ... --brief "<summary>"` (so every member can see everyone else's brief on the public board). Then post a 1-line status update to the user and **end your turn** to wait for completion wakeups.

### Worker Brief Template (Include in Every Persistent Worker's `task`)

```text
You are worker `<name>` in swarm `<swarmId>` (owner: `<coordinator|parent-worker>`).
Board CLI: `node ~/.pi/agent/skills/t3-swarm/scripts/board.mjs`

GOAL: <overall swarm goal>
YOUR OWNERSHIP: <exact files/modules/responsibilities you own; what NOT to touch>
DONE LOOKS LIKE: <concrete acceptance criteria & checks to run>
WORKSPACE: <"worktree — commit changes on your branch before sleeping" | "shared — read-only, do not edit files">

SWARM BOARD & @MENTION PROTOCOL:
1. First read the public board to see team context and sibling assignments:
   `node ~/.pi/agent/skills/t3-swarm/scripts/board.mjs read <swarmId>`
2. Coordinate publicly via the board using `@<name>`, `@coordinator`, or `@all`:
   `node ~/.pi/agent/skills/t3-swarm/scripts/board.mjs post <swarmId> --from <name> --body "<update or @mention>"`
3. Waking mentioned peers (required — writing the board does not auto-wake threads):
   Check the `WAKEUP TARGETS` printed by `board.mjs post`:
   - `WAKE @peer`: call `t3_thread_send(threadId="<peerThreadId>", mode="auto", message="...")` to wake that waiting peer with its conversation intact, then run `board.mjs state <swarmId> <peer> working --task-id <returnedTaskId>`.
   - `BUSY @peer`: already working; let it read on its next turn (use `t3_thread_send` only if urgent).
   - `SKIP @peer` (killed): never revive; ask `@coordinator` if a replacement is needed.
   - Never use `t3_thread_send` to run an independent review or re-check (ask `@coordinator` to spawn a fresh review delegate).
   - Cap peer back-and-forth to 2 bounces per issue; if unresolved, escalate to `@coordinator`.
4. Before ending your turn, post your status/handoff on the board and put yourself to sleep:
   `node ~/.pi/agent/skills/t3-swarm/scripts/board.mjs state <swarmId> <name> waiting [--branch <git-branch>]`
   Your thread stays alive (`waiting`); future `@mentions` will wake you with full context.
5. HELPERS: <Either "Do not spawn subagents." OR "You may spawn helpers for your slice via `delegate_task(mode: 'async')`, register each with `board.mjs register <swarmId> --owner <name> ...`, have them report to `@<name>`, and `task_cancel` + `board.mjs state <swarmId> <helper> killed --by <name>` once landed. Helpers must not spawn sub-helpers.">
```

### Phase 2 — Coordinate, Wake Peers, Review & Monitor
When completion wakeups resume you:
1. Read new board posts: `$BOARD read <swarmId> --since <lastSeenSeq>` and `$BOARD status <swarmId>`.
2. **Continue persistent workers (`waiting` -> `working`)**:
   - Post instructions mentioning `@<worker>` via `$BOARD post <swarmId> --from coordinator --body "@<worker> ..."`.
   - Call `t3_thread_send(threadId, message, mode: "auto")` for each `WAKE` target and record the returned `taskId`:
     `$BOARD state <swarmId> <worker> working --task-id <newTaskId>`.
   - End your turn and wait for wakeups.
3. **Independent reviews & re-checks**:
   - Always spawn a **fresh** `delegate_task` (`role: "review"`, `isolation: "shared"`, optionally a different model/provider) with the author's branch/diff scope and acceptance criteria.
   - Register it as e.g. `review-1`; once its findings are posted to the board, mark it `killed` and wake the persistent implementer via `t3_thread_send` to address non-trivial findings (or fix 1–2 trivial nits yourself during landing).
4. **Swarm Panel updates & inline snapshot**:
   - The live side panel started in Phase 0 serves the authentic `swarm_board` UI (Overview + Board + Members + Graph/Hive + Replay + GIF Export + Raw) and auto-refreshes every 1.5s from `/api/swarm`. Workers can include `Screenshot: /abs/path.png | caption` lines in board posts to populate the Overview progress reel.
   - For a static inline snapshot in chat (or when `preview_open` is unavailable): run `$PANEL render <swarmId> --out /tmp/swarm-<swarmId>.html`, inspect with `html_preview({ path })`, then show inline with `html_render({ path, title, height: contentHeight })`.
5. **Stall detection (optional monitor)**:
   - Small swarms (1–2 workers): run `$BOARD stalled <swarmId>` on wakeups.
   - Large or long-running swarms (3+ workers): you may create a temporary `schedule_task` (`type: "interval"`, `everyMs: 300000`) whose prompt runs `$BOARD stalled <swarmId>`, checks if any `working` member is stuck (`t3_thread_read`) or if all members are `waiting` with open work, posts one `@nudge`, and wakes the single member who can unstick the swarm. **Always delete it with `delete_scheduled_task` before finishing.**
6. **Model/quota recovery**:
   - If a worker hits quota/capacity or the user requests another model, cancel any active run (`task_cancel`), mark it `stopped` or `killed`, and spawn a new worker on the new model pointing it at `$BOARD read <swarmId>` and the existing branch.

### Phase 3 — Land, Kill & Clean Up
1. **Land work BEFORE killing workers**: Integrate finished `worktree` branches into the target branch (merge or cherry-pick in dependency order, resolving conflicts cleanly).
2. **Verify**: Run project-level checks (typecheck, lint, test suite) once after integration.
3. **Kill & clean up**:
   - Cancel any lingering active runs with `task_cancel(taskId)` (never `t3_thread_interrupt`).
   - Mark remaining active workers `killed`: `$BOARD state <swarmId> <name> killed --by coordinator`.
   - Delete any monitor scheduled task (`delete_scheduled_task`).
   - Remove temporary board state (also stops any running live panel server): `$BOARD cleanup <swarmId>`.
4. Report concisely to the user: landed branches/commits per worker, verification results, any thread `link`s verbatim, and remaining risks or skipped checks.

## Known T3 Code Limits vs Native AGY Swarm

- **No push-on-write daemon**: Writing to `board.jsonl` does not automatically wake threads. Posters MUST call `t3_thread_send` for `WAKE` targets printed by `board.mjs post`.
- **No conversation `fork`**: T3 Code cannot clone an existing thread's history into a new worker. Approximate by spawning a new `delegate_task` pointing to `board.mjs read <swarmId>` and a concise summary from `t3_thread_read`.
- **No in-place `model` hot-swap**: T3 Code cannot change a `waiting` worker's model while keeping its provider session. Mark the old worker `stopped`/`killed` and spawn a replacement on the new model referencing the board and branch.
