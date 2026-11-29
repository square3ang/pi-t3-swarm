import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { extractMentions, validateWorkerName } from "./board.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BOARD = path.join(__dirname, "board.mjs");

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t3-swarm-test-"));
}

function runBoard(root, args, { input } = {}) {
  return execFileSync(process.execPath, [BOARD, ...args], {
    env: { ...process.env, T3_SWARM_ROOT: root },
    encoding: "utf8",
    input,
  });
}

function runBoardFail(root, args) {
  let err;
  try {
    runBoard(root, args);
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected failure for args: ${args.join(" ")}`);
  return err.stderr || err.message;
}

test("extractMentions parses handles cleanly and ignores emails", () => {
  assert.deepEqual(
    extractMentions("Ask @backend. Also ping @ui-1, @all and foo@bar.com and @baz.com!", "frontend"),
    ["backend", "ui-1", "all"],
  );
  // Excludes sender and deduplicates
  assert.deepEqual(extractMentions("@alice @bob @bob @ALICE", "alice"), ["bob"]);
  // Handles non-ASCII suffixes cleanly
  assert.deepEqual(extractMentions("@backend한테 확인 요청", "coordinator"), ["backend"]);
});

test("validateWorkerName enforces AGY roster naming rules", () => {
  assert.equal(validateWorkerName("backend-1"), "backend-1");
  assert.equal(validateWorkerName("qa_verifier"), "qa_verifier");
  for (const bad of ["all", "coordinator", "coordinator-1", "Upper", "-dash", "a".repeat(25), ""]) {
    assert.throws(() => validateWorkerName(bad));
  }
});

test("full lifecycle: init, register, @mention wakeup, helper ownership, kill, cleanup", () => {
  const root = makeRoot();
  try {
    const init = JSON.parse(
      runBoard(root, ["init", "--id", "demo-1", "--title", "Demo", "--goal", "Ship auth", "--json"]),
    );
    assert.equal(init.swarmId, "demo-1");

    // Register two workers (alice can spawn helpers, bob cannot)
    runBoard(root, [
      "register",
      "demo-1",
      "--name",
      "alice",
      "--role",
      "implementation",
      "--isolation",
      "worktree",
      "--thread-id",
      "thr_alice",
      "--task-id",
      "tsk_alice_1",
      "--allow-helpers",
      "--brief",
      "Own backend auth routes",
    ]);
    runBoard(root, [
      "register",
      "demo-1",
      "--name",
      "bob",
      "--role",
      "implementation",
      "--isolation",
      "worktree",
      "--thread-id",
      "thr_bob",
      "--task-id",
      "tsk_bob_1",
      "--brief",
      "Own frontend login UI",
    ]);

    // Alice spawns a helper
    runBoard(root, [
      "register",
      "demo-1",
      "--name",
      "alice-test",
      "--owner",
      "alice",
      "--role",
      "test",
      "--isolation",
      "shared",
      "--thread-id",
      "thr_helper",
      "--task-id",
      "tsk_helper_1",
      "--brief",
      "Write auth unit tests",
    ]);

    // Bob cannot spawn a helper (no --allow-helpers)
    const noPerm = runBoardFail(root, [
      "register",
      "demo-1",
      "--name",
      "bob-h",
      "--owner",
      "bob",
      "--role",
      "test",
      "--thread-id",
      "thr_x",
      "--task-id",
      "tsk_x",
    ]);
    assert.match(noPerm, /helper permission/);

    // Bob finishes turn and sleeps (waiting)
    runBoard(root, ["state", "demo-1", "bob", "waiting", "--branch", "swarm/bob"]);

    // Alice posts mentioning @bob (waiting), @alice-test (working), and @all
    const posted = JSON.parse(
      runBoard(root, [
        "post",
        "demo-1",
        "--from",
        "alice",
        "--body",
        "@bob API ready on /v2/login; @alice-test please add coverage; @coordinator FYI",
        "--json",
      ]),
    );
    assert.equal(posted.post.seq, 5);
    const byName = Object.fromEntries(posted.targets.map((t) => [t.name, t]));
    assert.equal(byName.bob.action, "wake");
    assert.equal(byName.bob.threadId, "thr_bob");
    assert.equal(byName["alice-test"].action, "busy");
    assert.equal(byName.coordinator.action, "coordinator_auto");

    // Read filtering with --since and --mentions
    const forBob = JSON.parse(runBoard(root, ["read", "demo-1", "--since", "4", "--mentions", "bob", "--json"]));
    assert.equal(forBob.entries.length, 1);
    assert.equal(forBob.entries[0].from, "alice");

    // Ownership enforcement on kill: bob cannot kill alice-test; alice can
    const denied = runBoardFail(root, ["state", "demo-1", "alice-test", "killed", "--by", "bob"]);
    assert.match(denied, /permission denied/);

    runBoard(root, ["state", "demo-1", "alice-test", "killed", "--by", "alice"]);

    // Killed member cannot be revived
    const reviveErr = runBoardFail(root, ["state", "demo-1", "alice-test", "working"]);
    assert.match(reviveErr, /cannot be revived/);

    // Mentioning @all skips killed alice-test and sender
    const allPost = JSON.parse(
      runBoard(root, ["post", "demo-1", "--from", "coordinator", "--body", "@all sync check", "--json"]),
    );
    assert.deepEqual(
      allPost.targets.map((t) => t.name).sort(),
      ["alice", "bob"],
    );

    // Cleanup removes dir; path traversal rejected
    const badId = runBoardFail(root, ["cleanup", "../outside"]);
    assert.match(badId, /invalid swarmId/);

    runBoard(root, ["cleanup", "demo-1"]);
    assert.equal(fs.existsSync(path.join(root, "demo-1")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stalled detects both idle working members and all-waiting swarm stall", () => {
  const root = makeRoot();
  try {
    runBoard(root, ["init", "--id", "stall-1", "--goal", "Check stall"]);
    runBoard(root, [
      "register",
      "stall-1",
      "--name",
      "worker-a",
      "--role",
      "research",
      "--thread-id",
      "thr_a",
      "--task-id",
      "tsk_a",
    ]);

    // Working member stalled when threshold is 0 minutes
    const report1 = JSON.parse(runBoard(root, ["stalled", "stall-1", "--minutes", "0", "--json"]));
    assert.equal(report1.stalled, true);
    assert.equal(report1.workingStalled.length, 1);
    assert.equal(report1.workingStalled[0].name, "worker-a");
    assert.equal(report1.allWaitingStalled, false);

    // Move worker-a to waiting -> triggers allWaitingStalled at 0 minutes
    runBoard(root, ["state", "stall-1", "worker-a", "waiting"]);
    const report2 = JSON.parse(runBoard(root, ["stalled", "stall-1", "--minutes", "0", "--json"]));
    assert.equal(report2.stalled, true);
    assert.equal(report2.workingStalled.length, 0);
    assert.equal(report2.allWaitingStalled, true);

    // With 60m threshold, nothing is stalled
    const report3 = JSON.parse(runBoard(root, ["stalled", "stall-1", "--minutes", "60", "--json"]));
    assert.equal(report3.stalled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent posts under lock preserve monotonic sequence with zero lost entries", async () => {
  const root = makeRoot();
  try {
    runBoard(root, ["init", "--id", "race-1", "--goal", "Concurrency test"]);
    const count = 8;
    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        execFileAsync(
          process.execPath,
          [BOARD, "post", "race-1", "--from", "coordinator", "--body", `- item ${i}`],
          { env: { ...process.env, T3_SWARM_ROOT: root } },
        ),
      ),
    );
    const read = JSON.parse(runBoard(root, ["read", "race-1", "--json"]));
    // #1 is init post + 8 concurrent posts = 9 total
    assert.equal(read.entries.length, count + 1);
    assert.deepEqual(
      read.entries.map((e) => e.seq),
      Array.from({ length: count + 1 }, (_, i) => i + 1),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
