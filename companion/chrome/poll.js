import { executeCommand } from "./commands.js";

/**
 * Long-poll loop against http://127.0.0.1:<port>/next and 30 s keep-alive alarm.
 */

export const DEFAULT_PORT = 4276;
export const KEEPALIVE_ALARM = "eve-poll-keepalive";
const POLL_TIMEOUT_MS = 25_000;

let pollRunId = 0;
let pollRunning = false;
let activePollController = null;
let statusState = {
  state: "unconfigured",
  lastSeenAt: null,
  lastError: null,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function loadConfig() {
  const stored = await chrome.storage.local.get({ port: DEFAULT_PORT, token: "", enabled: true });
  const port = Number(stored.port);
  return {
    port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_PORT,
    token: typeof stored.token === "string" ? stored.token.trim() : "",
    enabled: stored.enabled !== false,
  };
}

export function getStatusState() {
  return statusState;
}

function setStatus(state, lastError = null) {
  statusState = {
    state,
    lastSeenAt: state === "connected" ? Date.now() : statusState.lastSeenAt,
    lastError,
  };
}

async function postResult(baseUrl, token, id, body) {
  try {
    await fetch(`${baseUrl}/result/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-eve-token": token,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.warn("[eve-chrome] failed to post result:", err);
  }
}

async function pollLoop(runId) {
  pollRunning = true;
  let backoffMs = 1_000;

  try {
    while (runId === pollRunId) {
      const cfg = await loadConfig();
      if (!cfg.enabled) {
        setStatus("paused", null);
        return;
      }
      if (!cfg.token) {
        setStatus("unconfigured", "Paste the bridge token to connect.");
        return;
      }

      const baseUrl = `http://127.0.0.1:${cfg.port}`;
      const controller = new AbortController();
      activePollController = controller;
      const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);

      try {
        const response = await fetch(`${baseUrl}/next`, {
          method: "GET",
          headers: { "x-eve-token": cfg.token },
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (runId !== pollRunId) return;

        if (response.status === 401) {
          setStatus("auth_error", "Token rejected by companion.");
          await sleep(5_000);
          continue;
        }
        if (!response.ok) {
          setStatus("disconnected", `HTTP ${response.status}`);
          await sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 5_000);
          continue;
        }

        const data = await response.json();
        setStatus("connected", null);
        backoffMs = 1_000;

        const commands = Array.isArray(data && data.commands) ? data.commands : [];
        for (const cmd of commands) {
          if (!cmd || typeof cmd.id !== "string") continue;
          let payload;
          try {
            payload = { ok: true, result: await executeCommand(cmd.op, cmd.args) };
          } catch (error) {
            payload = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          await postResult(baseUrl, cfg.token, cmd.id, payload);
        }
      } catch (error) {
        clearTimeout(timer);
        if (runId !== pollRunId) return;
        setStatus("disconnected", error instanceof Error ? error.message : String(error));
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 5_000);
      } finally {
        if (activePollController === controller) activePollController = null;
      }
    }
  } finally {
    if (runId === pollRunId) pollRunning = false;
  }
}

export function restartPolling() {
  pollRunId += 1;
  if (activePollController) {
    try {
      activePollController.abort();
    } catch {
      // Ignore abort errors.
    }
    activePollController = null;
  }
  void pollLoop(pollRunId);
}

export function ensurePolling() {
  if (!pollRunning) restartPolling();
}

export async function ensureAlarm() {
  const existing = await chrome.alarms.get(KEEPALIVE_ALARM);
  if (!existing) {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  }
}
