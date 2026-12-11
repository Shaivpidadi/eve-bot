/**
 * eve Chrome Bridge — MV3 service worker entry point.
 * Wires extension lifecycle events, popup messages, and the long-poll loop.
 */

import { ensureAlarm, ensurePolling, getStatusState, KEEPALIVE_ALARM, loadConfig, restartPolling } from "./poll.js";
import { getSharedTabs, tabSnapshots } from "./tabs.js";

chrome.runtime.onInstalled.addListener(() => {
  void ensureAlarm();
  restartPolling();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureAlarm();
  restartPolling();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) ensurePolling();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.port || changes.token || changes.enabled)) {
    restartPolling();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabSnapshots.delete(tabId);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "getStatus") {
    Promise.all([loadConfig(), getSharedTabs()])
      .then(([cfg, tabs]) => {
        sendResponse({
          config: { port: cfg.port, hasToken: cfg.token.length > 0, enabled: cfg.enabled },
          status: getStatusState(),
          tabs: tabs.map((t) => ({ id: t.id, title: t.title || "", url: t.url || "" })),
        });
      })
      .catch((err) => sendResponse({ error: String(err) }));
    return true;
  }
  if (message.type === "reconnect") {
    void ensureAlarm();
    restartPolling();
    sendResponse({ ok: true });
    return false;
  }
});

void ensureAlarm();
ensurePolling();
