#!/usr/bin/env node
// Shared message board & roster CLI for T3 Swarm (AGY-style multi-agent orchestration).
// Zero external dependencies; safe for concurrent coordinator + worker invocations via atomic dir lock.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const VALID_SWARM_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const VALID_WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const VALID_STATES = new Set(["working", "waiting", "stopped", "killed"]);
const VALID_ISOLATIONS = new Set(["shared", "worktree"]);
const VALID_KINDS = new Set(["init", "brief", "message", "handoff", "blocker", "decision", "status", "nudge"]);
const BOOL_FLAGS = new Set([
  "--allow-helpers",
  "--json",
  "--brief-stdin",
  "--body-stdin",
  "--force",
  "--help",
  "-h",
]);

const STALE_LOCK_MS = 10_000;
const LOCK_MAX_ATTEMPTS = 120;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function getRootDir() {
  return process.env.T3_SWARM_ROOT || "/tmp/t3-swarm";
}

function nowIso() {
  return new Date().toISOString();
}

function fail(message, code = 1) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(code);
}

function validateSwarmId(id) {
  if (!id || !VALID_SWARM_ID.test(id)) {
    throw new Error(`invalid swarmId "${id ?? ""}" (expected [a-z0-9][a-z0-9_-]{0,63})`);
  }
  return id;
}

export function validateWorkerName(name) {
  if (
    !name ||
    !VALID_WORKER_NAME.test(name) ||
    name === "all" ||
    name === "coordinator" ||
    name.startsWith("coordinator-")
  ) {
    throw new Error(
      `invalid worker name "${name ?? ""}" (must be lowercase [a-z0-9][a-z0-9_-]{0,23}, not all/coordinator/coordinator-*)`,
    );
  }
  return name;
}

export function extractMentions(body, from = "") {
  const sender = String(from).toLowerCase();
  const seen = new Set();
  const out = [];
  // Require boundary before @ (ignores email addresses like foo@bar.com) and disallow domain dots after handle.
  const re = /(?:^|[\s([{"'`])@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-]|\.[a-z0-9])/gi;
  let match;
  while ((match = re.exec(body)) !== null) {
    const handle = match[1].toLowerCase();
    if (handle === sender || seen.has(handle)) continue;
    seen.add(handle);
    out.push(handle);
  }
  return out;
}

export function swarmDirOf(swarmId) {
  validateSwarmId(swarmId);
  return path.join(getRootDir(), swarmId);
}

function withLock(dir, fn) {
  const lockDir = path.join(dir, ".lock");
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const stat = fs.statSync(lockDir);
          if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
            fs.rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          // Lock disappeared between mkdir and stat; retry immediately.
          continue;
        }
        const waitMs = 15 + Math.floor(Math.random() * 25);
        Atomics.wait(SLEEP_BUF, 0, 0, waitMs);
        continue;
      }
      throw err;
    }
  }
  if (!acquired) {
    throw new Error(`timed out waiting for board lock at ${lockDir}`);
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

function readState(dir) {
  const statePath = path.join(dir, "state.json");
  if (!fs.existsSync(statePath)) {
    throw new Error(`swarm not found at ${dir}`);
  }
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}

function appendPostLocked(dir, state, { from, body, kind = "message" }) {
  if (!VALID_KINDS.has(kind)) {
    throw new Error(`invalid post kind "${kind}"`);
  }
  const seq = state.nextSeq;
  const at = nowIso();
  const mentions = extractMentions(body, from);
  const entry = { seq, at, from, kind, mentions, body };
  fs.appendFileSync(path.join(dir, "board.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
  state.nextSeq = seq + 1;
  state.updatedAt = at;
  if (state.roster[from]) {
    state.roster[from].updatedAt = at;
  }
  writeJsonAtomic(path.join(dir, "state.json"), state);
  return entry;
}

function readBoardEntries(dir) {
  const boardPath = path.join(dir, "board.jsonl");
  if (!fs.existsSync(boardPath)) return [];
  const raw = fs.readFileSync(boardPath, "utf8");
  if (!raw.trim()) return [];
  return raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

export function resolveMentionTargets(state, mentions, from) {
  const sender = String(from).toLowerCase();
  const expanded = [];
  const seen = new Set();
  const push = (name) => {
    if (name === sender || seen.has(name)) return;
    seen.add(name);
    expanded.push(name);
  };

  for (const m of mentions) {
    if (m === "all") {
      for (const member of Object.values(state.roster)) {
        if (member.state !== "killed") push(member.name);
      }
    } else {
      push(m);
    }
  }

  return expanded.map((name) => {
    if (name === "coordinator") {
      return {
        name: "coordinator",
        action: state.coordinatorThreadId ? "wake_coordinator" : "coordinator_auto",
        state: "coordinator",
        threadId: state.coordinatorThreadId || null,
        mode: "auto",
      };
    }
    const member = state.roster[name];
    if (!member) {
      return { name, action: "unknown", state: "unknown", threadId: null, mode: null };
    }
    if (member.state === "killed") {
      return { name, action: "skip_killed", state: "killed", threadId: member.threadId, mode: null };
    }
    if (member.state === "waiting" || member.state === "stopped") {
      return { name, action: "wake", state: member.state, threadId: member.threadId, mode: "auto" };
    }
    return { name, action: "busy", state: member.state, threadId: member.threadId, mode: "auto" };
  });
}

function formatAge(iso, nowMs = Date.now()) {
  const sec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60}m`;
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(0, eq)] = arg.slice(eq + 1);
      } else if (BOOL_FLAGS.has(arg)) {
        flags[arg] = true;
      } else {
        if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
        flags[arg] = argv[++i];
      }
    } else if (arg === "-h") {
      flags["--help"] = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function readStdin() {
  return fs.readFileSync(0, "utf8").trimEnd();
}

function slugify(text) {
  const base = String(text || "swarm")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return base || "swarm";
}

function cmdInit(flags) {
  const goal = flags["--goal"];
  if (!goal) throw new Error("--goal is required");
  const title = flags["--title"] || goal.slice(0, 60);
  const swarmId = flags["--id"]
    ? validateSwarmId(flags["--id"])
    : `${slugify(title)}-${crypto.randomBytes(3).toString("hex")}`;
  const dir = swarmDirOf(swarmId);
  if (fs.existsSync(dir)) {
    throw new Error(`swarm "${swarmId}" already exists at ${dir}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const at = nowIso();
  const state = {
    version: 1,
    swarmId,
    title,
    goal,
    coordinatorThreadId: flags["--coordinator-thread"] || null,
    createdAt: at,
    updatedAt: at,
    nextSeq: 1,
    roster: {},
  };
  writeJsonAtomic(path.join(dir, "state.json"), state);
  fs.writeFileSync(path.join(dir, "board.jsonl"), "", "utf8");
  withLock(dir, () => {
    const s = readState(dir);
    appendPostLocked(dir, s, {
      from: "coordinator",
      kind: "init",
      body: `Swarm "${title}" initialized.\nGoal: ${goal}`,
    });
  });

  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify({ swarmId, dir, title, goal })}\n`);
    return;
  }
  process.stdout.write(
    [
      `SWARM_ID=${swarmId}`,
      `SWARM_DIR=${dir}`,
      `BOARD_CMD=node ${path.resolve(process.argv[1])}`,
    ].join("\n") + "\n",
  );
}

function cmdRegister(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  const name = validateWorkerName(flags["--name"]);
  const role = flags["--role"] || "general";
  const owner = (flags["--owner"] || "coordinator").toLowerCase();
  const isolation = flags["--isolation"] || "shared";
  const model = flags["--model"] || "inherit";
  const threadId = flags["--thread-id"];
  const taskId = flags["--task-id"];
  const allowHelpers = Boolean(flags["--allow-helpers"]);
  const force = Boolean(flags["--force"]);
  const brief = flags["--brief-stdin"] ? readStdin() : flags["--brief"] || "";

  if (!VALID_ISOLATIONS.has(isolation)) {
    throw new Error(`invalid --isolation "${isolation}" (expected shared|worktree)`);
  }
  if (!threadId) throw new Error("--thread-id is required");
  if (!taskId) throw new Error("--task-id is required");

  const result = withLock(dir, () => {
    const state = readState(dir);
    if (state.roster[name]) {
      throw new Error(`worker "${name}" already exists (state=${state.roster[name].state}); pick a new name`);
    }
    if (owner !== "coordinator") {
      const parent = state.roster[owner];
      if (!parent || parent.state === "killed") {
        throw new Error(`owner "${owner}" is not an active worker`);
      }
      if (!parent.allowHelpers && !force) {
        throw new Error(`worker "${owner}" does not have helper permission (--allow-helpers)`);
      }
      if (parent.owner !== "coordinator" && !force) {
        throw new Error(`helper "${owner}" cannot spawn nested sub-helpers (max helper depth is 1)`);
      }
    }

    const at = nowIso();
    const member = {
      name,
      role,
      owner,
      isolation,
      model,
      threadId,
      taskId,
      state: "working",
      branch: flags["--branch"] || null,
      allowHelpers,
      createdAt: at,
      updatedAt: at,
    };
    state.roster[name] = member;
    state.updatedAt = at;
    writeJsonAtomic(path.join(dir, "state.json"), state);

    let post = null;
    if (brief) {
      const briefBody = brief.startsWith(`@${name}`) ? brief : `@${name} ${brief}`;
      post = appendPostLocked(dir, state, { from: owner, kind: "brief", body: briefBody });
    }
    return { member, post };
  });

  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const postNote = result.post ? ` (brief posted as #${result.post.seq})` : "";
  process.stdout.write(
    `Registered ${name} [role=${role}, owner=${owner}, isolation=${isolation}, state=working, threadId=${threadId}, taskId=${taskId}]${postNote}\n`,
  );
}

export function postToBoard(swarmId, { from, body, kind = "message" }) {
  const dir = swarmDirOf(swarmId);
  const sender = String(from || "").toLowerCase();
  if (!sender) throw new Error("--from is required");
  if (!body || !String(body).trim()) throw new Error("--body or --body-stdin is required");

  return withLock(dir, () => {
    const state = readState(dir);
    const special = sender === "coordinator" || sender === "monitor" || sender === "user";
    if (!special) {
      const member = state.roster[sender];
      if (!member) throw new Error(`unknown sender "${sender}" (not in roster)`);
      if (member.state === "killed") throw new Error(`sender "${sender}" is killed and cannot post`);
    }
    const entry = appendPostLocked(dir, state, { from: sender, kind, body: String(body) });
    const targets = resolveMentionTargets(state, entry.mentions, sender);
    return { entry, targets, swarmId: state.swarmId };
  });
}

function cmdPost(swarmId, flags) {
  const from = (flags["--from"] || "").toLowerCase();
  const kind = flags["--kind"] || "message";
  const body = flags["--body-stdin"] ? readStdin() : flags["--body"];
  const { entry, targets, swarmId: id } = postToBoard(swarmId, { from, body, kind });

  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify({ post: entry, targets })}\n`);
    return;
  }

  const mentionStr = entry.mentions.length > 0 ? ` -> ${entry.mentions.map((m) => `@${m}`).join(" ")}` : "";
  process.stdout.write(`Posted #${entry.seq} [${entry.kind}] from ${entry.from}${mentionStr}\n`);
  if (targets.length === 0) return;

  const sinceSeq = Math.max(0, entry.seq - 1);
  process.stdout.write("WAKEUP TARGETS:\n");
  for (const t of targets) {
    if (t.action === "wake") {
      process.stdout.write(
        `- WAKE @${t.name} (state=${t.state}, threadId=${t.threadId}): call t3_thread_send(threadId="${t.threadId}", mode="auto", message="Swarm ${id} board #${entry.seq} from @${entry.from} mentions you. Read new posts (board.mjs read ${id} --since ${sinceSeq}) and respond on the board.") then mark working.\n`,
      );
    } else if (t.action === "busy") {
      process.stdout.write(
        `- BUSY @${t.name} (state=working, threadId=${t.threadId}): already working; let it read on its next check, or use t3_thread_send(mode="auto") only if urgent.\n`,
      );
    } else if (t.action === "skip_killed") {
      process.stdout.write(
        `- SKIP @${t.name} (state=killed): permanently ended; cannot be revived — spawn a new worker instead.\n`,
      );
    } else if (t.action === "wake_coordinator") {
      process.stdout.write(
        `- COORDINATOR @coordinator (threadId=${t.threadId}): child completion wakes coordinator automatically; call t3_thread_send only if notifying outside a child completion.\n`,
      );
    } else if (t.action === "coordinator_auto") {
      process.stdout.write(
        `- COORDINATOR @coordinator: no coordinator threadId recorded; child turn completion wakes coordinator automatically.\n`,
      );
    } else {
      process.stdout.write(`- UNKNOWN @${t.name}: not in roster.\n`);
    }
  }
}

function cmdState(swarmId, nameArg, nextState, flags) {
  const dir = swarmDirOf(swarmId);
  const name = String(nameArg || "").toLowerCase();
  const caller = (flags["--by"] || "coordinator").toLowerCase();
  if (!name) throw new Error("worker name is required");
  if (!VALID_STATES.has(nextState)) {
    throw new Error(`invalid state "${nextState}" (expected working|waiting|stopped|killed)`);
  }

  const updated = withLock(dir, () => {
    const state = readState(dir);
    const member = state.roster[name];
    if (!member) throw new Error(`unknown worker "${name}"`);
    if (member.state === "killed" && nextState !== "killed") {
      throw new Error(`worker "${name}" is killed and cannot be revived; spawn a new worker instead`);
    }
    if (nextState === "killed" && caller !== "coordinator" && caller !== member.owner) {
      throw new Error(
        `permission denied: "${caller}" cannot kill "${name}" (only coordinator or owner "${member.owner}" may kill it)`,
      );
    }

    const at = nowIso();
    member.state = nextState;
    if (flags["--task-id"]) member.taskId = flags["--task-id"];
    if (flags["--thread-id"]) member.threadId = flags["--thread-id"];
    if (flags["--branch"]) member.branch = flags["--branch"];
    member.updatedAt = at;
    state.updatedAt = at;
    writeJsonAtomic(path.join(dir, "state.json"), state);

    if (flags["--note"]) {
      appendPostLocked(dir, state, {
        from: caller,
        kind: "status",
        body: `@${name} -> ${nextState}: ${flags["--note"]}`,
      });
    }
    return member;
  });

  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify(updated)}\n`);
    return;
  }
  const branchStr = updated.branch ? ` branch=${updated.branch}` : "";
  process.stdout.write(`Updated ${updated.name}: state=${updated.state} taskId=${updated.taskId}${branchStr}\n`);
}

function cmdRead(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  const state = readState(dir);
  let entries = readBoardEntries(dir);

  if (flags["--since"] !== undefined) {
    const since = Number(flags["--since"]);
    if (!Number.isFinite(since)) throw new Error(`invalid --since "${flags["--since"]}"`);
    entries = entries.filter((e) => e.seq > since);
  }
  if (flags["--mentions"]) {
    const target = flags["--mentions"].toLowerCase().replace(/^@/, "");
    entries = entries.filter((e) => e.mentions.includes(target) || e.mentions.includes("all"));
  }
  if (flags["--tail"] !== undefined) {
    const tail = Number(flags["--tail"]);
    if (!Number.isInteger(tail) || tail < 1) throw new Error(`invalid --tail "${flags["--tail"]}"`);
    entries = entries.slice(-tail);
  }

  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify({ swarmId: state.swarmId, title: state.title, entries })}\n`);
    return;
  }

  const rosterSummary = Object.values(state.roster)
    .map((m) => `${m.name}:${m.state}`)
    .join(", ");
  process.stdout.write(`Swarm ${state.swarmId} ("${state.title}") | Roster: ${rosterSummary || "(empty)"}\n`);
  if (entries.length === 0) {
    process.stdout.write("(no matching posts)\n");
    return;
  }
  for (const e of entries) {
    const ts = e.at.slice(11, 19);
    const to = e.mentions.length > 0 ? ` -> ${e.mentions.map((m) => `@${m}`).join(" ")}` : "";
    process.stdout.write(`#${e.seq} [${ts}] (${e.kind}) ${e.from}${to}:\n${e.body}\n---\n`);
  }
}

function cmdStatus(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  const state = readState(dir);
  const nowMs = Date.now();
  const members = Object.values(state.roster);

  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify(state)}\n`);
    return;
  }

  process.stdout.write(
    `Swarm: ${state.swarmId} — ${state.title}\nGoal: ${state.goal}\nPosts: ${state.nextSeq - 1} | Updated: ${formatAge(state.updatedAt, nowMs)} ago\n`,
  );
  if (members.length === 0) {
    process.stdout.write("Roster: (empty)\n");
    return;
  }
  process.stdout.write("name | state | owner | isolation | model | branch | threadId | taskId | idle\n");
  for (const m of members) {
    process.stdout.write(
      `${m.name} | ${m.state} | ${m.owner} | ${m.isolation} | ${m.model} | ${m.branch || "-"} | ${m.threadId} | ${m.taskId} | ${formatAge(m.updatedAt, nowMs)}\n`,
    );
  }
}

export function computeStallReport(state, minutes = 10, nowMs = Date.now()) {
  if (!Number.isFinite(minutes) || minutes < 0) {
    throw new Error(`invalid --minutes "${minutes}"`);
  }
  const thresholdMs = minutes * 60_000;
  const active = Object.values(state.roster).filter((m) => m.state !== "killed");
  const working = active.filter((m) => m.state === "working");
  const waiting = active.filter((m) => m.state === "waiting" || m.state === "stopped");

  const workingStalled = working
    .filter((m) => nowMs - Date.parse(m.updatedAt) >= thresholdMs)
    .map((m) => ({
      name: m.name,
      state: m.state,
      threadId: m.threadId,
      taskId: m.taskId,
      idleMs: nowMs - Date.parse(m.updatedAt),
    }));

  const swarmIdleMs = nowMs - Date.parse(state.updatedAt);
  const allWaitingStalled = working.length === 0 && waiting.length > 0 && swarmIdleMs >= thresholdMs;

  return {
    swarmId: state.swarmId,
    thresholdMinutes: minutes,
    stalled: workingStalled.length > 0 || allWaitingStalled,
    workingStalled,
    allWaitingStalled,
    swarmIdleMs,
    waitingMembers: waiting.map((m) => ({ name: m.name, state: m.state, threadId: m.threadId })),
  };
}

export function readSwarmSnapshot(swarmId, { stallMinutes = 10 } = {}) {
  const dir = swarmDirOf(swarmId);
  const state = readState(dir);
  const entries = readBoardEntries(dir);
  const stalled = computeStallReport(state, stallMinutes);
  return { dir, state, entries, stalled };
}

export function stopPanelProcess(dir) {
  const pidPath = path.join(dir, "panel.pid");
  const portPath = path.join(dir, "panel.port");
  let stopped = false;
  if (fs.existsSync(pidPath)) {
    const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, "SIGTERM");
        stopped = true;
      } catch (err) {
        if (!err || err.code !== "ESRCH") throw err;
      }
    }
    fs.rmSync(pidPath, { force: true });
  }
  fs.rmSync(portPath, { force: true });
  return stopped;
}

function cmdStalled(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  const state = readState(dir);
  const minutes = flags["--minutes"] !== undefined ? Number(flags["--minutes"]) : 10;
  const nowMs = Date.now();
  const report = computeStallReport(state, minutes, nowMs);

  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }

  if (!report.stalled) {
    process.stdout.write(`OK: swarm ${state.swarmId} has no stalled members (threshold=${minutes}m).\n`);
    return;
  }

  process.stdout.write(`STALLED: swarm ${state.swarmId} (threshold=${minutes}m)\n`);
  for (const w of report.workingStalled) {
    process.stdout.write(
      `- working member @${w.name} idle ${formatAge(new Date(nowMs - w.idleMs).toISOString(), nowMs)} (threadId=${w.threadId}, taskId=${w.taskId}) — check t3_thread_read or nudge on board.\n`,
    );
  }
  if (report.allWaitingStalled) {
    const names = report.waitingMembers.map((m) => `@${m.name}`).join(", ");
    process.stdout.write(
      `- all active members waiting/stopped (${names}) for ${formatAge(state.updatedAt, nowMs)} — read recent board posts and wake the single member (or @coordinator) who can unstick the swarm.\n`,
    );
  }
}

function cmdCleanup(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  if (!fs.existsSync(dir)) {
    if (flags["--json"]) {
      process.stdout.write(`${JSON.stringify({ removed: false, swarmId })}\n`);
    } else {
      process.stdout.write(`Already clean: ${dir} does not exist\n`);
    }
    return;
  }
  const panelStopped = stopPanelProcess(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify({ removed: true, panelStopped, swarmId, dir })}\n`);
  } else {
    const note = panelStopped ? " (stopped live panel)" : "";
    process.stdout.write(`Cleaned up swarm ${swarmId} (${dir})${note}\n`);
  }
}

function printHelp() {
  process.stdout.write(`t3-swarm shared board CLI

Usage:
  board.mjs init --goal <text> [--title <text>] [--id <slug>] [--coordinator-thread <id>] [--json]
  board.mjs register <swarmId> --name <name> --role <role> --thread-id <id> --task-id <id>
                     [--owner <name>] [--isolation shared|worktree] [--model <model>]
                     [--branch <branch>] [--allow-helpers] [--brief <text> | --brief-stdin] [--json]
  board.mjs post <swarmId> --from <name> (--body <text> | --body-stdin) [--kind <kind>] [--json]
  board.mjs state <swarmId> <name> <working|waiting|stopped|killed>
                  [--by <caller>] [--task-id <id>] [--branch <branch>] [--note <text>] [--json]
  board.mjs read <swarmId> [--since <seq>] [--tail <n>] [--mentions <name>] [--json]
  board.mjs status <swarmId> [--json]
  board.mjs stalled <swarmId> [--minutes <n>] [--json]
  board.mjs cleanup <swarmId> [--json]
`);
}

function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const [cmd, ...rest] = positional;

  if (!cmd || flags["--help"]) {
    printHelp();
    return;
  }

  switch (cmd) {
    case "init":
      cmdInit(flags);
      break;
    case "register":
      if (!rest[0]) throw new Error("swarmId is required");
      cmdRegister(rest[0], flags);
      break;
    case "post":
      if (!rest[0]) throw new Error("swarmId is required");
      cmdPost(rest[0], flags);
      break;
    case "state":
      if (rest.length < 3) throw new Error("usage: state <swarmId> <name> <working|waiting|stopped|killed>");
      cmdState(rest[0], rest[1], rest[2], flags);
      break;
    case "read":
      if (!rest[0]) throw new Error("swarmId is required");
      cmdRead(rest[0], flags);
      break;
    case "status":
      if (!rest[0]) throw new Error("swarmId is required");
      cmdStatus(rest[0], flags);
      break;
    case "stalled":
      if (!rest[0]) throw new Error("swarmId is required");
      cmdStalled(rest[0], flags);
      break;
    case "cleanup":
      if (!rest[0]) throw new Error("swarmId is required");
      cmdCleanup(rest[0], flags);
      break;
    default:
      throw new Error(`unknown command "${cmd}" (run with --help)`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
