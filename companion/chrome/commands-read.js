import { axProp, isInteractiveAxNode, withDebugger } from "./cdp.js";
import { getEveGroups, getSharedTabs, requireInspectableUrl, requireSharedTab, tabSnapshots, waitForTabComplete } from "./tabs.js";

const READ_CAP = 30_000;
const MAX_WAIT_MS = 10_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function handleTabs() {
  const tabs = await getSharedTabs();
  return {
    tabs: tabs.map((t) => ({
      id: t.id,
      title: t.title || "",
      url: t.url || "",
      active: t.active === true,
    })),
  };
}

export async function handleOpen(args) {
  const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("A valid http:// or https:// url is required.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Refused url with protocol "${parsed.protocol}"; only http and https are allowed.`);
  }

  const groups = await getEveGroups();
  const existingGroup = groups[0] || null;
  const created = await chrome.tabs.create({
    url: parsed.href,
    active: true,
    ...(existingGroup ? { windowId: existingGroup.windowId } : {}),
  });
  if (created.id === undefined) throw new Error("Chrome did not return a tab id.");

  if (existingGroup) {
    await chrome.tabs.group({ tabIds: [created.id], groupId: existingGroup.id });
  } else {
    const groupId = await chrome.tabs.group({ tabIds: [created.id] });
    await chrome.tabGroups.update(groupId, { title: "eve", color: "purple" });
  }

  await waitForTabComplete(created.id, MAX_WAIT_MS);
  const tab = await requireSharedTab(created.id);
  return { id: tab.id, tabId: tab.id, title: tab.title || "", url: tab.url || "" };
}

export async function handleRead(args) {
  const tab = await requireSharedTab(args.tabId);
  requireInspectableUrl(tab);
  const fullText = await withDebugger(tab.id, async (send) => {
    const res = await send("Runtime.evaluate", {
      expression: "document.body ? document.body.innerText : ''",
      returnByValue: true,
    });
    if (res && res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "Failed to read page text.");
    }
    return String((res && res.result && res.result.value) || "");
  });
  const truncated = fullText.length > READ_CAP;
  const text = truncated ? fullText.slice(0, READ_CAP) : fullText;
  return { tabId: tab.id, title: tab.title || "", url: tab.url || "", text, truncated };
}

export async function handleSnapshot(args) {
  const tab = await requireSharedTab(args.tabId);
  requireInspectableUrl(tab);
  const { elements, lines, refMap } = await withDebugger(tab.id, async (send) => {
    await send("Accessibility.enable");
    const tree = await send("Accessibility.getFullAXTree");
    const nodes = Array.isArray(tree && tree.nodes) ? tree.nodes : [];
    const nextRefMap = new Map();
    const outElements = [];
    const outLines = [];
    let counter = 0;

    for (const node of nodes) {
      if (!isInteractiveAxNode(node)) continue;
      counter += 1;
      const ref = `e${counter}`;
      nextRefMap.set(ref, node.backendDOMNodeId);

      const role = String((node.role && node.role.value) || "");
      const name = String((node.name && node.name.value) || "").replace(/\s+/g, " ").trim().slice(0, 200);
      const value = node.value && node.value.value !== undefined ? String(node.value.value).slice(0, 200) : undefined;
      const checked = axProp(node, "checked");
      const disabled = axProp(node, "disabled") === true ? true : undefined;

      const entry = {
        ref,
        role,
        name,
        ...(value !== undefined && value !== "" ? { value } : {}),
        ...(checked !== undefined ? { checked } : {}),
        ...(disabled ? { disabled: true } : {}),
      };
      outElements.push(entry);

      let line = `[${ref}] ${role}`;
      if (name) line += ` ${JSON.stringify(name)}`;
      if (entry.value) line += ` value=${JSON.stringify(entry.value)}`;
      if (entry.checked !== undefined) line += ` checked=${entry.checked}`;
      if (entry.disabled) line += " disabled";
      outLines.push(line);
    }
    return { elements: outElements, lines: outLines, refMap: nextRefMap };
  });

  tabSnapshots.set(tab.id, refMap);
  const rawText = lines.join("\n");
  const text = rawText.length > READ_CAP ? rawText.slice(0, READ_CAP) : rawText;
  return { tabId: tab.id, title: tab.title || "", url: tab.url || "", elements, text };
}

export async function handleScreenshot(args) {
  const tab = await requireSharedTab(args.tabId);
  await chrome.tabs.update(tab.id, { active: true });
  await sleep(120);
  const fresh = await requireSharedTab(tab.id);
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(fresh.windowId, { format: "jpeg", quality: 70 });
    const prefix = "data:image/jpeg;base64,";
    const base64 = dataUrl.startsWith(prefix) ? dataUrl.slice(prefix.length) : dataUrl;
    return { tabId: fresh.id, mimeType: "image/jpeg", base64 };
  } catch (err) {
    requireInspectableUrl(fresh);
    const shot = await withDebugger(fresh.id, (send) =>
      send("Page.captureScreenshot", { format: "jpeg", quality: 70 }),
    );
    if (!shot || typeof shot.data !== "string") throw err;
    return { tabId: fresh.id, mimeType: "image/jpeg", base64: shot.data };
  }
}

export async function handleWait(args) {
  const tab = await requireSharedTab(args.tabId);
  const rawMs = Number(args.ms);
  const ms = Number.isFinite(rawMs) ? Math.min(Math.max(rawMs, 0), MAX_WAIT_MS) : 1_000;
  const needle = typeof args.text === "string" && args.text.length > 0 ? args.text : null;
  const started = Date.now();

  if (needle === null) {
    await sleep(ms);
    await requireSharedTab(tab.id);
    return { tabId: tab.id, waitedMs: Date.now() - started };
  }

  requireInspectableUrl(tab);
  const deadline = started + ms;
  while (true) {
    await requireSharedTab(tab.id);
    const found = await withDebugger(tab.id, async (send) => {
      const res = await send("Runtime.evaluate", {
        expression: `(() => (document.body ? document.body.innerText : "").includes(${JSON.stringify(needle)}))()`,
        returnByValue: true,
      });
      return Boolean(res && res.result && res.result.value);
    });
    if (found) return { tabId: tab.id, found: true, waitedMs: Date.now() - started };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { tabId: tab.id, found: false, waitedMs: Date.now() - started };
    await sleep(Math.min(250, remaining));
  }
}
