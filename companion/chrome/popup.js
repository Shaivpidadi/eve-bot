"use strict";

const DEFAULT_PORT = 4276;

const badgeEl = document.getElementById("badge");
const formEl = document.getElementById("form");
const portEl = document.getElementById("port");
const tokenEl = document.getElementById("token");
const toggleEl = document.getElementById("toggle");
const errorEl = document.getElementById("error");
const tabsTitleEl = document.getElementById("tabs-title");
const tabsEl = document.getElementById("tabs");
const tabsEmptyEl = document.getElementById("tabs-empty");

let currentEnabled = true;

const LABELS = {
  connected: "Connected",
  disconnected: "Disconnected",
  auth_error: "Wrong token",
  unconfigured: "Not set up",
  paused: "Paused",
};

function renderStatus(data) {
  if (!data || data.error) return;
  const state = (data.status && data.status.state) || "unconfigured";
  badgeEl.textContent = LABELS[state] || state;
  badgeEl.className = `badge ${state}`;

  currentEnabled = !data.config || data.config.enabled !== false;
  toggleEl.textContent = currentEnabled ? "Pause" : "Resume";

  const err = data.status && data.status.lastError;
  if (err && state !== "connected") {
    errorEl.textContent = err;
    errorEl.hidden = false;
  } else {
    errorEl.hidden = true;
  }

  const tabs = Array.isArray(data.tabs) ? data.tabs : [];
  tabsTitleEl.textContent = `Shared tabs (${tabs.length})`;
  tabsEl.textContent = "";
  tabsEmptyEl.hidden = tabs.length > 0;
  for (const tab of tabs) {
    const li = document.createElement("li");
    li.textContent = tab.title || tab.url || `Tab ${tab.id}`;
    li.title = tab.url || "";
    tabsEl.appendChild(li);
  }
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: "getStatus" }).catch(() => null);
  renderStatus(res);
}

async function init() {
  const stored = await chrome.storage.local.get({ port: DEFAULT_PORT, token: "", enabled: true });
  portEl.value = String(stored.port || DEFAULT_PORT);
  tokenEl.value = typeof stored.token === "string" ? stored.token : "";
  currentEnabled = stored.enabled !== false;
  toggleEl.textContent = currentEnabled ? "Pause" : "Resume";
  await refresh();
}

formEl.addEventListener("submit", async (event) => {
  event.preventDefault();
  const port = Number(portEl.value);
  const token = tokenEl.value.trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errorEl.textContent = "Port must be between 1 and 65535.";
    errorEl.hidden = false;
    return;
  }
  await chrome.storage.local.set({ port, token, enabled: true });
  await chrome.runtime.sendMessage({ type: "reconnect" }).catch(() => null);
  setTimeout(() => void refresh(), 250);
});

toggleEl.addEventListener("click", async () => {
  currentEnabled = !currentEnabled;
  await chrome.storage.local.set({ enabled: currentEnabled });
  await chrome.runtime.sendMessage({ type: "reconnect" }).catch(() => null);
  setTimeout(() => void refresh(), 200);
});

void init();
setInterval(() => void refresh(), 2_000);
