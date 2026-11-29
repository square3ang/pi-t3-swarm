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

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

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

test("panel serve exposes authentic swarm_board assets, /api/swarm, /api/frame, and cleanup stops it", async () => {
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
    const shotPath = path.join(root, "live-1", "ui.png");
    fs.writeFileSync(shotPath, TINY_PNG);
    runScript(BOARD, root, [
      "post",
      "live-1",
      "--from",
      "worker-1",
      "--body",
      `@coordinator Done\nScreenshot: ${shotPath} | Dashboard view`,
    ]);
    runScript(BOARD, root, ["state", "live-1", "worker-1", "waiting", "--branch", "swarm/worker-1"]);

    const started = await startPanelProcess(root, "live-1");
    child = started.child;
    const base = started.info.url.replace(/\/$/, "");

    // Authentic swarm_board assets
    for (const [p, re] of [
      ["/", /swarm-board/],
      ["/preload.js", /window\.sidecar/],
      ["/app.js", /\/api\/swarm/],
      ["/hive.js", /SwarmHive/],
      ["/styles.css", /--background/],
      ["/narrator_bootstrap.js", /narrator/],
    ]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `expected 200 for ${p}`);
      assert.match(await r.text(), re);
    }

    // GET /api/swarm + etag
    const stateRes = await fetch(`${base}/api/swarm`);
    assert.equal(stateRes.status, 200);
    const snap = await stateRes.json();
    assert.equal(snap.swarm, "live-1");
    assert.equal(snap.title, "Live Swarm");
    assert.equal(snap.builtinOverview, true);
    assert.equal(snap.graphTab, true);
    assert.equal(snap.rawTab, true);
    assert.equal(snap.plan.goal, "Build panel");
    assert.equal(snap.members.length, 2);
    assert.equal(snap.edges.length, 2);
    assert.equal(snap.frames.length, 1);

    const sameRes = await fetch(`${base}/api/swarm?etag=${encodeURIComponent(snap.etag)}`);
    assert.equal((await sameRes.json()).unchanged, true);

    // /api/frame allows listed screenshot and rejects arbitrary paths
    const imgRes = await fetch(`${base}/api/frame?path=${encodeURIComponent(shotPath)}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    const badImg = await fetch(`${base}/api/frame?path=${encodeURIComponent("/etc/passwd")}`);
    assert.equal(badImg.status, 404);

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

    assert.doesNotMatch(html, /<script>/i);
    assert.doesNotMatch(html, /<img /i);
    assert.match(html, /&lt;script&gt;alert\(&quot;t&quot;\)&lt;\/script&gt;/);
    assert.match(html, /var\(--card\)/);
    assert.doesNotMatch(html, /100vh|height:\s*100%/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
