import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createT3SwarmExtension } from "./index.js";
import { buildSwarmApiPayload } from "../scripts/panel.mjs";

function createMockPiHarness({ threadId = "thr_coord", invoke }) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const statuses = new Map();
  const notifications = [];
  const sentUserMessages = [];

  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    sendUserMessage(msg) {
      sentUserMessages.push(msg);
    },
  };

  const ctx = {
    sessionManager: { getSessionId: () => threadId },
    ui: {
      setStatus(k, v) {
        statuses.set(k, v);
      },
      notify(msg, level) {
        notifications.push({ msg, level });
      },
    },
  };

  const t3Bridge = {
    getCurrentThreadId: () => threadId,
    isAvailable: () => true,
    getCapabilities: async () => invoke("orchestrator_capabilities", {}),
    delegateTask: async (args) => invoke("delegate_task", args),
    sendThread: async (tid, message, opts) => invoke("t3_thread_send", { threadId: tid, message, ...opts }),
    cancelTask: async (taskId, reason) => invoke("task_cancel", { taskId, reason }),
    openPreviewPort: async (port) => invoke("preview_open", { port }),
  };

  const ext = createT3SwarmExtension({ t3Bridge, autoPanel: false });
  ext(pi);

  return {
    tools,
    commands,
    statuses,
    notifications,
    sentUserMessages,
    async callTool(name, params) {
      const def = tools.get(name);
      assert.ok(def, `tool "${name}" should be registered`);
      return def.execute("call-1", params, undefined, undefined, ctx);
    },
    async emit(event, payload = {}) {
      const list = handlers.get(event) || [];
      let last;
      for (const fn of list) last = await fn(payload, ctx);
      return last;
    },
  };
}

test("Pi extension full AGY/opencode-swarm lifecycle: plan, sharded add, auto-wake, channels, cursors, hooks, verifier guard, complete", async () => {
  const prevRoot = process.env.T3_SWARM_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-t3-swarm-ext-"));
  process.env.T3_SWARM_ROOT = root;

  let seqCounter = 1;
  const mcpCalls = [];
  const invoke = async (name, args) => {
    mcpCalls.push({ name, args });
    if (name === "orchestrator_capabilities") {
      return { providers: [{ providerInstanceId: "claudeAgent", models: [{ id: "claude-opus-5-5" }] }] };
    }
    if (name === "delegate_task") {
      const id = seqCounter++;
      return { taskId: `tsk_${id}`, childThreadId: `thr_w${id}`, link: `[worker ${id}](t3://thread/thr_w${id})` };
    }
    if (name === "t3_thread_send") {
      return { taskId: `tsk_wake_${seqCounter++}`, threadId: args.threadId };
    }
    if (name === "task_cancel") {
      return { cancelled: true };
    }
    return { ok: true };
  };

  try {
    const coord = createMockPiHarness({ threadId: "thr_coord", invoke });
    assert.deepEqual([...coord.tools.keys()].sort(), ["post_message", "read_board", "swarm", "swarm_wait"]);

    // 1. Models & title & plan
    const models = (await coord.callTool("swarm", { action: "models" })).details;
    assert.equal(models.ok, true);
    assert.equal(models.capabilities.providers[0].providerInstanceId, "claudeAgent");

    const titled = (await coord.callTool("swarm", { action: "title", title: "Auth Overhaul", goal: "Migrate auth to PKCE" })).details;
    assert.equal(titled.ok, true);
    const swarmId = titled.swarm_id;

    const planned = (await coord.callTool("swarm", { action: "plan", tasks: ["Backend PKCE", "Frontend login", "E2E tests"] })).details;
    assert.equal(planned.ok, true);
    assert.equal(planned.units.length, 3);

    // 2. Spawn sharded workers + a verifier
    const added = (
      await coord.callTool("swarm", {
        action: "add",
        name: "dev",
        workspace: "share",
        tasks: ["Backend PKCE", "Frontend login"],
        task_ids: [1],
        brief: "Implement PKCE slice",
        allow_helpers: true,
      })
    ).details;
    assert.equal(added.ok, true);
    assert.deepEqual(
      added.spawned.map((s) => s.name),
      ["dev-1", "dev-2"],
    );
    assert.equal(added.spawned[0].isolation, "worktree");

    const verifierAdded = (
      await coord.callTool("swarm", {
        action: "add",
        name: "verifier",
        role: "verifier",
        workspace: "share", // Verifier must still be coerced to shared checkout!
        brief: "Verify PKCE diff",
      })
    ).details;
    assert.equal(verifierAdded.ok, true);
    assert.equal(verifierAdded.spawned[0].isolation, "shared");

    // 3. Spin up worker harnesses bound by their childThreadIds (simulating real T3 delegated Pi threads!)
    const dev1 = createMockPiHarness({ threadId: added.spawned[0].threadId, invoke });
    const dev2 = createMockPiHarness({ threadId: added.spawned[1].threadId, invoke });
    const verifier = createMockPiHarness({ threadId: verifierAdded.spawned[0].threadId, invoke });

    // Lifecycle hooks: tool_call updates live activity & steps; agent_end marks waiting!
    await dev1.emit("tool_call", { toolName: "edit_file", input: { Path: "/repo/src/auth.ts" } });
    await dev2.emit("agent_end"); // dev-2 sleeps as waiting
    await verifier.emit("agent_end"); // verifier sleeps as waiting

    // Create a private channel #api and subscribe dev-1 + dev-2 (NOT verifier unless global)
    const chCreated = (
      await coord.callTool("swarm", { action: "channel", op: "create", channel: "api", topic: "API contract", members: ["dev-1", "dev-2"] })
    ).details;
    assert.equal(chCreated.ok, true);

    // 4. dev-1 posts mentioning @dev-2 (waiting) and @verifier (waiting, role=verifier)
    const posted = (
      await dev1.callTool("post_message", {
        channel: "api",
        body: "@dev-2 /v2/token ready. @verifier please verify #4",
      })
    ).details;
    assert.equal(posted.ok, true);

    // Verify automatic t3_thread_send woke @dev-2, while @verifier was NOT woken via t3_thread_send (fresh review rule!)
    const dev2Wake = posted.wakes.find((w) => w.name === "dev-2");
    assert.equal(dev2Wake.status, "woken");
    assert.equal(dev2Wake.threadId, added.spawned[1].threadId);
    assert.ok(mcpCalls.some((c) => c.name === "t3_thread_send" && c.args.threadId === added.spawned[1].threadId));

    // When coord mentions @verifier on main, wake controller reports needs_fresh_verifier instead of calling t3_thread_send
    const verPost = (await coord.callTool("post_message", { body: "@verifier re-check PKCE" })).details;
    const verWake = verPost.wakes.find((w) => w.name === "verifier");
    assert.equal(verWake.status, "needs_fresh_verifier");
    assert.ok(!mcpCalls.some((c) => c.name === "t3_thread_send" && c.args.threadId === verifierAdded.spawned[0].threadId));

    // 5. dev-1 calls swarm_wait when no unread mentions -> parks as waiting
    const waited = (await dev1.callTool("swarm_wait", { mentions_only: true })).details;
    assert.equal(waited.status, "waiting");

    // 6. dev-1 spawns a helper and kills ONLY its own helper (cannot kill dev-2!)
    const helperRes = (
      await dev1.callTool("swarm", { action: "add", name: "dev1-test", brief: "Write unit tests" })
    ).details;
    assert.equal(helperRes.ok, true);

    const illegalKill = (await dev1.callTool("swarm", { action: "kill", name: "dev-2" })).details;
    assert.equal(illegalKill.ok, false);
    assert.match(illegalKill.error, /Permission denied/);

    const okKill = (await dev1.callTool("swarm", { action: "kill", name: "dev1-test" })).details;
    assert.equal(okKill.ok, true);

    // 7. Quota error tracking via message_end hook surfaces in panel.mjs systemAttention!
    await dev2.emit("message_end", {
      message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429 RESOURCE_EXHAUSTED quota" },
    });

    // 8. Check panel.mjs /api/swarm payload reflects live activity, steps, unread, channels, plan, systemAttention!
    const apiSnap = buildSwarmApiPayload(swarmId);
    assert.equal(apiSnap.title, "Auth Overhaul");
    assert.equal(apiSnap.plan.goal, "Migrate auth to PKCE");
    assert.ok(apiSnap.channels.some((c) => c.name === "api"));
    const dev1Snap = apiSnap.members.find((m) => m.name === "dev-1");
    assert.equal(dev1Snap.steps, 1);
    assert.equal(dev1Snap.status, "waiting");
    assert.ok(apiSnap.systemAttention.some((a) => a.member === "dev-2" && a.kind === "quota"));

    // 9. read_board advances cursor
    const read1 = (await dev1.callTool("read_board", { since: 0 })).details;
    assert.equal(read1.ok, true);
    assert.ok(read1.posts.length >= 4);
    const afterReadSnap = buildSwarmApiPayload(swarmId);
    assert.equal(afterReadSnap.members.find((m) => m.name === "dev-1").unread, 0);

    // 10. before_agent_start injects coordinator protocol section cleanly
    const sections = {};
    await coord.emit("before_agent_start", { systemPromptOptions: { sections } });
    assert.match(sections["t3-swarm"], /Swarm Coordinator/);

    // 11. Complete swarm cancels remaining tasks and cleans up
    const done = (await coord.callTool("swarm", { action: "complete", summary: "PKCE shipped" })).details;
    assert.equal(done.ok, true);
    assert.equal(done.cleanup.removed, true);
    assert.equal(fs.existsSync(path.join(root, swarmId)), false);
  } finally {
    if (prevRoot === undefined) delete process.env.T3_SWARM_ROOT;
    else process.env.T3_SWARM_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
