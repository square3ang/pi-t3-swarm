# pi-t3-swarm

An AGY / [opencode-swarm](https://github.com/aankekek/opencode-swarm)-style multi-agent **Pi Extension** running on [T3 Code](https://github.com/pingdotgg/t3code)'s native orchestration engine (`orchestrator_capabilities`, `delegate_task`, `t3_thread_send`, `task_cancel`, and `preview_open`).

## Architecture (1:1 with `opencode-swarm`, zero npm dependencies)

- **Native Pi Extension (`extension/index.js`)**: registers 4 first-class Pi tools (`swarm`, `post_message`, `read_board`, `swarm_wait`; the three board tools are `deferred` and activated only while the session is a swarm member or coordinator, so other sessions skip their declarations), the `/swarm` slash command, and lifecycle hooks (`tool_call`, `message_end`, `agent_start`, `agent_end`, `before_agent_start`).
- **Automatic `@mention` / `@all` / `@#channel` wakeups (`extension/wake.js`)**: calling `post_message` automatically wakes waiting peers via T3 Code's `t3_thread_send` (`T3_MCP_URL` HTTP MCP or `acp-mcp-call`) with channel-isolated unread feeds — no manual CLI wakeups needed. Independent `verifier` reviews always require a fresh `swarm{action:"add", role:"verifier"}` per T3 Code's review-separation rule.
- **Live activity, cursors, channels & plan (`extension/store.js`, `extension/policy.js`)**:
  - Directory-locked atomic store outside git (`/tmp/t3-swarm/<swarmId>/`) with O(1) `T3CODE_THREAD_ID` → member resolution so coordinator and every delegated Pi worker automatically know their own identity.
  - Real `last_read_seq` / `unread` tracking, private/topic channels (`@#channel`), `owned_globs` conflict checks, depth-1 helper ownership enforcement, live tool-call `steps`/`activity`, and error/quota `systemAttention`.
- **Authentic `swarm_board` Preview Panel (`scripts/panel.mjs` + `assets/swarm_board/`)**:
  - Auto-opens in T3 Code's Preview side pane (`preview_open`) when a swarm starts (`panel: false` to disable): **Overview** (Goal, work groups, task cards, Progress Reel screenshots), **Board** (search, filters, channels, `#<seq>` citations), **Members** (live status, steps, activity, unread), **Graph** (**Hive**, **Mentions**, **Replay**, **Export GIF**), and **Raw**.
  - Also includes `scripts/panel.mjs render` for static T3 theme-compliant `html_render` snapshots.

## Install

### Option 1 — Pi package install (Recommended)

```sh
pi install git:github.com/square3ang/pi-t3-swarm
```

### Option 2 — Local clone into Pi extensions

```sh
git clone https://github.com/square3ang/pi-t3-swarm.git ~/.pi/agent/extensions/t3-swarm
```

Then in any Pi thread inside T3 Code:

```text
/swarm <your goal>
```

## Requirements & Tests

- Node.js 20+ (zero external npm dependencies)
- Pi running inside T3 Code (exposing `T3_MCP_URL` + `T3_MCP_BEARER_TOKEN` or `T3_ACP_MCP_NODE`, and `T3CODE_THREAD_ID`)

```sh
npm test
```

## Known T3 Code Limits vs Native AGY / OpenCode Swarm

- **No thread `fork`**: spawn a fresh worker referencing `#seq` / `read_board`.
- **No in-place `model` hot-swap**: `swarm{action:"kill"}` the old worker and `swarm{action:"add", model:"..."}` a replacement.

## Credits

Swarm orchestration architecture (`tools`/`wake`/`policy`/`prompts`/`channels`) and `assets/swarm_board/` frontend adapted from [opencode-swarm](https://github.com/aankekek/opencode-swarm) / Antigravity's `swarm_board` sidecar.

## License

MIT
