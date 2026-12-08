// Automatic @mention / @all / @#channel wake controller (adapted from opencode-swarm/src/wake.ts)
// powered by T3 Code's `t3_thread_send` via `t3-bridge.js`.

import { ALL, MAIN, channelOf, effectiveChannels } from "../scripts/channels.mjs";
import { advanceReadCursor, readPosts, updateMember } from "./store.js";

export function resolveWakeTargets(state, post) {
  const sender = String(post.agent || "").toLowerCase();
  const postChan = channelOf(post);
  const directSet = new Set((post.mentions || []).map((x) => String(x).toLowerCase()));
  const chanMentions = new Set(
    (post.channel_mentions || [])
      .map((x) => String(x).toLowerCase())
      .filter((c) => state.channels?.[c] && !state.channels[c].archived),
  );
  const isAll = Boolean(post.all);

  const targets = [];
  for (const m of Object.values(state.roster)) {
    if (m.name === sender) continue;
    if (m.state === "killed") continue;
    // Coordinator wakes only on direct @coordinator mention (or explicit completion/monitor wake), never @all spam.
    if (m.role === "coordinator") {
      if (directSet.has("coordinator")) targets.push(m);
      continue;
    }

    const eff = effectiveChannels(m.role, m.channels, m.name);
    const seesChannel = postChan === MAIN || eff.includes(ALL) || eff.includes(postChan);
    if (!seesChannel) continue;

    const addressed =
      directSet.has(m.name) ||
      isAll ||
      [...chanMentions].some((c) => eff.includes(ALL) || eff.includes(c)) ||
      m.wakeMode === "any";

    if (addressed) targets.push(m);
  }
  return targets;
}

export function checkPendingWakePosts(swarmId, member, sinceSeq, mentionsOnly = true) {
  const { entries } = readPosts(swarmId, {
    viewerName: member.name,
    since: sinceSeq,
    mentionsOnly,
    advanceCursor: false,
    tail: 50,
  });
  return entries.filter((e) => !e.control && e.agent !== member.name);
}

export function createWakeController({ t3Bridge, onCoordinatorWake } = {}) {
  async function wakeMember(swarmId, member, triggerPost, { extraNote = "" } = {}) {
    if (member.state === "killed") {
      return { name: member.name, status: "skipped", reason: "killed" };
    }

    if (member.state === "working") {
      return { name: member.name, status: "busy", threadId: member.threadId };
    }

    const effectiveWakeSeq = Math.max(Number(member.lastReadSeq) || 0, Number(member.lastWakeSeq) || 0);
    if (triggerPost && effectiveWakeSeq >= triggerPost.seq) {
      return { name: member.name, status: "already_delivered", seq: effectiveWakeSeq };
    }

    const isLocalCoordinator =
      member.role === "coordinator" &&
      typeof onCoordinatorWake === "function" &&
      (!member.threadId || !t3Bridge?.getCurrentThreadId?.() || member.threadId === t3Bridge.getCurrentThreadId());
    if (!isLocalCoordinator && (!member.threadId || !t3Bridge?.isAvailable?.())) {
      return { name: member.name, status: "no_thread", reason: "missing threadId or T3 bridge unavailable" };
    }

    // Channel-isolated unread feed (no cross-channel leaks).
    const { entries: posts } = readPosts(swarmId, {
      viewerName: member.name,
      since: effectiveWakeSeq,
      tail: 25,
      advanceCursor: false,
    });
    if (posts.length === 0 && !extraNote) {
      return { name: member.name, status: "no_visible_posts" };
    }

    const lastSeq = posts.length > 0 ? posts[posts.length - 1].seq : triggerPost?.seq || effectiveWakeSeq;
    const feed = posts
      .map((p) => `[#${p.seq} #${channelOf(p)}] @${p.agent}:\n${p.text}`)
      .join("\n\n");

    const promptText = [
      `[SWARM BOARD WAKE-UP for @${member.name} — Swarm ${swarmId}]`,
      ...(feed ? [`New board traffic:`, feed] : []),
      ...(extraNote ? [``, extraNote] : []),
      ``,
      member.role === "coordinator"
        ? `Review the board via \`read_board\`, coordinate next steps, or call \`swarm{action:"complete"}\` once verified PASS.`
        : `Act on your assignment and report via \`post_message\`, then call \`swarm_wait\` when idle.`,
    ].join("\n");

    updateMember(swarmId, member.name, { state: "working", lastError: "" });
    try {
      let sent = {};
      if (isLocalCoordinator) {
        await onCoordinatorWake(promptText);
      } else {
        sent = await t3Bridge.sendThread(member.threadId, promptText, { mode: "auto" });
      }
      updateMember(swarmId, member.name, {
        state: "working",
        ...(sent?.taskId ? { taskId: sent.taskId } : {}),
        lastWakeSeq: lastSeq,
      });
      if (lastSeq > 0) advanceReadCursor(swarmId, member.name, lastSeq);
      return {
        name: member.name,
        status: "woken",
        threadId: member.threadId,
        taskId: sent?.taskId || "",
        throughSeq: lastSeq,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Roll back to waiting so the member is not stuck in `working` and coordinator can deliver.
      updateMember(swarmId, member.name, { state: "waiting", lastError: msg });
      return { name: member.name, status: "wake_failed", threadId: member.threadId, error: msg };
    }
  }

  async function notifyAfterPost(swarmId, state, post) {
    if (state.status !== "running") return [];
    const targets = resolveWakeTargets(state, post);
    const results = [];
    for (const target of targets) {
      results.push(await wakeMember(swarmId, target, post));
    }
    return results;
  }

  return { wakeMember, notifyAfterPost };
}
