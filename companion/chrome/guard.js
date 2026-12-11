/**
 * CDP Fetch write guard around click and press Enter (1.2 s window).
 * Analytics host list and verdict rules mirror agent/lib/computer/netguard.ts.
 */

export const GUARD_WINDOW_MS = 1_200;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const QUIET_RESOURCE_TYPES = new Set(["Ping", "CSPViolationReport"]);

const ANALYTICS_HOSTS = [
  "google-analytics.com", "analytics.google.com", "googletagmanager.com", "doubleclick.net", "googlesyndication.com",
  "segment.io", "segment.com", "amplitude.com", "mixpanel.com", "heapanalytics.com", "heap.io", "hotjar.com", "hotjar.io",
  "sentry.io", "ingest.sentry.io", "datadoghq.com", "datadoghq.eu", "browser-intake-datadoghq.com", "nr-data.net",
  "newrelic.com", "posthog.com", "clarity.ms", "fullstory.com", "logrocket.com", "logrocket.io", "bugsnag.com",
  "vercel-insights.com", "vercel-scripts.com", "plausible.io", "rudderstack.com", "facebook.net", "bat.bing.com",
  "linkedin.com/px", "px.ads.linkedin.com", "stats.wp.com", "pendo.io",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isAnalyticsUrl(url) {
  let host = "";
  let path = "";
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname;
  } catch {
    return false;
  }
  return ANALYTICS_HOSTS.some((entry) => {
    const slash = entry.indexOf("/");
    const domain = slash === -1 ? entry : entry.slice(0, slash);
    const prefix = slash === -1 ? undefined : entry.slice(slash);
    return (host === domain || host.endsWith("." + domain)) && (prefix === undefined || path.startsWith(prefix));
  });
}

export function judgeRequest(request, state) {
  const method = String(request.method || "GET").toUpperCase();
  if (state.navigated) return "go";
  if (SAFE_METHODS.has(method)) {
    if (request.resourceType === "Document" && request.mainFrame) state.navigated = true;
    return "go";
  }
  if (QUIET_RESOURCE_TYPES.has(request.resourceType) || isAnalyticsUrl(request.url)) return "quiet";
  if (WRITE_METHODS.has(method)) return "stop";
  return "stop";
}

export async function runWithWriteGuard(tabId, send, actionFn) {
  const blocked = [];
  const state = { navigated: false };
  let mainFrameId = null;
  try {
    const tree = await send("Page.getFrameTree");
    mainFrameId = tree && tree.frameTree && tree.frameTree.frame ? tree.frameTree.frame.id : null;
  } catch {
    mainFrameId = null;
  }

  const onEvent = (source, method, params) => {
    if (source.tabId !== tabId || method !== "Fetch.requestPaused" || !params) return;
    const req = params.request || {};
    const verdict = judgeRequest(
      {
        method: req.method,
        url: req.url,
        resourceType: params.resourceType,
        mainFrame: mainFrameId !== null && params.frameId === mainFrameId,
      },
      state,
    );
    if (verdict === "go") {
      send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => undefined);
    } else {
      if (verdict === "stop") {
        blocked.push({
          method: String(req.method || "POST").toUpperCase(),
          url: String(req.url || "").slice(0, 500),
        });
      }
      send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
    }
  };

  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    const actionResult = await actionFn();
    await sleep(GUARD_WINDOW_MS);
    return { actionResult, blocked };
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    await send("Fetch.disable").catch(() => undefined);
  }
}
