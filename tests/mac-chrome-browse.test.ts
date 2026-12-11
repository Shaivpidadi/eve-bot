import { describe, expect, it, vi } from "vitest";

import type { Allowlist } from "../agent/lib/mac/allowlist";
import type { ChromeClient } from "../companion/chrome-browse";
import { Refused, runCall, type Machine } from "../companion/executors";

const ALLOW: Allowlist = {
  readFolders: [],
  writeFolders: [],
  commands: [],
  apps: [],
  hosts: ["allowed.example.com"],
};

function makeMachine(chrome?: ChromeClient): { machine: Machine; exec: ReturnType<typeof vi.fn> } {
  const exec = vi.fn(async (_file: string, args: readonly string[]) => {
    if (args.includes("url")) return { code: 0, stdout: "https://allowed.example.com/headless\n", stderr: "" };
    if (args.includes("snapshot")) return { code: 0, stdout: "[e1] button Headless\n", stderr: "" };
    if (args.includes("body")) return { code: 0, stdout: "headless text\n", stderr: "" };
    return { code: 0, stdout: "ok\n", stderr: "" };
  });
  return {
    exec,
    machine: {
      exec,
      realpath: async (p) => p,
      writeFile: async () => undefined,
      chrome,
    },
  };
}

function fakeChrome(
  connected: boolean,
  handler: (op: string, args: Record<string, unknown>) => unknown,
): { chrome: ChromeClient; calls: { op: string; args: Record<string, unknown> }[] } {
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    chrome: {
      connected: () => connected,
      send: async (op, args) => {
        calls.push({ op, args });
        return handler(op, args);
      },
    },
  };
}

describe("browse with Chrome bridge", () => {
  it("uses Chrome when connected, tracks the last tab, and honors an explicit tab arg", async () => {
    const { chrome, calls } = fakeChrome(true, (op, args) => {
      if (op === "open") return { tabId: 42, url: String(args.url), title: "Allowed" };
      if (op === "snapshot") return { tabId: args.tabId, url: `https://allowed.example.com/tab-${args.tabId}`, text: `[e1] link "Docs"` };
      if (op === "read") return { tabId: args.tabId, url: "https://allowed.example.com/tab-42", text: "Hello from real Chrome" };
      if (op === "fill") return { filled: args.ref, length: 5 };
      if (op === "press") return { pressed: args.key };
      if (op === "tabs") return { tabs: [{ id: 42, url: "https://allowed.example.com/tab-42" }, { id: 77, url: "https://allowed.example.com/tab-77" }] };
      throw new Error(`unexpected ${op}`);
    });
    const { machine, exec } = makeMachine(chrome);

    const opened = await runCall(ALLOW, "browse", { action: "open", url: "https://allowed.example.com/start" }, machine);
    expect(opened).toEqual({ url: "https://allowed.example.com/tab-42", page: `[e1] link "Docs"`, via: "chrome", tab: 42 });

    // Follow-up read reuses tab 42 automatically.
    const read = await runCall(ALLOW, "browse", { action: "read" }, machine);
    expect(read).toEqual({ url: "https://allowed.example.com/tab-42", page: "Hello from real Chrome", via: "chrome", tab: 42 });

    // Explicit tab overrides remembered tab; fill + press map args properly.
    const looked = await runCall(ALLOW, "browse", { action: "look", tab: 77 }, machine);
    expect(looked).toMatchObject({ via: "chrome", tab: 77, url: "https://allowed.example.com/tab-77" });

    const filled = await runCall(ALLOW, "browse", { action: "fill", ref: "e2", text: "hello", approved: 2 }, machine);
    expect(filled).toMatchObject({ via: "chrome", tab: 77, page: "filled e2" });

    const pressed = await runCall(ALLOW, "browse", { action: "press", text: "Tab", approved: 2 }, machine);
    expect(pressed).toMatchObject({ via: "chrome", tab: 77, page: "pressed Tab" });
    expect(calls.find((c) => c.op === "press")?.args).toEqual({ tabId: 77, key: "Tab" });

    expect(exec).not.toHaveBeenCalled();
  });

  it("picks the first shared tab when no tab arg or prior tab exists", async () => {
    const { chrome } = fakeChrome(true, (op, args) => {
      if (op === "tabs") return { tabs: [{ id: 15, url: "https://allowed.example.com/inbox", active: true }] };
      if (op === "read") return { tabId: args.tabId, url: "https://allowed.example.com/inbox", text: "Inbox" };
      throw new Error(`unexpected ${op}`);
    });
    const { machine } = makeMachine(chrome);
    const out = await runCall(ALLOW, "browse", { action: "read" }, machine);
    expect(out).toEqual({ url: "https://allowed.example.com/inbox", page: "Inbox", via: "chrome", tab: 15 });
  });

  it("falls back to agent-browser when Chrome is not connected", async () => {
    const { chrome, calls } = fakeChrome(false, () => {
      throw new Error("Chrome should not be called when disconnected");
    });
    const { machine, exec } = makeMachine(chrome);

    const out = await runCall(ALLOW, "browse", { action: "open", url: "https://allowed.example.com/" }, machine);
    expect(out).toEqual({ url: "https://allowed.example.com/headless", page: "[e1] button Headless\n" });
    expect(calls).toHaveLength(0);
    expect(exec).toHaveBeenCalledWith("agent-browser", expect.arrayContaining(["open", "https://allowed.example.com/"]), expect.any(Object));
  });

  it("refuses a URL outside the allowlist before opening and after a redirect", async () => {
    const { chrome, calls } = fakeChrome(true, (op) => {
      if (op === "open") return { tabId: 8, url: "https://evil.example.net/phish" };
      if (op === "snapshot") return { tabId: 8, url: "https://evil.example.net/phish", text: "secret" };
      throw new Error(`unexpected ${op}`);
    });
    const { machine } = makeMachine(chrome);

    // Refused before calling Chrome.
    await expect(runCall(ALLOW, "browse", { action: "open", url: "https://evil.example.net/" }, machine)).rejects.toThrow(Refused);
    expect(calls).toHaveLength(0);

    // Allowed initially, but redirected to disallowed host -> refused after open.
    await expect(runCall(ALLOW, "browse", { action: "open", url: "https://allowed.example.com/go" }, machine)).rejects.toThrow(Refused);
    expect(calls.map((c) => c.op)).toEqual(["open"]);
  });

  it("reports a write blocked by the Chrome guard with method, target, and note", async () => {
    const { chrome } = fakeChrome(true, (op) => {
      if (op === "tabs") return { tabs: [{ id: 12, url: "https://allowed.example.com/cart", active: true }] };
      if (op === "click") return { blocked: true, method: "POST", url: "https://api.allowed.example.com/checkout" };
      throw new Error(`unexpected ${op}`);
    });
    const { machine } = makeMachine(chrome);

    const out = await runCall(ALLOW, "browse", { action: "click", ref: "e5", approved: 3 }, machine);
    expect(out).toMatchObject({
      url: "https://allowed.example.com/cart",
      blocked: true,
      method: "POST",
      target: "https://api.allowed.example.com/checkout",
    });
    expect((out as { note: string }).note).toMatch(/stopped/i);
  });
});
