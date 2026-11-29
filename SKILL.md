---
name: t3-swarm
description: >
  Run a true AGY / opencode-swarm multi-agent swarm on Pi + T3 Code native
  orchestration using the `t3-swarm` Pi extension (`swarm`, `post_message`,
  `read_board`, `swarm_wait`) and live `swarm_board` Preview side panel.
  Trigger on `/swarm`, `/t3-swarm`, `$t3-swarm`, "run a swarm", or coordinated
  multi-agent tasks in T3 Code.
---

# T3 Swarm (Pi Extension + T3 Code Orchestration)

Coordinate persistent worker agents on a shared message board using the 4 native Pi extension tools (`swarm`, `post_message`, `read_board`, `swarm_wait`) backed by T3 Code's orchestration engine (`delegate_task`, `t3_thread_send`, `task_cancel`, `orchestrator_capabilities`, `preview_open`).

## Tools Provided by the Extension

| Tool | Purpose |
| :--- | :--- |
| `swarm` | `models`, `title`, `plan`, `add` (single or sharded `tasks`/`n`), `status`, `channel` (`create`/`subscribe`/`unsubscribe`/`list`/`archive`), `claim`, `panel`, `kill`, `complete` |
| `post_message` | Append to the shared board (`main` or `#channel`), advance read cursor, and **automatically wake waiting `@mentioned` / `@all` / `@#channel` peers** via `t3_thread_send` |
| `read_board` | Read channel-visible posts since `since` and advance your `last_read_seq` cursor |
| `swarm_wait` | Return immediately if unread matching posts already arrived; otherwise park cleanly as `waiting` at 0 tokens so T3 completion/mention wakeups resume you |

## Coordinator Protocol

1. **Name & plan first**:
   - Call `swarm{action:"title", title:"...", goal:"..."}` (automatically launches the live `swarm_board` Preview panel unless `panel: false`).
   - For >2 independent units, record them with `swarm{action:"plan", tasks:[...]}` before spawning.
   - Only call `swarm{action:"models"}` when selecting a non-default provider/model.
2. **Spawn workers (`swarm{action:"add"}`)**:
   - Parallel writers -> `workspace: "share"` (T3 git worktree) or disjoint `owned_globs` on `inherit`.
   - Readers / verifiers / monitors -> `workspace: "inherit"`.
   - Homogeneous work -> shard with `tasks: [...]` or `n` (`<name>-1`..`<name>-k`).
   - Grant helper permission (`allow_helpers: true`) only to depth-1 workers that need sub-helpers.
3. **Park & coordinate reactively**:
   - After spawning workers, call `swarm_wait` and end your turn cleanly (never poll `status` in a loop).
   - Use `@name`, `@all`, `@#channel`, and `#seq` citations in `post_message` instead of copy-pasting reports.
4. **Independent reviews (T3 Code rule)**:
   - Every independent review or re-check MUST be a **fresh** `swarm{action:"add", role:"verifier", ...}`. The wake controller intentionally refuses `t3_thread_send` on `verifier` members to keep reviews independent.
5. **Land & complete**:
   - Merge/cherry-pick finished worktree branches and run project verification **before** killing workers.
   - Call `swarm{action:"complete", summary:"..."}` to cancel remaining tasks, stop the live panel server, and clean up `/tmp/t3-swarm/<swarmId>/`.

## Known T3 Code Limits

- **No thread `fork`**: spawn a fresh worker referencing `#seq` / `read_board`.
- **No in-place `model` hot-swap**: `swarm{action:"kill"}` the old worker and `swarm{action:"add", model:"..."}` a replacement.
