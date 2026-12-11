import { describe, expect, it } from "vitest";

import { classifyCall } from "../agent/lib/mac/buckets";
import { runSense, SenseRefused, type Senses } from "../companion/senses";

/** What eve sees on the Mac without changing anything (companion/senses). */
const list = { apps: [], hosts: [], commands: [], writeFolders: ["/Users/me/Code"], reads: [], readFolders: ["/Users/me/Documents"] };

function mac(windows: { id: string; title: string; is_focused?: boolean }[], front = "Figma", extra: Record<string, string> = {}): Senses & { ran: string[][] } {
  const ran: string[][] = [];
  return {
    ran,
    exec: async (file, args) => {
      ran.push([file, ...args]);
      if (file.endsWith("lsappinfo")) return { code: 0, stdout: args[0] === "front" ? "ASN:0x0-0x1:" : `"${front}" ASN:0x0-0x1: (in front)`, stderr: "" };
      if (args.includes("list-windows")) return { code: 0, stdout: JSON.stringify({ data: windows }), stderr: "" };
      if (file.endsWith("mdfind")) return { code: 0, stdout: extra.mdfind ?? "", stderr: "" };
      if (file.endsWith("pbpaste")) return { code: 0, stdout: extra.clipboard ?? "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    readBytes: async () => new Uint8Array([0xff, 0xd8, 0xff]),
    entries: async () => [{ name: "notes.md", dir: false, size: 10, modified: "2026-12-10T00:00:00Z" }, { name: ".git", dir: true, size: 0, modified: "" }],
    scratch: async () => ({ dir: "/tmp/eve-test", done: async () => undefined }),
  };
}

describe("seeing the Mac", () => {
  it("says what is in front, and pictures its focused window small", async () => {
    const m = mac([{ id: "w1", title: "Draft" }, { id: "w2", title: "Logo – Figma", is_focused: true }]);
    expect(await runSense(list, "context", {}, m)).toEqual({ frontApp: "Figma", window: "Logo – Figma", otherWindows: ["Draft"] });
    const shot = (await runSense(list, "shot", {}, m)) as { base64: string; window: string };
    expect(shot.window).toBe("Logo – Figma");
    expect(shot.base64).toBe(Buffer.from([0xff, 0xd8, 0xff]).toString("base64"));
    expect(m.ran.some((r) => r.includes("screenshot") && r.includes("w2"))).toBe(true);
    expect(m.ran.some((r) => r[0] === "/usr/bin/sips" && r.includes("1280"))).toBe(true);
  });

  it("never pictures passwords or private browsing", async () => {
    await expect(runSense(list, "shot", { app: "1Password 8" }, mac([{ id: "w", title: "Vault" }]))).rejects.toBeInstanceOf(SenseRefused);
    await expect(runSense(list, "shot", { app: "Google Chrome" }, mac([{ id: "w", title: "New Incognito Tab", is_focused: true }]))).rejects.toBeInstanceOf(SenseRefused);
    expect(await runSense(list, "context", {}, mac([{ id: "w", title: "Private Browsing", is_focused: true }], "Safari"))).toMatchObject({ window: "(private)" });
  });

  it("says what permission to turn on when it cannot see windows, and still names the app in front", async () => {
    const m = mac([]);
    const denied = { ...m, exec: async (file: string, args: readonly string[], o: { timeoutMs: number }) => (args.includes("list-windows") ? { code: 1, stdout: '{"ok":false,"error":{"code":"PERM_DENIED"}}', stderr: "" } : m.exec(file, args, o)) };
    expect(await runSense(list, "context", {}, denied)).toMatchObject({ frontApp: "Figma", cannotSeeWindows: expect.stringContaining("Privacy & Security, Accessibility") });
    await expect(runSense(list, "shot", {}, denied)).rejects.toThrow(/Accessibility/);
  });

  it("finds files with Spotlight only where it may read, and skips secrets and app data", async () => {
    const m = mac([], "Finder", { mdfind: "/Users/me/Documents/invoice.pdf\n/Users/me/Documents/.ssh/id_rsa\n/Users/me/Documents/Library/x\n" });
    expect(await runSense(list, "files", { action: "search", query: "invoice" }, m)).toEqual({ query: "invoice", files: ["/Users/me/Documents/invoice.pdf"] });
    await expect(runSense(list, "files", { action: "search", query: "x", folder: "/etc" }, m)).rejects.toBeInstanceOf(SenseRefused);
    await expect(runSense(list, "files", { action: "read", path: "/Users/me/Desktop/a.txt" }, m)).rejects.toBeInstanceOf(SenseRefused);
    expect(await runSense(list, "files", { action: "list", path: "/Users/me/Code" }, m)).toMatchObject({ entries: [{ name: "notes.md" }] });
  });

  it("does not hand over a key sitting on the clipboard", async () => {
    expect(await runSense(list, "clipboard", {}, mac([], "x", { clipboard: "hello" }))).toEqual({ clipboard: "hello" });
    expect(await runSense(list, "clipboard", {}, mac([], "x", { clipboard: "sk-abcdefghijklmnopqrstuv" }))).toMatchObject({ clipboard: expect.stringContaining("does not read it") });
  });

  it("runs without asking: it only looks, unless it reads keys", async () => {
    expect(classifyCall(list, "shot", {}).bucket).toBe(1);
    expect(classifyCall(list, "files", { action: "read", path: "/Users/me/Code/a.ts" }).bucket).toBe(1);
    expect(classifyCall(list, "files", { action: "read", path: "/Users/me/.ssh/id_rsa" }).bucket).toBe(3);
    await expect(runSense(list, "nothing", {}, mac([]))).resolves.toBeUndefined();
  });
});
