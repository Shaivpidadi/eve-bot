import { dispatchKey, elementCenter, parseKeySpec, withDebugger } from "./cdp.js";
import { runWithWriteGuard } from "./guard.js";
import { requireInspectableUrl, requireSharedTab, resolveRef, tabSnapshots, waitForTabComplete } from "./tabs.js";

const MAX_NAV_WAIT_MS = 10_000;

export async function handleClick(args) {
  const tab = await requireSharedTab(args.tabId);
  requireInspectableUrl(tab);
  const backendNodeId = resolveRef(tab.id, args.ref);
  const allowWrite = args.allowWrite === true;

  return withDebugger(tab.id, async (send) => {
    const doClick = async () => {
      const { x, y } = await elementCenter(send, backendNodeId);
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      return { x, y };
    };

    if (allowWrite) {
      const coords = await doClick();
      return { clicked: args.ref, ...coords };
    }

    const { actionResult, blocked } = await runWithWriteGuard(tab.id, send, doClick);
    if (blocked.length > 0) {
      return { blocked: true, method: blocked[0].method, url: blocked[0].url, allBlocked: blocked };
    }
    return { clicked: args.ref, ...actionResult };
  });
}

export async function handleFill(args) {
  const tab = await requireSharedTab(args.tabId);
  requireInspectableUrl(tab);
  const backendNodeId = resolveRef(tab.id, args.ref);
  const text = typeof args.text === "string" ? args.text : String(args.text ?? "");

  return withDebugger(tab.id, async (send) => {
    await send("DOM.enable");
    try {
      await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    } catch {
      // Best-effort scroll.
    }
    await send("DOM.focus", { backendNodeId });
    const resolved = await send("DOM.resolveNode", { backendNodeId });
    if (resolved && resolved.object && resolved.object.objectId) {
      await send("Runtime.callFunctionOn", {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() {
          this.focus();
          if (typeof this.select === "function") {
            try { this.select(); } catch {}
          } else if (this.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(this);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }`,
      });
    }
    await dispatchKey(send, parseKeySpec("Backspace"));
    if (text.length > 0) {
      await send("Input.insertText", { text });
    }
    return { filled: args.ref, length: text.length };
  });
}

export async function handlePress(args) {
  const tab = await requireSharedTab(args.tabId);
  requireInspectableUrl(tab);
  const rawKey = typeof args.key === "string" ? args.key.trim() : "";
  if (rawKey === "") {
    throw new Error('A key (for example "Enter" or "Escape") is required.');
  }
  const spec = parseKeySpec(rawKey);
  const isEnter = spec.key === "Enter";
  const allowWrite = args.allowWrite === true;

  return withDebugger(tab.id, async (send) => {
    if (!isEnter || allowWrite) {
      await dispatchKey(send, spec);
      return { pressed: spec.key };
    }
    const { blocked } = await runWithWriteGuard(tab.id, send, () => dispatchKey(send, spec));
    if (blocked.length > 0) {
      return { blocked: true, method: blocked[0].method, url: blocked[0].url, allBlocked: blocked };
    }
    return { pressed: spec.key };
  });
}

export async function handleScroll(args) {
  const tab = await requireSharedTab(args.tabId);
  requireInspectableUrl(tab);
  const direction = String(args.direction || "down").toLowerCase();
  const rawAmount = Number(args.amount);
  const amount = Number.isFinite(rawAmount) ? Math.min(Math.max(Math.abs(rawAmount), 1), 10_000) : 500;
  let dx = 0;
  let dy = 0;
  if (direction === "down") dy = amount;
  else if (direction === "up") dy = -amount;
  else if (direction === "right") dx = amount;
  else if (direction === "left") dx = -amount;
  else throw new Error(`Invalid scroll direction "${direction}". Use up, down, left, or right.`);

  return withDebugger(tab.id, async (send) => {
    const res = await send("Runtime.evaluate", {
      expression: `(() => {
        window.scrollBy({ left: ${dx}, top: ${dy}, behavior: "instant" });
        return { scrollX: window.scrollX, scrollY: window.scrollY, scrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight };
      })()`,
      returnByValue: true,
    });
    return { tabId: tab.id, direction, amount, ...((res && res.result && res.result.value) || {}) };
  });
}

export async function handleNav(op, args) {
  const tab = await requireSharedTab(args.tabId);
  if (op === "back") await chrome.tabs.goBack(tab.id);
  else if (op === "forward") await chrome.tabs.goForward(tab.id);
  else if (op === "reload") await chrome.tabs.reload(tab.id);
  tabSnapshots.delete(tab.id);
  await waitForTabComplete(tab.id, MAX_NAV_WAIT_MS);
  const updated = await requireSharedTab(tab.id);
  return { tabId: updated.id, title: updated.title || "", url: updated.url || "" };
}
