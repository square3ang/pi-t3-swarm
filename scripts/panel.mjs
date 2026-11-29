#!/usr/bin/env node
// Swarm Panel server (live T3 preview side panel) + static inline HTML renderer (`html_render`).
// Zero external dependencies; strictly binds loopback 127.0.0.1 and escapes all dynamic output.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { postToBoard, readSwarmSnapshot, stopPanelProcess, swarmDirOf } from "./board.mjs";

const MAX_POST_BYTES = 32 * 1024;

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatShortAge(iso, nowMs = Date.now()) {
  const sec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h${min % 60}m`;
}

function renderMentionsHtml(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(
    /(^|[\s([{"'])@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-]|\.[a-z0-9])/gi,
    '$1<span class="mention">@$2</span>',
  );
}

// Static HTML formatted strictly for T3 Code's `html_render` rules (no html/body bg, no vh/height:100%, theme vars).
export function renderStaticPanelHtml(snapshot, { tail = 14 } = {}) {
  const { state, entries, stalled } = snapshot;
  const nowMs = Date.now();
  const members = Object.values(state.roster);
  const counts = { working: 0, waiting: 0, stopped: 0, killed: 0 };
  for (const m of members) {
    if (counts[m.state] !== undefined) counts[m.state]++;
  }
  const recent = entries.slice(-tail);

  const memberCards =
    members.length === 0
      ? `<div class="empty">No workers registered yet.</div>`
      : members
          .map(
            (m) => `<div class="card member">
  <div class="row">
    <span class="name">@${escapeHtml(m.name)}</span>
    <span class="badge st-${escapeHtml(m.state)}">${escapeHtml(m.state)}</span>
  </div>
  <div class="meta">${escapeHtml(m.role)} · ${escapeHtml(m.isolation)} · ${escapeHtml(m.model)}${
    m.owner !== "coordinator" ? ` · helper of @${escapeHtml(m.owner)}` : ""
  }</div>
  <div class="meta mono">${m.branch ? escapeHtml(m.branch) : "no branch"} · ${escapeHtml(formatShortAge(m.updatedAt, nowMs))} ago</div>
</div>`,
          )
          .join("\n");

  const postRows =
    recent.length === 0
      ? `<div class="empty">No board posts yet.</div>`
      : recent
          .map(
            (e) => `<div class="post">
  <div class="post-head">
    <span class="mono seq">#${e.seq}</span>
    <span class="from">@${escapeHtml(e.from)}</span>
    <span class="kind">${escapeHtml(e.kind)}</span>
    <span class="time mono">${escapeHtml(e.at.slice(11, 19))}</span>
  </div>
  <div class="post-body">${renderMentionsHtml(e.body)}</div>
</div>`,
          )
          .join("\n");

  const stallBanner = stalled.stalled
    ? `<div class="banner-warn">Stall detected (threshold ${stalled.thresholdMinutes}m): ${
        stalled.allWaitingStalled
          ? "all active workers are waiting/stopped"
          : `${stalled.workingStalled.map((w) => `@${escapeHtml(w.name)}`).join(", ")} idle`
      }</div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: var(--font-sans, system-ui, sans-serif); color: var(--foreground); font-size: 13px; line-height: 1.45; }
  .wrap { display: flex; flex-direction: column; gap: 12px; }
  .head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
  .title { font-size: 15px; font-weight: 600; }
  .mono { font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; }
  .muted { color: var(--muted-foreground); }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .pill { padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; background: var(--secondary); color: var(--secondary-foreground, var(--foreground)); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius, 8px); padding: 12px 14px; }
  .goal { font-size: 13px; }
  .banner-warn { background: var(--warning-surface, var(--card)); border: 1px solid var(--warning); color: var(--warning-foreground, var(--warning)); border-radius: var(--radius, 8px); padding: 10px 14px; font-weight: 500; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; }
  .member { display: flex; flex-direction: column; gap: 4px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .name { font-weight: 600; }
  .meta { font-size: 11px; color: var(--muted-foreground); overflow-wrap: anywhere; }
  .badge { padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; }
  .st-working { background: var(--info); color: var(--info-foreground, #fff); }
  .st-waiting { background: var(--success); color: var(--success-foreground, #fff); }
  .st-stopped { background: var(--warning); color: var(--warning-foreground, #111); }
  .st-killed { background: var(--secondary); color: var(--muted-foreground); text-decoration: line-through; }
  .section-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted-foreground); margin-bottom: 6px; }
  .feed { display: flex; flex-direction: column; gap: 8px; }
  .post { padding: 8px 10px; border-radius: var(--radius, 6px); background: var(--secondary); }
  .post-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 4px; }
  .seq { color: var(--muted-foreground); }
  .from { font-weight: 600; }
  .kind { font-size: 10px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); color: var(--muted-foreground); }
  .time { margin-left: auto; color: var(--muted-foreground); }
  .post-body { white-space: pre-wrap; overflow-wrap: anywhere; }
  .mention { color: var(--accent-foreground, var(--primary)); background: var(--accent-surface, var(--card)); padding: 0 4px; border-radius: 4px; font-weight: 600; }
  .empty { color: var(--muted-foreground); font-size: 12px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <div>
      <span class="title">${escapeHtml(state.title)}</span>
      <span class="mono muted"> · ${escapeHtml(state.swarmId)}</span>
    </div>
    <div class="pills">
      <span class="pill">working ${counts.working}</span>
      <span class="pill">waiting ${counts.waiting}</span>
      <span class="pill">killed ${counts.killed}</span>
      <span class="pill">posts ${entries.length}</span>
    </div>
  </div>
  ${stallBanner}
  <div class="card goal"><span class="section-label">Goal</span><div>${escapeHtml(state.goal)}</div></div>
  <div>
    <div class="section-label">Roster (${members.length})</div>
    <div class="grid">${memberCards}</div>
  </div>
  <div class="card">
    <div class="section-label">Shared Board (last ${recent.length} of ${entries.length})</div>
    <div class="feed">${postRows}</div>
  </div>
</div>
</body>
</html>
`;
}

// Live side-panel HTML served by `panel.mjs serve` for T3 Code's `preview_open`.
function livePanelHtml(swarmId) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Swarm Panel — ${escapeHtml(swarmId)}</title>
<style>
  :root {
    --bg: #0f1115; --card: #161922; --sub: #1e2330; --border: #2a3142;
    --fg: #e7ebf3; --muted: #8b95a7; --info: #3b82f6; --ok: #22c55e;
    --warn: #eab308; --err: #ef4444; --accent: #818cf8;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f7f9; --card: #ffffff; --sub: #eef1f5; --border: #d9dfe9;
      --fg: #141821; --muted: #5c6678; --info: #2563eb; --ok: #16a34a;
      --warn: #ca8a04; --err: #dc2626; --accent: #4f46e5;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 13px/1.45 system-ui, -apple-system, sans-serif; }
  .shell { max-width: 980px; margin: 0 auto; padding: 14px; display: flex; flex-direction: column; gap: 12px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
  h1 { margin: 0; font-size: 16px; display: flex; align-items: center; gap: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); display: inline-block; }
  .dot.err { background: var(--err); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  .muted { color: var(--muted); }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .pill { padding: 2px 8px; border-radius: 999px; background: var(--sub); border: 1px solid var(--border); font-size: 11px; font-weight: 600; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
  .banner { display: none; background: color-mix(in srgb, var(--warn) 15%, var(--card)); border: 1px solid var(--warn); border-radius: 10px; padding: 10px 12px; font-weight: 500; }
  .banner.show { display: block; }
  .label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 6px; }
  .roster { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; }
  .member { cursor: pointer; transition: border-color .15s; display: flex; flex-direction: column; gap: 4px; }
  .member:hover, .member.active { border-color: var(--accent); }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .badge { padding: 1px 7px; border-radius: 999px; font-size: 10px; font-weight: 700; text-transform: uppercase; }
  .st-working { background: var(--info); color: #fff; }
  .st-waiting { background: var(--ok); color: #fff; }
  .st-stopped { background: var(--warn); color: #111; }
  .st-killed { background: var(--sub); color: var(--muted); text-decoration: line-through; }
  .filters { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
  button.chip { background: var(--sub); color: var(--fg); border: 1px solid var(--border); border-radius: 999px; padding: 3px 10px; font-size: 11px; cursor: pointer; }
  button.chip.active { border-color: var(--accent); color: var(--accent); font-weight: 600; }
  .feed { display: flex; flex-direction: column; gap: 8px; max-height: 460px; overflow-y: auto; padding-right: 4px; }
  .post { background: var(--sub); border-radius: 8px; padding: 8px 10px; }
  .post-head { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 4px; }
  .kind { font-size: 10px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); color: var(--muted); }
  .post-body { white-space: pre-wrap; overflow-wrap: anywhere; }
  .mention { color: var(--accent); font-weight: 600; }
  form.composer { display: flex; gap: 8px; align-items: flex-end; }
  textarea { flex: 1; min-height: 44px; max-height: 140px; resize: vertical; background: var(--sub); color: var(--fg); border: 1px solid var(--border); border-radius: 8px; padding: 8px; font: inherit; }
  button.send { background: var(--accent); color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; font-weight: 600; cursor: pointer; }
  button.send:disabled { opacity: 0.5; cursor: not-allowed; }
  .note { margin-top: 6px; font-size: 11px; color: var(--muted); min-height: 16px; }
</style>
</head>
<body>
<div class="shell">
  <header>
    <h1><span id="dot" class="dot"></span><span id="title">Swarm Panel</span><span id="sid" class="mono muted"></span></h1>
    <div class="pills" id="counts"></div>
  </header>
  <div id="stall" class="banner"></div>
  <div class="card"><div class="label">Goal</div><div id="goal" class="muted">Loading...</div></div>
  <div>
    <div class="label">Roster <span class="muted">(click worker to filter board)</span></div>
    <div id="roster" class="roster"></div>
  </div>
  <div class="card">
    <div class="row" style="margin-bottom:6px">
      <div class="label" style="margin:0">Shared Message Board</div>
      <span id="sync" class="mono muted"></span>
    </div>
    <div class="filters" id="filters"></div>
    <div id="feed" class="feed"></div>
  </div>
  <div class="card">
    <div class="label">Post to Board as @user</div>
    <form id="composer" class="composer">
      <textarea id="body" placeholder="Post steering note or @worker mention (Ctrl+Enter to send)..."></textarea>
      <button id="sendBtn" class="send" type="submit">Post</button>
    </form>
    <div id="postNote" class="note"></div>
  </div>
</div>
<script>
const state = { filterKind: "all", filterMember: null, lastSeq: 0, snapshot: null };
const el = (id) => document.getElementById(id);

function ageStr(iso) {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  return m < 60 ? m + "m" : Math.floor(m / 60) + "h" + (m % 60) + "m";
}

function appendBodyWithMentions(parent, text) {
  const re = /(^|[\\s([{"'])@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-]|\\.[a-z0-9])/gi;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    const start = m.index + m[1].length;
    if (start > last) parent.appendChild(document.createTextNode(text.slice(last, start)));
    const span = document.createElement("span");
    span.className = "mention";
    span.textContent = "@" + m[2];
    parent.appendChild(span);
    last = start + 1 + m[2].length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function render(snap) {
  state.snapshot = snap;
  const s = snap.state;
  const members = Object.values(s.roster || {});
  el("title").textContent = s.title || s.swarmId;
  el("sid").textContent = s.swarmId;
  el("goal").textContent = s.goal || "";
  el("sync").textContent = "updated " + new Date().toLocaleTimeString();

  const counts = { working: 0, waiting: 0, stopped: 0, killed: 0 };
  for (const m of members) if (counts[m.state] !== undefined) counts[m.state]++;
  const countsEl = el("counts");
  countsEl.replaceChildren();
  for (const [k, v] of [["working", counts.working], ["waiting", counts.waiting], ["killed", counts.killed], ["posts", snap.entries.length]]) {
    const p = document.createElement("span");
    p.className = "pill";
    p.textContent = k + " " + v;
    countsEl.appendChild(p);
  }

  const stall = el("stall");
  if (snap.stalled && snap.stalled.stalled) {
    stall.classList.add("show");
    stall.textContent = snap.stalled.allWaitingStalled
      ? "STALLED: all active workers are waiting/stopped (" + ageStr(s.updatedAt) + ")"
      : "STALLED: " + snap.stalled.workingStalled.map((w) => "@" + w.name).join(", ") + " idle";
  } else {
    stall.classList.remove("show");
  }

  const rosterEl = el("roster");
  rosterEl.replaceChildren();
  if (members.length === 0) {
    const d = document.createElement("div");
    d.className = "muted";
    d.textContent = "No workers registered yet.";
    rosterEl.appendChild(d);
  } else {
    for (const m of members) {
      const card = document.createElement("div");
      card.className = "card member" + (state.filterMember === m.name ? " active" : "");
      card.onclick = () => {
        state.filterMember = state.filterMember === m.name ? null : m.name;
        render(state.snapshot);
      };
      const row = document.createElement("div");
      row.className = "row";
      const nm = document.createElement("strong");
      nm.textContent = "@" + m.name;
      const badge = document.createElement("span");
      badge.className = "badge st-" + m.state;
      badge.textContent = m.state;
      row.append(nm, badge);
      const m1 = document.createElement("div");
      m1.className = "muted";
      m1.style.fontSize = "11px";
      m1.textContent = m.role + " · " + m.isolation + " · " + m.model + (m.owner !== "coordinator" ? " · helper of @" + m.owner : "");
      const m2 = document.createElement("div");
      m2.className = "mono muted";
      m2.textContent = (m.branch || "no branch") + " · " + ageStr(m.updatedAt) + " ago";
      card.append(row, m1, m2);
      rosterEl.appendChild(card);
    }
  }

  const filtersEl = el("filters");
  filtersEl.replaceChildren();
  for (const k of ["all", "brief", "message", "handoff", "blocker", "decision"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip" + (state.filterKind === k ? " active" : "");
    b.textContent = k;
    b.onclick = () => { state.filterKind = k; render(state.snapshot); };
    filtersEl.appendChild(b);
  }
  if (state.filterMember) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip active";
    b.textContent = "@" + state.filterMember + " ×";
    b.onclick = () => { state.filterMember = null; render(state.snapshot); };
    filtersEl.appendChild(b);
  }

  const feedEl = el("feed");
  const atBottom = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 40;
  const entries = (snap.entries || []).filter((e) => {
    if (state.filterKind !== "all" && e.kind !== state.filterKind) return false;
    if (state.filterMember) {
      const target = state.filterMember;
      return e.from === target || (e.mentions || []).includes(target) || (e.mentions || []).includes("all");
    }
    return true;
  });
  feedEl.replaceChildren();
  if (entries.length === 0) {
    const d = document.createElement("div");
    d.className = "muted";
    d.textContent = "No matching board posts.";
    feedEl.appendChild(d);
  } else {
    for (const e of entries) {
      const box = document.createElement("div");
      box.className = "post";
      const head = document.createElement("div");
      head.className = "post-head";
      const seq = document.createElement("span");
      seq.className = "mono muted";
      seq.textContent = "#" + e.seq;
      const from = document.createElement("strong");
      from.textContent = "@" + e.from;
      const kind = document.createElement("span");
      kind.className = "kind";
      kind.textContent = e.kind;
      const tm = document.createElement("span");
      tm.className = "mono muted";
      tm.style.marginLeft = "auto";
      tm.textContent = (e.at || "").slice(11, 19);
      head.append(seq, from, kind, tm);
      const body = document.createElement("div");
      body.className = "post-body";
      appendBodyWithMentions(body, e.body || "");
      box.append(head, body);
      feedEl.appendChild(box);
    }
  }
  const latestSeq = entries.length ? entries[entries.length - 1].seq : 0;
  if (atBottom || latestSeq > state.lastSeq) feedEl.scrollTop = feedEl.scrollHeight;
  state.lastSeq = latestSeq;
}

async function poll() {
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    el("dot").classList.remove("err");
    render(await res.json());
  } catch (err) {
    el("dot").classList.add("err");
    el("sync").textContent = "disconnected: " + err.message;
  }
}

el("composer").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const body = el("body").value.trim();
  if (!body) return;
  el("sendBtn").disabled = true;
  el("postNote").textContent = "Posting...";
  try {
    const res = await fetch("/api/post", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
    el("body").value = "";
    const wakes = (data.targets || []).filter((t) => t.action === "wake").map((t) => "@" + t.name);
    el("postNote").textContent = wakes.length
      ? "Posted #" + data.post.seq + " (waiting targets: " + wakes.join(", ") + " — coordinator/worker wakes via t3_thread_send)."
      : "Posted #" + data.post.seq + " to board.";
    await poll();
  } catch (err) {
    el("postNote").textContent = "Error: " + err.message;
  } finally {
    el("sendBtn").disabled = false;
  }
});

el("body").addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
    ev.preventDefault();
    el("composer").requestSubmit();
  }
});

poll();
setInterval(() => { if (document.visibilityState === "visible") poll(); }, 1500);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") poll(); });
</script>
</body>
</html>
`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_POST_BYTES) {
        reject(new Error("request body too large (max 32KB)"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export function createPanelServer(swarmId, { stallMinutes = 10 } = {}) {
  // Validate swarm exists immediately so bad swarmId fails fast.
  readSwarmSnapshot(swarmId, { stallMinutes });
  const html = livePanelHtml(swarmId);

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("ok\n");
      return;
    }
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      try {
        const snap = readSwarmSnapshot(swarmId, { stallMinutes });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ state: snap.state, entries: snap.entries, stalled: snap.stalled }));
      } catch (err) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/post") {
      try {
        const payload = await readJsonBody(req);
        const body = typeof payload.body === "string" ? payload.body.trim() : "";
        if (!body) {
          res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "body is required" }));
          return;
        }
        const kind = typeof payload.kind === "string" ? payload.kind : "message";
        const { entry, targets } = postToBoard(swarmId, { from: "user", body, kind });
        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ post: entry, targets }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes("too large") ? 413 : 400;
        res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: msg }));
      }
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help" || a === "--json") {
      flags[a === "-h" ? "--help" : a] = true;
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) flags[a.slice(0, eq)] = a.slice(eq + 1);
      else {
        if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
        flags[a] = argv[++i];
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function cmdServe(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  const port = flags["--port"] !== undefined ? Number(flags["--port"]) : 0;
  const stallMinutes = flags["--minutes"] !== undefined ? Number(flags["--minutes"]) : 10;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --port "${flags["--port"]}"`);
  }

  // Stop any stale panel already running for this swarm.
  stopPanelProcess(dir);

  const server = createPanelServer(swarmId, { stallMinutes });
  const pidPath = path.join(dir, "panel.pid");
  const portPath = path.join(dir, "panel.port");

  const shutdown = () => {
    fs.rmSync(pidPath, { force: true });
    fs.rmSync(portPath, { force: true });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Strictly loopback 127.0.0.1 so the panel is never exposed on LAN.
  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : port;
    fs.writeFileSync(pidPath, `${process.pid}\n`, "utf8");
    fs.writeFileSync(portPath, `${boundPort}\n`, "utf8");
    if (flags["--json"]) {
      process.stdout.write(`${JSON.stringify({ swarmId, port: boundPort, url: `http://127.0.0.1:${boundPort}/`, pid: process.pid })}\n`);
    } else {
      process.stdout.write(`PORT=${boundPort}\nURL=http://127.0.0.1:${boundPort}/\nPID=${process.pid}\n`);
    }
  });
}

function cmdStop(swarmId, flags) {
  const dir = swarmDirOf(swarmId);
  const stopped = stopPanelProcess(dir);
  if (flags["--json"]) {
    process.stdout.write(`${JSON.stringify({ swarmId, stopped })}\n`);
  } else {
    process.stdout.write(stopped ? `Stopped panel for ${swarmId}\n` : `No running panel for ${swarmId}\n`);
  }
}

function cmdRender(swarmId, flags) {
  const tail = flags["--tail"] !== undefined ? Number(flags["--tail"]) : 14;
  const stallMinutes = flags["--minutes"] !== undefined ? Number(flags["--minutes"]) : 10;
  const snap = readSwarmSnapshot(swarmId, { stallMinutes });
  const html = renderStaticPanelHtml(snap, { tail });
  if (flags["--out"]) {
    const outPath = path.resolve(flags["--out"]);
    fs.writeFileSync(outPath, html, "utf8");
    process.stdout.write(`${outPath}\n`);
  } else {
    process.stdout.write(html);
  }
}

function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseFlags(argv);
  const [cmd, swarmId] = positional;
  if (!cmd || flags["--help"]) {
    process.stdout.write(`t3-swarm panel CLI (live preview server + inline html_render snapshot)

Usage:
  panel.mjs serve <swarmId> [--port 0] [--minutes 10] [--json]
  panel.mjs stop <swarmId> [--json]
  panel.mjs render <swarmId> [--out /tmp/swarm-panel.html] [--tail 14] [--minutes 10]
`);
    return;
  }
  if (!swarmId) throw new Error("swarmId is required");
  if (cmd === "serve") cmdServe(swarmId, flags);
  else if (cmd === "stop") cmdStop(swarmId, flags);
  else if (cmd === "render") cmdRender(swarmId, flags);
  else throw new Error(`unknown command "${cmd}"`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
