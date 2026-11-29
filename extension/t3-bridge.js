// T3 Code ACP MCP bridge using the documented `T3_ACP_MCP_NODE` / `acp-mcp-call` interface.
// Lets the Pi extension invoke T3 Code native orchestration tools programmatically
// (orchestrator_capabilities, delegate_task, t3_thread_send, task_cancel, t3_thread_read, preview_open).

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 60_000;

function extractMcpPayload(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return {};
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { text: trimmed };
  }
  if (parsed?.isError) {
    const msg =
      parsed?.structuredContent?.error ||
      parsed?.content?.find((c) => c?.type === "text")?.text ||
      trimmed;
    throw new Error(String(msg));
  }
  if (parsed?.structuredContent && typeof parsed.structuredContent === "object") {
    return parsed.structuredContent;
  }
  const textPart = Array.isArray(parsed?.content)
    ? parsed.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text
    : null;
  if (textPart) {
    try {
      return JSON.parse(textPart);
    } catch {
      return { text: textPart };
    }
  }
  return parsed;
}

export async function invokeT3Mcp(toolName, args = {}, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const nodeBin = env.T3_ACP_MCP_NODE;
  if (!nodeBin) {
    throw new Error(
      `T3_ACP_MCP_NODE is not set; T3 Code orchestration tool "${toolName}" requires running inside T3 Code.`,
    );
  }
  const entrypoint = env.T3_ACP_MCP_ENTRYPOINT;
  const cliArgs = [
    ...(entrypoint ? [entrypoint] : []),
    "acp-mcp-call",
    toolName,
    JSON.stringify(args ?? {}),
  ];
  const { stdout } = await execFileAsync(nodeBin, cliArgs, {
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return extractMcpPayload(stdout);
}

export function createT3Bridge({ invoke = invokeT3Mcp, env = process.env } = {}) {
  let cachedCapabilities = null;

  return {
    getCurrentThreadId() {
      return env.T3CODE_THREAD_ID || "";
    },

    isAvailable() {
      return Boolean(env.T3_ACP_MCP_NODE) || invoke !== invokeT3Mcp;
    },

    async getCapabilities({ refresh = false } = {}) {
      if (cachedCapabilities && !refresh) return cachedCapabilities;
      const res = await invoke("orchestrator_capabilities", {}, { env });
      cachedCapabilities = res;
      return res;
    },

    async delegateTask({ task, title, role, isolation = "shared", target, mode = "async", runtimeMode, interactionMode }) {
      const payload = {
        task,
        mode,
        isolation,
        clientRequestId: `swarm-${crypto.randomUUID()}`,
      };
      if (title) payload.title = title;
      if (role) payload.role = role;
      if (target && Object.keys(target).length > 0) payload.target = target;
      if (runtimeMode) payload.runtimeMode = runtimeMode;
      if (interactionMode) payload.interactionMode = interactionMode;
      const res = await invoke("delegate_task", payload, { env });
      return {
        taskId: String(res.taskId || res.id || ""),
        childThreadId: String(res.childThreadId || res.threadId || ""),
        link: typeof res.link === "string" ? res.link : "",
        raw: res,
      };
    },

    async sendThread(threadId, message, { mode = "auto", freshContext = false } = {}) {
      const payload = {
        threadId,
        message,
        mode,
        clientRequestId: `swarm-wake-${crypto.randomUUID()}`,
      };
      if (freshContext) payload.freshContext = true;
      const res = await invoke("t3_thread_send", payload, { env });
      return {
        taskId: String(res.taskId || ""),
        threadId: String(res.threadId || threadId),
        link: typeof res.link === "string" ? res.link : "",
        raw: res,
      };
    },

    async cancelTask(taskId, reason = "Killed from swarm") {
      return invoke(
        "task_cancel",
        { taskId, reason, clientRequestId: `swarm-cancel-${crypto.randomUUID()}` },
        { env },
      );
    },

    async readThread(threadId, { limit = 10, view = "messages" } = {}) {
      return invoke("t3_thread_read", { threadId, limit, view }, { env });
    },

    async openPreviewPort(port) {
      return invoke(
        "preview_open",
        { target: { kind: "environment-port", port }, open: true },
        { env },
      );
    },
  };
}
