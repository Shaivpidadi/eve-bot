/**
 * Maps companion `browse` tool calls onto the connected Chrome MV3 extension
 * bridge (`companion/chrome-bridge.ts`). Remembers the last tab used per bridge
 * instance and checks the Mac allowlist before opening and after every step.
 */

export interface ChromeClient {
  connected(): boolean;
  send(op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
}

const CAP = 30_000;
const cap = (text: string) => (text.length > CAP ? `${text.slice(0, CAP)}\n… (${text.length - CAP} more characters)` : text);
const str = (args: Record<string, unknown>, key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
const asRecord = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

/** Last tab id used per Chrome bridge instance, so follow-up calls stay on the same tab. */
const lastTabs = new WeakMap<ChromeClient, number>();

interface SharedTab {
  readonly id: number;
  readonly url: string;
}

async function listSharedTabs(chrome: ChromeClient): Promise<SharedTab[]> {
  const res = asRecord(await chrome.send("tabs", {}));
  const raw = Array.isArray(res.tabs) ? res.tabs : [];
  return raw
    .map((item) => asRecord(item))
    .filter((item) => typeof item.id === "number" && Number.isInteger(item.id))
    .map((item) => ({ id: item.id as number, url: typeof item.url === "string" ? item.url : "" }));
}

async function resolveTab(chrome: ChromeClient, args: Record<string, unknown>): Promise<{ tabId: number; url?: string }> {
  if (typeof args.tab === "number" && Number.isInteger(args.tab) && args.tab > 0) {
    return { tabId: args.tab };
  }
  const remembered = lastTabs.get(chrome);
  if (remembered !== undefined) {
    return { tabId: remembered };
  }
  const tabs = await listSharedTabs(chrome);
  const first = tabs[0];
  if (first === undefined) {
    throw new Error('No shared Chrome tab in an "eve" tab group. Put a tab in a group named "eve" or open a URL first.');
  }
  return { tabId: first.id, url: first.url };
}

async function tabUrlOf(chrome: ChromeClient, tabId: number): Promise<string> {
  const tabs = await listSharedTabs(chrome);
  const found = tabs.find((tab) => tab.id === tabId);
  if (found === undefined || found.url === "") {
    throw new Error(`Could not read URL for shared Chrome tab ${tabId}.`);
  }
  return found.url;
}

export async function browseInChrome(
  chrome: ChromeClient,
  args: Record<string, unknown>,
  checkUrl: (url: string) => void,
  refuse: (reason: string) => never,
): Promise<Record<string, unknown>> {
  const action = str(args, "action");
  if (action === "open") {
    const targetUrl = str(args, "url");
    checkUrl(targetUrl);
    const opened = asRecord(await chrome.send("open", { url: targetUrl }));
    const tabId = typeof opened.tabId === "number" ? opened.tabId : typeof opened.id === "number" ? opened.id : null;
    if (tabId === null) throw new Error("Chrome did not return a tab id.");
    lastTabs.set(chrome, tabId);
    const openedUrl = typeof opened.url === "string" && opened.url !== "" ? opened.url : await tabUrlOf(chrome, tabId);
    checkUrl(openedUrl);
    const snap = asRecord(await chrome.send("snapshot", { tabId }));
    const finalUrl = typeof snap.url === "string" && snap.url !== "" ? snap.url : openedUrl;
    checkUrl(finalUrl);
    const page = typeof snap.text === "string" ? snap.text : JSON.stringify(snap.elements ?? snap);
    return { url: finalUrl, page: cap(page), via: "chrome", tab: tabId };
  }

  if (action !== "look" && action !== "read" && action !== "click" && action !== "fill" && action !== "press") {
    refuse(`"${action}" is not something the companion's browser does.`);
  }

  const picked = await resolveTab(chrome, args);
  const tabId = picked.tabId;

  let raw: unknown;
  try {
    if (action === "look") raw = await chrome.send("snapshot", { tabId });
    else if (action === "read") raw = await chrome.send("read", { tabId });
    else if (action === "click") raw = await chrome.send("click", { tabId, ref: str(args, "ref") });
    else if (action === "fill") raw = await chrome.send("fill", { tabId, ref: str(args, "ref"), text: str(args, "text") });
    else raw = await chrome.send("press", { tabId, key: str(args, "key") || str(args, "text") });
  } catch (error) {
    if (lastTabs.get(chrome) === tabId) lastTabs.delete(chrome);
    throw error;
  }

  lastTabs.set(chrome, tabId);
  const res = asRecord(raw);

  if (res.blocked === true) {
    const pageUrl = picked.url || (await tabUrlOf(chrome, tabId));
    checkUrl(pageUrl);
    return {
      url: pageUrl,
      blocked: true,
      method: typeof res.method === "string" ? res.method : "POST",
      target: typeof res.url === "string" ? res.url : "",
      note: "The page tried to send a request, and it was stopped before leaving Chrome. Ask the owner before retrying.",
    };
  }

  const url = (action === "look" || action === "read") && typeof res.url === "string" && res.url !== "" ? res.url : await tabUrlOf(chrome, tabId);
  checkUrl(url);

  let page: string;
  if (action === "look") page = typeof res.text === "string" ? res.text : JSON.stringify(res.elements ?? res);
  else if (action === "read") page = typeof res.text === "string" ? res.text : "";
  else if (action === "click") page = `clicked ${str(args, "ref")}`;
  else if (action === "fill") page = `filled ${str(args, "ref")}`;
  else page = `pressed ${str(args, "key") || str(args, "text")}`;

  return { url, page: cap(page), via: "chrome", tab: tabId };
}
