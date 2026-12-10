// Pi Extension for T3 Swarm (opencode-swarm 1:1 architecture on Pi + T3 Code orchestration).
// Registers native tools (`swarm`, `post_message`, `read_board`, `swarm_wait`),
// `/swarm` slash command, live activity/state lifecycle hooks, and auto-opens the `swarm_board` Preview panel.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MAX_SHARDS_PER_ADD,
  DEFAULT_MAX_WORKERS,
  MAX_AUTO_VERIFIER_SPAWNS,
  POST_RATE_LIMIT_PER_MINUTE,
  evaluateToolCallPolicy,
  findGlobConflicts,
  resolveT3Isolation,
  resolveT3Role,
  validateAddRequest,
  validateKillRequest,
  validatePostPermission,
} from "./policy.js";
import {
  DEFAULT_MONITOR_INTERVAL_MS,
  DEFAULT_STALL_TIMEOUT_MS,
  evaluateSwarmProgress,
  startStallMonitor,
} from "./monitor.js";
import { COORDINATOR_PROTOCOL, buildMemberOpeningPrompt } from "./prompts.js";
import { MAIN, channelMentions } from "../scripts/channels.mjs";
import {
  addMember,
  advanceReadCursor,
  appendPost,
  cleanupSwarm,
  computeStallReport,
  computeUnassignedUnits,
  createPlan,
  createSwarm,
  findMemberByThreadId,
  getSwarm,
  manageChannel,
  readBoardEntries,
  readPosts,
  recordActivity,
  setSwarmStatus,
  setSwarmTitle,
  stopPanelProcess,
  swarmDirOf,
  updateMember,
} from "./store.js";
import { createT3Bridge } from "./t3-bridge.js";
import { checkPendingWakePosts, createWakeController } from "./wake.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PANEL_SCRIPT = path.resolve(__dirname, "..", "scripts", "panel.mjs");
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;

function toolJson(payload, { isError = false } = {}) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
    ...(isError ? { isError: true } : {}),
  };
}

function summarizeToolActivity(toolName, input) {
  const name = String(toolName || "");
  if (!name) return "";
  if (name === "swarm_wait") return "Waiting for posts";
  if (name === "read_board") return "Reading the board";
  if (name === "post_message") return "Posting to the board";
  const args = input && typeof input === "object" ? input : {};
  if (typeof args.toolSummary === "string" && args.toolSummary.trim()) return args.toolSummary.trim().slice(0, 80);
  const p = args.path || args.Path || args.file || args.file_path;
  if (typeof p === "string" && p.trim()) {
    return `${name} ${path.basename(p.trim())}`.slice(0, 80);
  }
  if (name === "swarm" && args.action) {
    return `swarm ${args.action}${args.name ? ` ${args.name}` : ""}`.slice(0, 80);
  }
  return name.slice(0, 80);
}

async function ensureLivePanel(swarmId, t3Bridge, { openPreview = true, forcePreview = false } = {}) {
  const dir = swarmDirOf(swarmId);
  const portPath = path.join(dir, "panel.port");
  let port = 0;
  let reused = false;

  // Reuse already-running panel if healthy and owned by this swarm.
  if (fs.existsSync(portPath)) {
    const existing = Number(fs.readFileSync(portPath, "utf8").trim());
    if (Number.isInteger(existing) && existing > 0) {
      try {
        const res = await fetch(`http://127.0.0.1:${existing}/health`, { signal: AbortSignal.timeout(800) });
        if (res.ok && res.headers.get("x-swarm-id") === swarmId) {
          port = existing;
          reused = true;
        }
      } catch {
        // Stale port file; spawn fresh panel below.
      }
    }
  }

  if (!port) {
    const started = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [PANEL_SCRIPT, "serve", swarmId, "--port", "0", "--reuse", "--json"], {
        env: process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGTERM");
        } catch {}
        reject(new Error(`panel startup timed out: ${err}`));
      }, 6000);
      child.stdout.on("data", (chunk) => {
        if (settled) return;
        out += chunk.toString("utf8");
        const nl = out.indexOf("\n");
        if (nl !== -1) {
          settled = true;
          clearTimeout(timer);
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          try {
            resolve(JSON.parse(out.slice(0, nl)));
          } catch (e) {
            reject(e);
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        err += chunk.toString("utf8");
      });
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      });
      child.on("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!out.includes("\n")) reject(new Error(`panel exited (${code}): ${err}`));
      });
    });
    port = Number(started.port) || 0;
    reused = Boolean(started.reused);
  }

  const url = port ? `http://127.0.0.1:${port}/` : "";
  let previewOpened = false;
  let previewError = "";
  if (openPreview && port && t3Bridge.isAvailable() && (!reused || forcePreview)) {
    try {
      await t3Bridge.openPreviewPort(port);
      previewOpened = true;
    } catch (err) {
      previewError = err instanceof Error ? err.message : String(err);
    }
  }
  return { port, url, reused, previewOpened, ...(previewError ? { previewError } : {}) };
}

export function createT3SwarmExtension({
  t3Bridge = createT3Bridge(),
  autoPanel = true,
  autoSpawnVerifier = true,
  monitorIntervalMs = Number(process.env.T3_SWARM_MONITOR_INTERVAL_MS) || DEFAULT_MONITOR_INTERVAL_MS,
  stallTimeoutMs = Number(process.env.T3_SWARM_STALL_TIMEOUT_MS) || DEFAULT_STALL_TIMEOUT_MS,
} = {}) {
  return function t3SwarmExtension(pi) {
    let coordinatorModeRequested = false;
    let activeSwarmId = "";
    let panelOpenedForSwarm = new Set();
    const panelOpeningBySwarm = new Map();
    let disablePanel = !autoPanel;
    let enableAutoVerifier = autoSpawnVerifier;
    const postTimestamps = new Map();
    let monitorHandle = null;

    function buildCoverageNudge(state) {
      const unassigned = computeUnassignedUnits(state);
      if (unassigned.length === 0) return null;
      const liveWorkers = Object.values(state.roster).filter(
        (m) => m.state !== "killed" && m.role === "worker",
      ).length;
      if (liveWorkers >= DEFAULT_MAX_WORKERS) {
        return `@coordinator [coverage] ${unassigned.length} unit(s) unassigned and worker cap ${DEFAULT_MAX_WORKERS} is reached. Finish current tracks so units free, or group remaining units.`;
      }
      return `@coordinator [coverage] ${unassigned.length} unit(s) unassigned, ${liveWorkers} worker(s) live (cap ${DEFAULT_MAX_WORKERS}). Spawn one worker per unit, group units via add{task_ids:[...]}, or shard with add{tasks}.`;
    }

    async function maybeAutoSpawnVerifier(swarmId, state, triggerPost, author) {
      if (!enableAutoVerifier || state.status !== "running") return null;
      if (author.role !== "worker") return null;
      if (!/\[done\]/i.test(String(triggerPost.text || ""))) return null;

      const verifiers = Object.values(state.roster).filter((m) => m.role === "verifier");
      const liveVerifier = verifiers.find((v) => v.state !== "killed");
      if (liveVerifier && liveVerifier.state === "working") {
        return { status: "in_progress", verifier: liveVerifier.name };
      }

      const doneWorkers = Object.values(state.roster)
        .filter((m) => m.role === "worker" && m.state !== "killed")
        .map((m) => m.name);
      const brief = [
        `[verify] Verify completed work reported by @${author.name} in #${triggerPost.seq}.`,
        `Active/completed worker tracks: ${doneWorkers.join(", ") || author.name}.`,
        // No @handles below: every @name in a brief wakes that member.
        `Read the board via \`read_board\`, inspect diffs/branches and run concrete checks. Start each report with the verdict word: FAIL (with file:line, mentioning the owning worker) or PASS (mentioning the coordinator) once all ready tracks pass; incremental notes must not start with PASS/FAIL.`,
      ].join("\n");

      // Reuse an existing waiting verifier by waking it via t3_thread_send (matching opencode-swarm).
      if (liveVerifier) {
        const { entry: briefPost, state: freshState } = appendPost(swarmId, {
          from: "coordinator",
          channel: "main",
          text: `@${liveVerifier.name} ${brief}`,
          kind: "brief",
        });
        const freshVerifier = freshState.roster[liveVerifier.name];
        const wake = await wakeController.wakeMember(swarmId, freshVerifier, briefPost);
        return {
          status: wake.status === "woken" ? "woken" : wake.status,
          name: liveVerifier.name,
          threadId: liveVerifier.threadId,
          brief_seq: briefPost.seq,
          wake,
        };
      }

      if (verifiers.length >= MAX_AUTO_VERIFIER_SPAWNS) {
        return { status: "cap_reached", max: MAX_AUTO_VERIFIER_SPAWNS };
      }
      if (!t3Bridge.isAvailable()) {
        return { status: "unavailable", reason: "T3 bridge unavailable" };
      }

      let idx = verifiers.length + 1;
      let verifierName = idx === 1 ? "verifier" : `verifier-${idx}`;
      while (state.roster[verifierName]) {
        idx += 1;
        verifierName = `verifier-${idx}`;
      }

      try {
        const openingPrompt = buildMemberOpeningPrompt({
          swarmId,
          name: verifierName,
          role: "verifier",
          owner: "coordinator",
          brief,
          workspaceMode: "inherit",
          ownedGlobs: [],
          channels: ["main"],
          allowHelpers: false,
        });
        const delegated = await t3Bridge.delegateTask({
          task: openingPrompt,
          title: `[swarm:${state.title}] @${verifierName} (verifier)`,
          role: "review",
          isolation: "shared",
          mode: "async",
        });
        addMember(swarmId, {
          name: verifierName,
          role: "verifier",
          owner: "coordinator",
          isolation: "shared",
          workspaceMode: "inherit",
          model: "inherit",
          threadId: delegated.childThreadId,
          taskId: delegated.taskId,
          link: delegated.link,
          group: "verifier",
          briefSummary: `Verify #${triggerPost.seq} (@${author.name})`,
          allowHelpers: false,
          channels: [],
        });
        const { entry: briefPost } = appendPost(swarmId, {
          from: "coordinator",
          channel: "main",
          text: `@${verifierName} ${brief}`,
          kind: "brief",
        });
        return {
          status: "spawned",
          name: verifierName,
          threadId: delegated.childThreadId,
          taskId: delegated.taskId,
          brief_seq: briefPost.seq,
        };
      } catch (err) {
        return {
          status: "deferred",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Board tools are deferred so sessions without a swarm skip their declarations;
    // members get them activated. Older Pi ignores `exposure` and keeps them always on.
    const BOARD_TOOLS = ["post_message", "read_board", "swarm_wait"];
    const MEMBER_OPENING_RE = /^You are @\S+ \(role: \w+, owner: @\S+\) in Swarm `[^`]+`\./m;
    function syncBoardTools(active) {
      if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
      const current = pi.getActiveTools();
      const next = active
        ? [...current, ...BOARD_TOOLS.filter((name) => !current.includes(name))]
        : current.filter((name) => !BOARD_TOOLS.includes(name));
      if (next.length !== current.length) pi.setActiveTools(next);
    }
    function inSwarm(state, member) {
      return Boolean(state && state.status === "running" && member) || coordinatorModeRequested;
    }

    function currentThreadId(ctx) {
      return t3Bridge.getCurrentThreadId() || ctx?.sessionManager?.getSessionId?.() || "local-coordinator";
    }

    function resolveContext(ctx) {
      const tid = currentThreadId(ctx);
      const hit = findMemberByThreadId(tid);
      if (hit) {
        activeSwarmId = hit.swarmId;
        return { threadId: tid, swarmId: hit.swarmId, state: hit.state, member: hit.member };
      }
      if (activeSwarmId) {
        try {
          const state = getSwarm(activeSwarmId);
          return { threadId: tid, swarmId: activeSwarmId, state, member: state.roster.coordinator };
        } catch {
          activeSwarmId = "";
        }
      }
      return { threadId: tid, swarmId: "", state: null, member: null };
    }

    function ensureMonitorRunning() {
      if (monitorHandle) return;
      monitorHandle = startStallMonitor({
        getSwarmId: () => activeSwarmId,
        wakeController,
        intervalMs: monitorIntervalMs,
        stallTimeoutMs,
        maxWorkers: DEFAULT_MAX_WORKERS,
      });
    }

    function stopMonitor() {
      if (!monitorHandle) return;
      monitorHandle.stop();
      monitorHandle = null;
    }

    function ensureCoordinatorSwarm(ctx, { title, goal } = {}) {
      const resolved = resolveContext(ctx);
      syncBoardTools(true);
      if (resolved.state && resolved.member) {
        if (resolved.member.role === "coordinator") ensureMonitorRunning();
        return resolved;
      }
      const tid = resolved.threadId;
      const state = createSwarm({
        title: title || "Swarm",
        goal: goal || title || "",
        coordinatorThreadId: tid,
      });
      activeSwarmId = state.swarmId;
      ensureMonitorRunning();
      return { threadId: tid, swarmId: state.swarmId, state, member: state.roster.coordinator };
    }

    async function maybeOpenPanel(swarmId, { forcePreview = false } = {}) {
      if (disablePanel) return null;
      if (!forcePreview && panelOpenedForSwarm.has(swarmId)) return null;

      // Deduplicate concurrent tool calls in the same turn so only one panel server starts.
      const inflight = panelOpeningBySwarm.get(swarmId);
      if (inflight) {
        const res = await inflight;
        if (!forcePreview || res?.previewOpened) return res;
      }

      const run = (async () => {
        try {
          const res = await ensureLivePanel(swarmId, t3Bridge, { openPreview: true, forcePreview });
          if (res.port) panelOpenedForSwarm.add(swarmId);
          return res;
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        } finally {
          if (panelOpeningBySwarm.get(swarmId) === run) {
            panelOpeningBySwarm.delete(swarmId);
          }
        }
      })();
      panelOpeningBySwarm.set(swarmId, run);
      return run;
    }

    function syncStatusBar(ctx) {
      if (!ctx?.ui?.setStatus) return;
      const { state, member } = resolveContext(ctx);
      if (!state || state.status !== "running") {
        ctx.ui.setStatus("t3-swarm", undefined);
        return;
      }
      const workers = Object.values(state.roster).filter((m) => m.role !== "coordinator" && m.state !== "killed");
      const working = workers.filter((m) => m.state === "working").length;
      ctx.ui.setStatus(
        "t3-swarm",
        `🐝 swarm: ${state.title} (@${member?.name || "coordinator"} · ${working}/${workers.length} working)`,
      );
    }

    const wakeController = createWakeController({
      t3Bridge,
      onCoordinatorWake:
        typeof pi.sendUserMessage === "function"
          ? async (promptText) => {
              pi.sendUserMessage(promptText);
            }
          : undefined,
    });

    // --- Tool 1: swarm ---
    pi.registerTool({
      name: "swarm",
      label: "Swarm",
      description:
        "Manage an AGY-style multi-agent swarm on T3 Code orchestration: status, models, title, plan, add (spawn persistent workers/sharded groups), kill, channel, claim, panel, complete.",
      promptSnippet:
        "Manage multi-agent swarm lifecycle on T3 Code (title, plan, add, status, models, kill, channel, claim, panel, complete).",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["status", "models", "title", "plan", "add", "model", "kill", "channel", "claim", "panel", "complete"],
          },
          title: { type: "string", description: "Swarm title for action:'title'." },
          goal: { type: "string", description: "Swarm goal for action:'title' or 'plan'." },
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "Unit labels for action:'plan', or per-worker slice targets for sharded action:'add'.",
          },
          task_ids: {
            type: "array",
            items: { type: "integer" },
            description: "Plan unit ids assigned to this action:'add'.",
          },
          name: { type: "string", description: "Lowercase worker name for add or kill." },
          role: { type: "string", enum: ["worker", "verifier", "monitor", "narrator"] },
          brief: { type: "string", description: "Self-contained worker assignment brief for action:'add'." },
          workspace: { type: "string", enum: ["inherit", "share", "branch"], description: "'share'/'branch' = T3 worktree; 'inherit' = shared checkout." },
          n: { type: "integer", minimum: 1, maximum: 8, description: "Spawn N homogeneous copies (<name>-1..<name>-N)." },
          provider: { type: "string", description: "Optional T3 providerInstanceId from action:'models'." },
          model: { type: "string", description: "Optional model ID from action:'models'. Leave unset to inherit." },
          options: { type: "object", description: "Optional provider options from action:'models'." },
          allow_helpers: { type: "boolean", description: "Allow this worker to spawn depth-1 helpers." },
          channels: { type: "array", items: { type: "string" }, description: "Initial subscribed channels." },
          owned_globs: { type: "array", items: { type: "string" }, description: "File globs owned on shared checkout." },
          globs: { type: "array", items: { type: "string" }, description: "File globs for action:'claim'." },
          op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"], description: "Channel op for action:'channel'." },
          channel: { type: "string", description: "Channel name for action:'channel'." },
          topic: { type: "string", description: "Channel topic for create." },
          members: { type: "array", items: { type: "string" }, description: "Member names for channel subscribe/unsubscribe/create." },
          panel: { type: "boolean", description: "Set false to skip auto-opening the Preview panel." },
          auto_verifier: { type: "boolean", description: "Set false to disable auto-spawning a fresh @verifier on worker [done]." },
          summary: { type: "string", description: "Completion summary for action:'complete'." },
          cleanup: { type: "boolean", description: "Remove temporary board dir on complete (default true)." },
          fork: { type: "string", description: "Unsupported on T3 Code; returns guidance." },
        },
      },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        const input = params || {};
        const action = String(input.action || "");
        if (input.panel === false) disablePanel = true;
        if (typeof input.auto_verifier === "boolean") enableAutoVerifier = input.auto_verifier;

        try {
          if (action === "models") {
            const caps = await t3Bridge.getCapabilities({ refresh: true });
            return toolJson({ ok: true, capabilities: caps });
          }

          if (action === "model") {
            return toolJson(
              {
                ok: false,
                error:
                  "T3 Code does not support in-place model hot-swap while keeping a thread session. Kill the worker with swarm{action:'kill'} and spawn a replacement with swarm{action:'add', model:'...'} pointing it at read_board.",
              },
              { isError: true },
            );
          }

          if (action === "title") {
            const title = String(input.title || "").trim();
            if (!title) return toolJson({ ok: false, error: "title is required." }, { isError: true });
            const { swarmId, member } = ensureCoordinatorSwarm(ctx, { title, goal: input.goal });
            if (member.role !== "coordinator") {
              return toolJson({ ok: false, error: "Only @coordinator may set the swarm title." }, { isError: true });
            }
            const state = setSwarmTitle(swarmId, title);
            const panelInfo = await maybeOpenPanel(swarmId);
            syncStatusBar(ctx);
            return toolJson({ ok: true, swarm_id: swarmId, title: state.title, panel: panelInfo });
          }

          if (action === "plan") {
            const units = Array.isArray(input.tasks)
              ? input.tasks.map((t) => String(t).trim()).filter(Boolean)
              : [];
            if (units.length === 0) {
              return toolJson({ ok: false, error: "tasks must be a non-empty array of unit labels." }, { isError: true });
            }
            const { swarmId, member } = ensureCoordinatorSwarm(ctx, { goal: input.goal });
            if (member.role !== "coordinator") {
              return toolJson({ ok: false, error: "Only @coordinator may record the swarm plan." }, { isError: true });
            }
            const plan = createPlan(swarmId, units, { goal: input.goal });
            const state = getSwarm(swarmId);
            const lines = [`#plan ${state.title}`, ...plan.units.map((u) => `${u.seq}. ${u.label}`)];
            const { entry } = appendPost(swarmId, { from: "coordinator", text: lines.join("\n"), kind: "brief" });
            const panelInfo = await maybeOpenPanel(swarmId);
            syncStatusBar(ctx);
            return toolJson({
              ok: true,
              swarm_id: swarmId,
              post_seq: entry.seq,
              units: plan.units,
              panel: panelInfo,
            });
          }

          if (action === "status") {
            const { swarmId, state } = resolveContext(ctx);
            if (!state) return toolJson({ ok: true, swarm: null, message: "No active swarm in this thread." });
            const stall = computeStallReport(state);
            const entries = readBoardEntries(swarmId);
            const progress = evaluateSwarmProgress(state, entries);
            const members = Object.values(state.roster).map((m) => ({
              name: m.name,
              role: m.role,
              owner: m.owner,
              state: m.state,
              trackStatus: m.trackStatus || (m.role === "worker" ? "open" : "done"),
              isolation: m.isolation,
              model: m.model || "inherit",
              threadId: m.threadId,
              taskId: m.taskId,
              link: m.link || "",
              steps: m.steps,
              activity: m.activity,
              lastReadSeq: m.lastReadSeq,
              branch: m.branch || "",
            }));
            return toolJson({
              ok: true,
              swarm_id: swarmId,
              title: state.title,
              goal: state.goal,
              status: state.status,
              head: state.nextSeq - 1,
              open_workers: progress.openWorkers.map((w) => w.name),
              has_fresh_verifier_pass: progress.hasPass,
              ready_to_complete: progress.allTracksDoneAndPassed,
              unassigned_units: progress.unassignedUnits,
              stalled: stall.stalled,
              members,
            });
          }

          if (action === "panel") {
            const { swarmId, state } = resolveContext(ctx);
            if (!state) return toolJson({ ok: false, error: "No active swarm to display." }, { isError: true });
            disablePanel = false;
            panelOpenedForSwarm.delete(swarmId);
            const panelInfo = await maybeOpenPanel(swarmId, { forcePreview: true });
            return toolJson({ ok: true, swarm_id: swarmId, panel: panelInfo });
          }

          if (action === "channel") {
            const { swarmId, state, member } = resolveContext(ctx);
            if (!state || !member) return toolJson({ ok: false, error: "No active swarm." }, { isError: true });
            const op = String(input.op || "list");
            const res = manageChannel(swarmId, {
              op,
              channel: input.channel,
              topic: input.topic,
              members: Array.isArray(input.members) ? input.members : [],
              actor: member.name,
            });
            return toolJson({ ok: true, ...res });
          }

          if (action === "claim") {
            const { swarmId, state, member } = resolveContext(ctx);
            if (!state || !member) return toolJson({ ok: false, error: "No active swarm." }, { isError: true });
            const globs = Array.isArray(input.globs) ? input.globs.map((g) => String(g).trim()).filter(Boolean) : [];
            if (globs.length === 0) return toolJson({ ok: false, error: "globs is required." }, { isError: true });
            const conflicts = findGlobConflicts(state, member.name, globs);
            if (conflicts.length > 0) {
              return toolJson({ ok: false, error: "Glob ownership conflict", conflicts }, { isError: true });
            }
            const merged = [...new Set([...(member.ownedGlobs || []), ...globs])];
            updateMember(swarmId, member.name, { ownedGlobs: merged });
            return toolJson({ ok: true, member: member.name, owned_globs: merged });
          }

          if (action === "add") {
            if (input.fork) {
              return toolJson(
                {
                  ok: false,
                  error:
                    "T3 Code does not support thread conversation `fork`. Spawn a fresh worker without `fork` and reference prior posts via `#seq` or `read_board`.",
                },
                { isError: true },
              );
            }
            const baseName = String(input.name || "").trim().toLowerCase();
            const brief = String(input.brief || "").trim();
            if (!baseName) return toolJson({ ok: false, error: "name is required for add." }, { isError: true });
            if (!brief) return toolJson({ ok: false, error: "brief is required for add." }, { isError: true });

            const role = String(input.role || "worker");
            const workspace = String(input.workspace || "inherit");
            const tasks = Array.isArray(input.tasks) && input.tasks.length > 0 ? input.tasks.map(String) : null;
            const count = tasks ? tasks.length : Number.isInteger(input.n) && input.n > 1 ? input.n : 1;

            const { swarmId, state, member: caller } = ensureCoordinatorSwarm(ctx);
            const check = validateAddRequest({
              state,
              caller,
              role,
              workspace,
              count,
              maxWorkers: DEFAULT_MAX_WORKERS,
              maxShards: DEFAULT_MAX_SHARDS_PER_ADD,
            });
            if (!check.ok) return toolJson(check, { isError: true });

            const isolation = resolveT3Isolation(role, workspace);
            const t3Role = resolveT3Role(role);
            const ownedGlobs = Array.isArray(input.owned_globs) ? input.owned_globs.map(String) : [];
            if (isolation === "shared" && ownedGlobs.length > 0) {
              const conflicts = findGlobConflicts(state, baseName, ownedGlobs);
              if (conflicts.length > 0) {
                return toolJson({ ok: false, error: "Glob ownership conflict on shared checkout", conflicts }, { isError: true });
              }
            }

            const panelInfo = caller.role === "coordinator" ? await maybeOpenPanel(swarmId) : null;

            // Build target provider/model object only when explicitly requested.
            const target = {};
            if (input.provider) target.providerInstanceId = String(input.provider);
            if (input.model) target.model = String(input.model);
            if (input.options && typeof input.options === "object") target.options = input.options;

            const names =
              tasks || count > 1 ? Array.from({ length: count }, (_, i) => `${baseName}-${i + 1}`) : [baseName];
            const channels = Array.isArray(input.channels) ? input.channels.map((c) => String(c).replace(/^#/, "")) : [];
            const taskIds = Array.isArray(input.task_ids) ? input.task_ids : [];

            const spawned = [];
            for (let i = 0; i < names.length; i++) {
              const workerName = names[i];
              const sliceText = tasks ? `${brief}\n\nAssigned slice: ${tasks[i]}` : brief;
              const openingPrompt = buildMemberOpeningPrompt({
                swarmId,
                name: workerName,
                role,
                owner: caller.name,
                brief: sliceText,
                workspaceMode: isolation === "worktree" ? workspace : "inherit",
                ownedGlobs,
                channels: channels.length > 0 ? channels : ["main"],
                allowHelpers: Boolean(input.allow_helpers) && caller.role === "coordinator",
              });

              const delegated = await t3Bridge.delegateTask({
                task: openingPrompt,
                title: `[swarm:${state.title}] @${workerName} (${role})`,
                role: t3Role,
                isolation,
                target: Object.keys(target).length > 0 ? target : undefined,
                mode: "async",
              });

              const member = addMember(swarmId, {
                name: workerName,
                role,
                owner: caller.name,
                isolation,
                workspaceMode: isolation === "worktree" ? workspace : "inherit",
                model: [input.provider, input.model].filter(Boolean).join("/") || "inherit",
                threadId: delegated.childThreadId,
                taskId: delegated.taskId,
                link: delegated.link,
                group: baseName,
                briefSummary: sliceText.split("\n")[0],
                allowHelpers: Boolean(input.allow_helpers) && caller.role === "coordinator",
                channels,
                ownedGlobs,
                taskIds: i === 0 ? taskIds : [],
              });

              const { entry: briefPost } = appendPost(swarmId, {
                from: caller.name,
                channel: channels[0] || "main",
                text: `@${workerName} ${sliceText}`,
                kind: "brief",
              });

              spawned.push({
                name: member.name,
                role: member.role,
                isolation: member.isolation,
                threadId: member.threadId,
                taskId: member.taskId,
                link: member.link,
                brief_seq: briefPost.seq,
              });
            }

            syncStatusBar(ctx);
            const updatedState = getSwarm(swarmId);
            const coverageNudge = buildCoverageNudge(updatedState);
            return toolJson({
              ok: true,
              swarm_id: swarmId,
              spawned,
              unassigned_units: computeUnassignedUnits(updatedState),
              ...(coverageNudge ? { coverage_nudge: coverageNudge } : {}),
              ...(panelInfo ? { panel: panelInfo } : {}),
            });
          }

          if (action === "kill") {
            const { swarmId, state, member: caller } = resolveContext(ctx);
            if (!state || !caller) return toolJson({ ok: false, error: "No active swarm." }, { isError: true });
            const check = validateKillRequest({ state, caller, targetName: input.name });
            if (!check.ok) return toolJson(check, { isError: true });
            const target = check.target;

            let cancelError = "";
            if (target.taskId && t3Bridge.isAvailable()) {
              try {
                await t3Bridge.cancelTask(target.taskId, `Killed @${target.name} by @${caller.name}`);
              } catch (err) {
                cancelError = err instanceof Error ? err.message : String(err);
              }
            }
            updateMember(swarmId, target.name, { state: "killed", activity: "" });
            appendPost(swarmId, { from: caller.name, text: `Killed @${target.name}.`, kind: "status" });
            syncStatusBar(ctx);
            return toolJson({
              ok: true,
              killed: target.name,
              ...(cancelError ? { cancel_warning: cancelError } : {}),
            });
          }

          if (action === "complete") {
            const { swarmId, state, member: caller } = resolveContext(ctx);
            if (!state || !caller) return toolJson({ ok: false, error: "No active swarm." }, { isError: true });
            if (caller.role !== "coordinator") {
              return toolJson({ ok: false, error: "Only @coordinator may complete the swarm." }, { isError: true });
            }
            if (input.summary) {
              appendPost(swarmId, { from: "coordinator", text: `[done] ${String(input.summary).trim()}`, kind: "status" });
            }
            // Cancel any remaining live worker tasks cleanly.
            const cancelled = [];
            for (const m of Object.values(state.roster)) {
              if (m.role === "coordinator" || m.state === "killed") continue;
              if (m.taskId && t3Bridge.isAvailable()) {
                try {
                  await t3Bridge.cancelTask(m.taskId, "Swarm completed");
                  cancelled.push(m.name);
                } catch {}
              }
              updateMember(swarmId, m.name, { state: "killed" });
            }
            setSwarmStatus(swarmId, "completed");
            const shouldCleanup = input.cleanup !== false;
            const cleaned = shouldCleanup
              ? cleanupSwarm(swarmId)
              : { removed: false, panelStopped: stopPanelProcess(swarmDirOf(swarmId)) };
            stopMonitor();
            panelOpenedForSwarm.delete(swarmId);
            panelOpeningBySwarm.delete(swarmId);
            activeSwarmId = "";
            coordinatorModeRequested = false;
            syncStatusBar(ctx);
            return toolJson({ ok: true, swarm_id: swarmId, status: "completed", cancelled, cleanup: cleaned });
          }

          return toolJson({ ok: false, error: `Unknown swarm action "${action}".` }, { isError: true });
        } catch (err) {
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) }, { isError: true });
        }
      },
    });

    // --- Tool 2: post_message ---
    pi.registerTool({
      name: "post_message",
      label: "Post Board Message",
      exposure: "deferred",
      description:
        "Post a message to the shared swarm board and automatically wake any waiting @mentioned, @all, or @#channel members via T3 Code.",
      promptSnippet:
        "Post to the shared swarm board; automatically wakes waiting @mentioned/@all/@#channel members.",
      parameters: {
        type: "object",
        required: ["body"],
        properties: {
          body: { type: "string", description: "Message text (use @name, @all, @#channel, and #seq citations)." },
          channel: { type: "string", description: "Target channel name (default: 'main')." },
          kind: { type: "string", enum: ["message", "handoff", "blocker", "decision", "status"] },
        },
      },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        const { swarmId, state, member: caller } = resolveContext(ctx);
        if (!state || !caller) {
          return toolJson({ ok: false, error: "No active swarm in this thread." }, { isError: true });
        }
        const perm = validatePostPermission({ caller });
        if (!perm.ok) return toolJson(perm, { isError: true });

        // Simple 60/min rate guard matching opencode-swarm.
        const now = Date.now();
        const recent = (postTimestamps.get(caller.name) || []).filter((ts) => now - ts < 60_000);
        if (recent.length >= POST_RATE_LIMIT_PER_MINUTE) {
          return toolJson({ ok: false, error: "Post rate limit exceeded (60/min)." }, { isError: true });
        }
        recent.push(now);
        postTimestamps.set(caller.name, recent);

        let entry, freshState;
        try {
          ({ entry, state: freshState } = appendPost(swarmId, {
            from: caller.name,
            channel: params?.channel || "main",
            text: params?.body,
            kind: params?.kind || "message",
          }));
        } catch (err) {
          // Failed post must not consume rate-limit budget.
          if (recent[recent.length - 1] === now) recent.pop();
          return toolJson({ ok: false, error: err instanceof Error ? err.message : String(err) }, { isError: true });
        }

        // Post is committed: later failures become warnings, never ok:false (would invite duplicate retries).
        const warnings = [];
        const errMsg = (err) => (err instanceof Error ? err.message : String(err));
        let wakeResults = [];
        try {
          wakeResults = await wakeController.notifyAfterPost(swarmId, freshState, entry);
        } catch (err) {
          warnings.push(`wake failed: ${errMsg(err)}`);
        }
        for (const w of wakeResults) {
          if (w.status === "wake_failed") warnings.push(`wake @${w.name} failed: ${w.error}`);
        }
        let autoVerifier = null;
        try {
          autoVerifier = await maybeAutoSpawnVerifier(swarmId, freshState, entry, caller);
        } catch (err) {
          warnings.push(`auto-verifier spawn failed: ${errMsg(err)}`);
        }

        // If all worker tracks are done and verified PASS, wake a waiting @coordinator immediately.
        let progress = { hasPass: false, allTracksDoneAndPassed: false };
        try {
          const latestState = getSwarm(swarmId);
          progress = evaluateSwarmProgress(latestState, readBoardEntries(swarmId));
          const coordAlreadyWoken = wakeResults.some((w) => w.name === "coordinator" && w.status === "woken");
          if (
            progress.allTracksDoneAndPassed &&
            !coordAlreadyWoken &&
            latestState.roster.coordinator?.state === "waiting"
          ) {
            const coordWake = await wakeController.wakeMember(swarmId, latestState.roster.coordinator, entry, {
              extraNote: `All worker tracks are done and verified PASS. Call swarm{action:"complete"} when ready.`,
            });
            wakeResults.push(coordWake);
            if (coordWake.status === "wake_failed") warnings.push(`wake @coordinator failed: ${coordWake.error}`);
          }
        } catch (err) {
          warnings.push(`coordinator completion wake failed: ${errMsg(err)}`);
        }

        const channels = freshState?.channels || {};
        for (const ch of new Set(channelMentions(String(entry.text ?? params?.body ?? "")))) {
          if (ch === MAIN) continue;
          if (!channels[ch]) warnings.push(`@#${ch} addressed nobody (unknown channel)`);
          else if (channels[ch].archived) warnings.push(`@#${ch} addressed nobody (archived channel)`);
        }

        try {
          syncStatusBar(ctx);
        } catch (err) {
          warnings.push(`status bar sync failed: ${errMsg(err)}`);
        }
        return toolJson({
          ok: true,
          seq: entry.seq,
          channel: entry.channel,
          mentions: entry.mentions,
          channel_mentions: entry.channel_mentions,
          all: entry.all,
          wakes: wakeResults,
          has_fresh_verifier_pass: progress.hasPass,
          ...(progress.allTracksDoneAndPassed ? { ready_to_complete: true } : {}),
          ...(autoVerifier ? { auto_verifier: autoVerifier } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      },
    });

    // --- Tool 3: read_board ---
    pi.registerTool({
      name: "read_board",
      label: "Read Swarm Board",
      exposure: "deferred",
      description:
        "Read posts from the shared swarm board (channel-scoped) and advance your read cursor so unread counts stay accurate.",
      promptSnippet: "Read recent or unread posts from the shared swarm board and advance your read cursor.",
      parameters: {
        type: "object",
        properties: {
          since: { type: "integer", minimum: 0, description: "Return posts with seq > since (default: your last_read_seq, or 0)." },
          channel: { type: "string", description: "Filter to one channel." },
          tail: { type: "integer", minimum: 1, maximum: 200, description: "Max newest posts to return (default 50)." },
          mentions_only: { type: "boolean", description: "Only posts mentioning you, @all, or your subscribed channels." },
        },
      },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        const { swarmId, state, member } = resolveContext(ctx);
        if (!state || !member) {
          return toolJson({ ok: false, error: "No active swarm in this thread." }, { isError: true });
        }
        if (params?.tail !== undefined && params?.tail !== null && !(Number.isInteger(params.tail) && params.tail >= 1)) {
          return toolJson({ ok: false, error: "tail must be a positive integer" }, { isError: true });
        }
        const since = typeof params?.since === "number" ? params.since : 0;
        const { entries, head, totalMatching } = readPosts(swarmId, {
          viewerName: member.name,
          since,
          channel: params?.channel || "",
          tail: Math.min(params?.tail ?? 50, 200),
          mentionsOnly: Boolean(params?.mentions_only),
          advanceCursor: true,
        });
        return toolJson({
          ok: true,
          swarm_id: swarmId,
          viewer: member.name,
          head,
          total_matching: totalMatching,
          posts: entries.map((e) => ({
            seq: e.seq,
            channel: e.channel,
            agent: e.agent,
            time: e.time,
            mentions: e.mentions,
            all: e.all,
            text: e.text,
          })),
        });
      },
    });

    // --- Tool 4: swarm_wait ---
    pi.registerTool({
      name: "swarm_wait",
      label: "Swarm Wait",
      exposure: "deferred",
      description:
        "Park as `waiting` at 0 tokens until a matching board post arrives. Returns immediately if unread matching posts already exist after `since`; otherwise marks you `waiting` so you can end your turn cleanly and be woken automatically by T3 Code.",
      promptSnippet:
        "Park as waiting at 0 tokens after posting [done]/[blocked] (returns immediately if unread matching posts already arrived).",
      parameters: {
        type: "object",
        properties: {
          since: { type: "integer", minimum: 0, description: "Board sequence number to check after (NOT seconds)." },
          mentions_only: { type: "boolean", description: "Default true (wake on @mention/@all/@#channel); false wakes on any visible post." },
        },
      },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        const { swarmId, state, member } = resolveContext(ctx);
        if (!state || !member) {
          return toolJson({ ok: false, error: "No active swarm in this thread." }, { isError: true });
        }
        const mentionsOnly = params?.mentions_only !== false;
        const sinceSeq = typeof params?.since === "number" ? params.since : Number(member.lastReadSeq) || 0;

        // If matching posts already arrived while we were working, deliver them immediately!
        const pending = checkPendingWakePosts(swarmId, member, sinceSeq, mentionsOnly);
        if (pending.length > 0) {
          const maxSeq = pending[pending.length - 1].seq;
          advanceReadCursor(swarmId, member.name, maxSeq);
          return toolJson({
            ok: true,
            status: "messages_ready",
            posts: pending.map((p) => ({ seq: p.seq, channel: p.channel, agent: p.agent, text: p.text, time: p.time })),
          });
        }

        // Never park @coordinator when all worker tracks are already done and verified PASS.
        if (member.role === "coordinator") {
          const entries = readBoardEntries(swarmId);
          const progress = evaluateSwarmProgress(state, entries);
          if (progress.allTracksDoneAndPassed) {
            return toolJson({
              ok: true,
              status: "ready_to_complete",
              has_fresh_verifier_pass: true,
              next: "All worker tracks are done and verified PASS. Post [done] summary and call swarm{action:'complete'} now.",
            });
          }
        }

        const head = state.nextSeq - 1;
        updateMember(swarmId, member.name, {
          state: "waiting",
          wakeMode: mentionsOnly ? "mentions" : "any",
          waitSince: head,
          activity: "Waiting for posts",
          activityKind: "tool",
        });
        syncStatusBar(ctx);
        const coverageNudge = member.role === "coordinator" ? buildCoverageNudge(state) : null;
        return toolJson({
          ok: true,
          status: "waiting",
          wait_since: head,
          wake_mode: mentionsOnly ? "mentions" : "any",
          ...(coverageNudge ? { coverage_nudge: coverageNudge } : {}),
          next: coverageNudge
            ? "Unassigned plan units remain below worker cap — consider spawning workers for them first, or end your turn to wait for current workers."
            : "End your turn now without further tool calls. T3 Code will resume this thread automatically when mentioned or when delegated workers complete.",
        });
      },
    });

    // --- Slash Command: /swarm ---
    pi.registerCommand("swarm", {
      description: "Start or manage a T3 Code multi-agent swarm (/swarm <goal> | status | panel)",
      handler: async (args, ctx) => {
        const text = String(args || "").trim();
        if (text === "status") {
          const { state } = resolveContext(ctx);
          ctx?.ui?.notify?.(
            state ? `Swarm "${state.title}" (${state.swarmId}) — ${Object.keys(state.roster).length - 1} workers` : "No active swarm.",
            "info",
          );
          return;
        }
        if (text === "panel") {
          const { swarmId } = resolveContext(ctx);
          if (!swarmId) {
            ctx?.ui?.notify?.("No active swarm.", "warning");
            return;
          }
          disablePanel = false;
          panelOpenedForSwarm.delete(swarmId);
          const info = await maybeOpenPanel(swarmId, { forcePreview: true });
          ctx?.ui?.notify?.(info?.url ? `Swarm panel: ${info.url}` : "Could not open swarm panel.", "info");
          return;
        }
        coordinatorModeRequested = true;
        if (text) {
          pi.sendUserMessage(
            `Start a swarm for this goal using the native \`swarm\`, \`post_message\`, \`read_board\`, and \`swarm_wait\` tools:\n\n${text}`,
          );
        } else {
          ctx?.ui?.notify?.("Swarm coordinator mode enabled. Describe your goal to start.", "info");
        }
      },
    });

    // --- Lifecycle Hooks (live activity, write/glob guards, error/quota tracking, auto-waiting) ---
    pi.on("session_start", async (_event, ctx) => {
      const { state, member } = resolveContext(ctx);
      if (state && state.status === "running" && member?.role === "coordinator") {
        ensureMonitorRunning();
      }
      syncBoardTools(inSwarm(state, member));
      syncStatusBar(ctx);
    });

    pi.on("session_shutdown", async () => {
      stopMonitor();
    });

    pi.on("agent_start", async (_event, ctx) => {
      const { swarmId, state, member } = resolveContext(ctx);
      if (state && member && member.state !== "killed") {
        updateMember(swarmId, member.name, { state: "working", lastError: "", pausedQuota: false });
        syncStatusBar(ctx);
      }
    });

    pi.on("before_agent_start", async (event, ctx) => {
      const { swarmId, state, member } = resolveContext(ctx);
      // A fresh worker's first turn can start before `add` records its thread id.
      syncBoardTools(inSwarm(state, member) || MEMBER_OPENING_RE.test(event?.prompt ?? ""));
      let sectionText = "";
      if (state && state.status === "running" && member) {
        if (member.role === "coordinator") {
          sectionText = `${COORDINATOR_PROTOCOL}\n\nActive Swarm ID: \`${swarmId}\` ("${state.title}").`;
        } else {
          sectionText = `Active Swarm Member: @${member.name} (role: ${member.role}, swarm: ${swarmId}). Use native tools \`read_board\`, \`post_message\`, \`swarm_wait\`, \`swarm\`.`;
        }
      } else if (coordinatorModeRequested) {
        sectionText = COORDINATOR_PROTOCOL;
      }

      const sections = event?.systemPromptOptions?.sections;
      if (!sectionText) {
        if (sections && typeof sections === "object") delete sections["t3-swarm"];
        return;
      }
      if (sections && typeof sections === "object") {
        sections["t3-swarm"] = sectionText;
        return;
      }
      if (Array.isArray(event?.systemPrompt)) {
        return { systemPrompt: [...event.systemPrompt, sectionText] };
      }
      const base = event?.systemPrompt ? `${event.systemPrompt}\n\n` : "";
      return { systemPrompt: `${base}${sectionText}` };
    });

    pi.on("tool_call", async (event, ctx) => {
      const { swarmId, state, member } = resolveContext(ctx);
      if (!state || !member) return;
      const toolName = event?.toolName || event?.name;
      const input = event?.input || event?.args;
      const verdict = evaluateToolCallPolicy({
        state,
        member,
        toolName,
        input,
        cwd: ctx?.cwd || process.cwd(),
        swarmDir: swarmDirOf(swarmId),
      });
      if (verdict.block) {
        return { block: true, reason: verdict.reason };
      }
      if (member.state === "killed") return;
      const activity = summarizeToolActivity(toolName, input);
      if (activity) {
        recordActivity(swarmId, member.name, { activity, activityKind: "tool", stepsDelta: 1 });
      }
    });

    pi.on("message_end", async (event, ctx) => {
      const msg = event?.message;
      if (msg?.role !== "assistant" || msg?.stopReason !== "error" || !msg?.errorMessage) return;
      const { swarmId, state, member } = resolveContext(ctx);
      if (!state || !member || member.state === "killed") return;
      const errText = String(msg.errorMessage).slice(0, 240);
      updateMember(swarmId, member.name, {
        lastError: errText,
        pausedQuota: QUOTA_RE.test(errText),
      });
    });

    const markIdleIfMember = async (_event, ctx) => {
      const { swarmId, state, member } = resolveContext(ctx);
      if (state && state.status === "running" && member && member.state === "working") {
        updateMember(swarmId, member.name, { state: "waiting", activity: "" });
        syncStatusBar(ctx);
      }
    };

    pi.on("agent_end", markIdleIfMember);
    pi.on("agent_settled", markIdleIfMember);
  };
}

export default createT3SwarmExtension();
