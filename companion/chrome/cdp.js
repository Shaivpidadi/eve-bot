/**
 * Chrome DevTools Protocol helpers via chrome.debugger.
 * Always detaches the debugger in finally after each command.
 */

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "listbox", "option",
  "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox",
  "menuitemradio", "slider", "spinbutton", "treeitem",
]);

const SPECIAL_KEYS = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

export async function withDebugger(tabId, fn) {
  const target = { tabId };
  await chrome.debugger.attach(target, "1.3");
  const send = (method, params) => chrome.debugger.sendCommand(target, method, params || {});
  try {
    return await fn(send);
  } finally {
    try {
      await chrome.debugger.detach(target);
    } catch {
      // Tab may have closed or detached already.
    }
  }
}

export function axProp(node, name) {
  if (!Array.isArray(node.properties)) return undefined;
  const prop = node.properties.find((p) => p.name === name);
  return prop && prop.value ? prop.value.value : undefined;
}

export function isInteractiveAxNode(node) {
  if (node.ignored || !node.backendDOMNodeId) return false;
  const role = String((node.role && node.role.value) || "").toLowerCase();
  if (INTERACTIVE_ROLES.has(role)) return true;
  return axProp(node, "focusable") === true && role !== "rootwebarea" && role !== "generic" && role !== "none";
}

export async function elementCenter(send, backendNodeId) {
  await send("DOM.enable");
  try {
    await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
  } catch {
    // Best-effort scroll before measuring box.
  }
  try {
    const box = await send("DOM.getBoxModel", { backendNodeId });
    const quad = box && box.model && (box.model.content || box.model.border);
    if (Array.isArray(quad) && quad.length >= 8) {
      const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
      const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
      if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
    }
  } catch {
    // Fall back to DOM.resolveNode + getBoundingClientRect.
  }
  const resolved = await send("DOM.resolveNode", { backendNodeId });
  if (!resolved || !resolved.object || !resolved.object.objectId) {
    throw new Error("Element is no longer attached to the page.");
  }
  const rectRes = await send("Runtime.callFunctionOn", {
    objectId: resolved.object.objectId,
    functionDeclaration: `function() {
      this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const r = this.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
    }`,
    returnByValue: true,
  });
  const val = rectRes && rectRes.result && rectRes.result.value;
  if (!val || !Number.isFinite(val.x) || !Number.isFinite(val.y)) {
    throw new Error("Could not determine element coordinates.");
  }
  return { x: val.x, y: val.y };
}

export function parseKeySpec(rawKey) {
  const parts = String(rawKey || "").split("+").filter(Boolean);
  let modifiers = 0;
  const main = parts.pop() || "";
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "alt" || lower === "option") modifiers |= 1;
    else if (lower === "control" || lower === "ctrl") modifiers |= 2;
    else if (lower === "meta" || lower === "cmd" || lower === "command") modifiers |= 4;
    else if (lower === "shift") modifiers |= 8;
  }
  const found = SPECIAL_KEYS[main.toLowerCase()];
  if (found) return { ...found, modifiers };
  if (main.length === 1) {
    const upper = main.toUpperCase();
    const isLetter = upper >= "A" && upper <= "Z";
    const isDigit = main >= "0" && main <= "9";
    return {
      key: main,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${main}` : "",
      keyCode: upper.charCodeAt(0),
      text: modifiers & 6 ? undefined : main,
      modifiers,
    };
  }
  return { key: main, code: main, keyCode: 0, modifiers };
}

export async function dispatchKey(send, spec) {
  const base = {
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
    modifiers: spec.modifiers || 0,
  };
  await send("Input.dispatchKeyEvent", {
    ...base,
    type: spec.text ? "keyDown" : "rawKeyDown",
    ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
  });
  await send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}
