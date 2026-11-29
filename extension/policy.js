// Role, ownership, and concurrency policy guards (adapted from opencode-swarm/src/policy.ts).

export const DEFAULT_MAX_WORKERS = 6;
export const DEFAULT_MAX_SHARDS_PER_ADD = 8;
export const MAX_AUTO_VERIFIER_SPAWNS = 3;
export const POST_RATE_LIMIT_PER_MINUTE = 60;

const VALID_ROLES = new Set(["worker", "verifier", "monitor", "narrator"]);
const VALID_WORKSPACES = new Set(["inherit", "share", "branch"]);

export function validateAddRequest({ state, caller, role = "worker", workspace = "inherit", count = 1, maxWorkers = DEFAULT_MAX_WORKERS, maxShards = DEFAULT_MAX_SHARDS_PER_ADD }) {
  if (!VALID_ROLES.has(role)) {
    return { ok: false, error: `Invalid role "${role}". Expected: worker | verifier | monitor | narrator.` };
  }
  if (!VALID_WORKSPACES.has(workspace)) {
    return { ok: false, error: `Invalid workspace "${workspace}". Expected: inherit | share | branch.` };
  }
  if (count < 1 || count > maxShards) {
    return { ok: false, error: `Shard count ${count} exceeds maxShardsPerAdd (${maxShards}). Batch into smaller groups.` };
  }

  // Only coordinator or depth-1 workers may spawn helpers.
  if (caller.role !== "coordinator") {
    if (caller.role !== "worker") {
      return { ok: false, error: `Role "${caller.role}" cannot spawn workers.` };
    }
    if (!caller.allowHelpers) {
      return { ok: false, error: `@${caller.name} does not have helper permission.` };
    }
    if (caller.owner !== "coordinator") {
      return { ok: false, error: `Helper @${caller.name} cannot spawn nested sub-helpers (max helper depth is 1).` };
    }
    if (role !== "worker" && role !== "verifier") {
      return { ok: false, error: `Workers may only spawn helper workers or verifiers, not "${role}".` };
    }
  }

  const liveWorkers = Object.values(state.roster).filter(
    (m) => m.state !== "killed" && m.role !== "coordinator" && m.role !== "monitor" && m.role !== "narrator",
  ).length;
  const isRoleWorker = role === "monitor" || role === "narrator";
  if (!isRoleWorker && liveWorkers + count > maxWorkers) {
    return {
      ok: false,
      error: `Live worker cap (${maxWorkers}) exceeded: currently ${liveWorkers}, adding ${count}. Kill finished workers or regroup units.`,
    };
  }

  return { ok: true };
}

export function validateKillRequest({ state, caller, targetName }) {
  const key = String(targetName || "").toLowerCase();
  const target = state.roster[key];
  if (!target) return { ok: false, error: `Unknown worker "${targetName}".` };
  if (target.role === "coordinator") return { ok: false, error: "Cannot kill @coordinator." };
  if (target.state === "killed") return { ok: false, error: `@${key} is already killed.` };
  if (caller.role !== "coordinator" && target.owner !== caller.name) {
    return {
      ok: false,
      error: `Permission denied: @${caller.name} may only kill helpers it added (owner of @${key} is @${target.owner}).`,
    };
  }
  return { ok: true, target };
}

export function validatePostPermission({ caller }) {
  if (!caller) return { ok: false, error: "Unknown swarm member." };
  if (caller.state === "killed") return { ok: false, error: `@${caller.name} is killed and cannot post.` };
  if (caller.role === "narrator") {
    return { ok: false, error: "Narrator members never call post_message; read the board via read_board instead." };
  }
  return { ok: true };
}

export function findGlobConflicts(state, callerName, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return [];
  const clean = globs.map((g) => String(g).trim()).filter(Boolean);
  const conflicts = [];
  for (const m of Object.values(state.roster)) {
    if (m.name === callerName || m.state === "killed" || m.role === "coordinator") continue;
    if (m.isolation === "worktree") continue; // Isolated worktrees don't conflict in working dir.
    for (const g of clean) {
      if ((m.ownedGlobs || []).includes(g)) {
        conflicts.push({ glob: g, owner: m.name });
      }
    }
  }
  return conflicts;
}

export function resolveT3Isolation(role, workspace) {
  // Read-only roles always share the parent checkout.
  if (role === "verifier" || role === "monitor" || role === "narrator") return "shared";
  return workspace === "share" || workspace === "branch" ? "worktree" : "shared";
}

export function resolveT3Role(role) {
  if (role === "verifier") return "review";
  if (role === "monitor" || role === "narrator") return "research";
  return "implementation";
}
