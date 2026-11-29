// Automatic @mention / @all / @#channel wake controller (adapted from opencode-swarm/src/wake.ts)
// powered by T3 Code's `t3_thread_send` via `t3-bridge.js`.

import { ALL, MAIN, channelOf, effectiveChannels } from "../scripts/channels.mjs";
import { advanceReadCursor, readPosts, updateMember } from "./store.js";

export function resolveWakeTargets(state, post) {
  const sender = String(post.agent || "").toLowerCase();
  const postChan = channelOf(post);
  const directSet = new Set((post.mentions || []).map((x) => String(x).toLowerCase()));
  const chanMentions = new Set((post.channel_mentions || []).map((x) => String(x).toLowerCase()));
  const isAll = Boolean(post.all);

  const targets = [];
  for (const m of Object.values(state.roster)) {
    if (m.name === sender) continue;
    if (m.state === "killed") continue;
    if (m.role === "coordinator") continue; // Coordinator wakes via T3 child completion, never spam chat.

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

export function createWakeController({ t3Bridge }) {
  async function wakeMember(swarmId, member, triggerPost) {
    if (member.state === "killed" || member.role === "coordinator") {
      return { name: member.name, status: "skipped", reason: member.role === "coordinator" ? "coordinator_auto" : "killed" };
    }

    // T3 Code rule: every independent review or re-check is a NEW delegate_task, never t3_thread_send.
    if (member.role === "verifier") {
      return {
        name: member.name,
        status: "needs_fresh_verifier",
        reason: "T3 Code requires fresh delegate_task for independent reviews/re-checks; spawn a new verifier via swarm{action:'add', role:'verifier'}.",
      };
    }

    if (member.state === "working") {
      return { name: member.name, status: "busy", threadId: member.threadId };
    }

    const effectiveWakeSeq = Math.max(Number(member.lastReadSeq) || 0, Number(member.lastWakeSeq) || 0);
    if (effectiveWakeSeq >= triggerPost.seq) {
      return { name: member.name, status: "already_delivered", seq: effectiveWakeSeq };
    }

    if (!member.threadId) {
      return { name: member.name, status: "no_thread", reason: "missing childThreadId" };
    }

    // Channel-isolated unread feed (no cross-channel leaks).
    const { entries: posts } = readPosts(swarmId, {
      viewerName: member.name,
      since: effectiveWakeSeq,
      tail: 25,
      advanceCursor: false,
    });
    if (posts.length === 0) {
      return { name: member.name, status: "no_visible_posts" };
    }

    const lastSeq = posts[posts.length - 1].seq;
    const feed = posts
      .map((p) => `[#${p.seq} #${channelOf(p)}] @${p.agent}:\n${p.text}`)
      .join("\n\n");

    const promptText = [
      `[SWARM BOARD WAKE-UP for @${member.name} — Swarm ${swarmId}]`,
      `New board traffic:`,
      feed,
      ``,
      `Act on your assignment and report via \`post_message\`, then call \`swarm_wait\` when idle.`,
    ].join("\n");

    updateMember(swarmId, member.name, { state: "working", lastError: "" });
    try {
      const sent = await t3Bridge.sendThread(member.threadId, promptText, { mode: "auto" });
      updateMember(swarmId, member.name, {
        state: "working",
        ...(sent.taskId ? { taskId: sent.taskId } : {}),
        lastWakeSeq: lastSeq,
      });
      advanceReadCursor(swarmId, member.name, lastSeq);
      return { name: member.name, status: "woken", threadId: member.threadId, taskId: sent.taskId, throughSeq: lastSeq };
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
