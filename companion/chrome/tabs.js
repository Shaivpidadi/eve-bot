/**
 * Tab-group isolation and per-tab snapshot ref storage.
 * Only tabs in a Chrome tab group titled exactly "eve" (case-insensitive)
 * are visible or usable; every command re-checks membership via requireSharedTab.
 */

export const tabSnapshots = new Map();

export function isEveGroupTitle(title) {
  return typeof title === "string" && title.toLowerCase() === "eve";
}

export async function getEveGroups() {
  const groups = await chrome.tabGroups.query({});
  return groups.filter((g) => isEveGroupTitle(g.title));
}

export async function getSharedTabs() {
  const groups = await getEveGroups();
  if (groups.length === 0) return [];
  const groupIds = new Set(groups.map((g) => g.id));
  const tabs = await chrome.tabs.query({});
  return tabs.filter((t) => t.id !== undefined && groupIds.has(t.groupId));
}

export async function requireSharedTab(tabId) {
  if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId <= 0) {
    throw new Error("A valid numeric tabId is required.");
  }
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    tabSnapshots.delete(tabId);
    throw new Error(`Tab ${tabId} does not exist.`);
  }
  if (tab.groupId === undefined || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
    tabSnapshots.delete(tabId);
    throw new Error(`Tab ${tabId} is not in the "eve" tab group.`);
  }
  let group;
  try {
    group = await chrome.tabGroups.get(tab.groupId);
  } catch {
    tabSnapshots.delete(tabId);
    throw new Error(`Tab ${tabId} is not in the "eve" tab group.`);
  }
  if (!isEveGroupTitle(group.title)) {
    tabSnapshots.delete(tabId);
    throw new Error(`Tab ${tabId} is in group "${group.title || ""}", not "eve".`);
  }
  return tab;
}

export function requireInspectableUrl(tab) {
  const url = String(tab.url || "");
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`Cannot inspect non-web tab (${url || "no url"}).`);
  }
}

export function resolveRef(tabId, ref) {
  if (typeof ref !== "string" || ref.trim() === "") {
    throw new Error('A ref (for example "e1") is required.');
  }
  const map = tabSnapshots.get(tabId);
  if (!map) {
    throw new Error(`No snapshot for tab ${tabId}. Run snapshot first.`);
  }
  const backendNodeId = map.get(ref.trim());
  if (backendNodeId === undefined) {
    throw new Error(`Unknown or stale ref "${ref}" for tab ${tabId}. Run snapshot again.`);
  }
  return backendNodeId;
}

export async function waitForTabComplete(tabId, timeoutMs = 10_000) {
  const current = await chrome.tabs.get(tabId).catch(() => null);
  if (!current || current.status === "complete") return current;
  return new Promise((resolve) => {
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
      resolve(await chrome.tabs.get(tabId).catch(() => null));
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    const onRemoved = (id) => {
      if (id === tabId) finish();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    const timer = setTimeout(finish, timeoutMs);
  });
}
