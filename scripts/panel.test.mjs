import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BOARD = path.join(__dirname, "board.mjs");
const PANEL = path.join(__dirname, "panel.mjs");

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t3-swarm-panel-test-"));
}

function runScript(script, root, args) {
  return execFileSync(process.execPath, [script, ...args], {
    env: { ...process.env, T3_SWARM_ROOT: root },
    encoding: "utf8",
  });
}

function startPanelProcess(root, swarmId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PANEL, "serve", swarmId, "--port", "0", "--json"], {
      env: { ...process.env, T3_SWARM_ROOT: root },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`panel startup timeout; stderr=${err}`));
    }, 5000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      const nl = out.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        resolve({ child, info: JSON.parse(out.slice(0, nl)) });
      }
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (!out.includes("\n")) reject(new Error(`panel exited early (${code}): ${err}`));
    });
  });
}

test("panel serve serves live HTML + /api/state + /api/post and cleanup stops it cleanly", async () => {
  const root = makeRoot();
  let child;
  try {
    runScript(BOARD, root, ["init", "--id", "live-1", "--title", "Live Swarm", "--goal", "Build panel"]);
    runScript(BOARD, root, [
      "register",
      "live-1",
      "--name",
      "worker-1",
      "--role",
      "implementation",
      "--isolation",
      "worktree",
      "--thread-id",
      "thr_1",
      "--task-id",
      "tsk_1",
      "--brief",
      "Implement backend",
    ]);
    runScript(BOARD, root, ["state", "live-1", "worker-1", "waiting", "--branch", "swarm/worker-1"]);

    const started = await startPanelProcess(root, "live-1");
    child = started.child;
    const base = started.info.url.replace(/\/$/, "");

    // GET /
    const pageRes = await fetch(`${base}/`);
    assert.equal(pageRes.status, 200);
    const pageHtml = await pageRes.text();
    assert.match(pageHtml, /Swarm Panel — live-1/);

    // GET /api/state
    const stateRes = await fetch(`${base}/api/state`);
    assert.equal(stateRes.status, 200);
    const snap = await stateRes.json();
    assert.equal(snap.state.swarmId, "live-1");
    assert.equal(snap.state.roster["worker-1"].branch, "swarm/worker-1");
    assert.equal(snap.entries.length, 2);

    // POST /api/post rejects empty body
    const badRes = await fetch(`${base}/api/post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "   " }),
    });
    assert.equal(badRes.status, 400);

    // POST /api/post appends safely and resolves @mention wakeup
    const postRes = await fetch(`${base}/api/post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "@worker-1 please keep API backward compatible" }),
    });
    assert.equal(postRes.status, 201);
    const posted = await postRes.json();
    assert.equal(posted.post.from, "user");
    assert.equal(posted.targets[0].name, "worker-1");
    assert.equal(posted.targets[0].action, "wake");

    // board.mjs cleanup terminates the panel process automatically
    const exitPromise = new Promise((res) => child.once("exit", res));
    const cleaned = JSON.parse(runScript(BOARD, root, ["cleanup", "live-1", "--json"]));
    assert.equal(cleaned.removed, true);
    assert.equal(cleaned.panelStopped, true);
    await exitPromise;
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("panel render outputs T3 html_render-compliant HTML and escapes XSS", () => {
  const root = makeRoot();
  try {
    runScript(BOARD, root, [
      "init",
      "--id",
      "xss-1",
      "--title",
      `<script>alert("t")</script>`,
      "--goal",
      `Test <img src=x onerror=alert(1)>`,
    ]);
    runScript(BOARD, root, [
      "register",
      "xss-1",
      "--name",
      "alice",
      "--role",
      "research",
      "--thread-id",
      "thr_a",
      "--task-id",
      "tsk_a",
      "--brief",
      "Check @coordinator <b>bold</b>",
    ]);

    const outFile = path.join(root, "summary.html");
    runScript(PANEL, root, ["render", "xss-1", "--out", outFile]);
    const html = fs.readFileSync(outFile, "utf8");

    // Escaped properly (zero raw script/img/b injection)
    assert.doesNotMatch(html, /<script>/i);
    assert.doesNotMatch(html, /<img /i);
    assert.match(html, /&lt;script&gt;alert\(&quot;t&quot;\)&lt;\/script&gt;/);
    // Uses T3 theme vars and avoids forbidden vh / height: 100%
    assert.match(html, /var\(--card\)/);
    assert.doesNotMatch(html, /100vh|height:\s*100%/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
