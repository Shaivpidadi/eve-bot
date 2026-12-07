import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { allowed, guardOwnFiles, touchesOwnFiles } from "../agent/lib/mac/allowlist";
import { advert, ALLOWLIST_PATH, loadAllowlist, realProbe, type FileProbe, type Owner } from "../companion/allowlist-file";
import { Refused, runCall, type Machine } from "../companion/executors";

/** The companion's allowlist is root's alone (docs/mac.md): checked for ownership, refused closed, and out of every tool's reach. */
const list = { apps: ["Notes", "Finder"], hosts: ["example.com"], commands: [["git", "commit"]], reads: [["cat"]], writeFolders: ["/Users/me/Code"], readFolders: [] };

const dir = (over: Partial<Owner> = {}): Owner => ({ uid: 0, mode: 0o040755, kind: "directory", ...over });
const file = (over: Partial<Owner> = {}): Owner => ({ uid: 0, mode: 0o100644, kind: "file", ...over });

/** A file system where everything is as the install script leaves it, unless told otherwise. */
function probe(over: { nodes?: Record<string, Owner | null>; opened?: Owner; text?: string; acl?: string[] } = {}): FileProbe {
  const nodes: Record<string, Owner | null> = {
    "/": dir(),
    "/Library": dir(),
    "/Library/Application Support": dir({ mode: 0o040755 }),
    "/Library/Application Support/eve-bot": dir(),
    [ALLOWLIST_PATH]: file(),
    ...over.nodes,
  };
  return {
    lstat: (path) => nodes[path] ?? null,
    read: () => ({ owner: over.opened ?? nodes[ALLOWLIST_PATH]!, text: over.text ?? JSON.stringify(list) }),
    hasAcl: (path) => (over.acl ?? []).includes(path),
  };
}

describe("the allowlist file's ownership check", () => {
  it("reads only the root-owned file in /Library, mode 644", () => {
    expect(ALLOWLIST_PATH).toBe("/Library/Application Support/eve-bot/allowlist.json");
    expect(loadAllowlist(probe())).toMatchObject({ ok: true, path: ALLOWLIST_PATH, list: { apps: ["Notes", "Finder"] } });
  });

  it("leaves the Mac open when there is no file, or no folder for one", () => {
    expect(loadAllowlist(probe({ nodes: { [ALLOWLIST_PATH]: null } }))).toMatchObject({ ok: true, open: true, list: { open: true } });
    expect(loadAllowlist(probe({ nodes: { "/Library/Application Support/eve-bot": null } }))).toMatchObject({ ok: true, open: true });
  });

  it("fails closed, saying how to fix it, when a file is there but not root's", () => {
    const state = loadAllowlist(probe({ nodes: { [ALLOWLIST_PATH]: file({ uid: 501 }) } }));
    expect(state.ok ? "" : state.reason).toContain("sudo scripts/install-allowlist.sh");
  });

  it("refuses a file the companion's own account owns", () => {
    expect(loadAllowlist(probe({ nodes: { [ALLOWLIST_PATH]: file({ uid: 501 }) } }))).toMatchObject({ ok: false, reason: expect.stringContaining("owned by uid 501, not root") });
  });

  it("refuses a root-owned file that its group or others can write", () => {
    for (const mode of [0o100664, 0o100646, 0o100666]) {
      expect(loadAllowlist(probe({ nodes: { [ALLOWLIST_PATH]: file({ mode }) } }))).toMatchObject({ ok: false, reason: expect.stringContaining("can be written by accounts other than root") });
    }
  });

  it("refuses a file with an access-control list", () => {
    expect(loadAllowlist(probe({ acl: [ALLOWLIST_PATH] }))).toMatchObject({ ok: false, reason: expect.stringContaining("access-control list") });
  });

  it("refuses a link in the file's place, even one that leads to a good file", () => {
    expect(loadAllowlist(probe({ nodes: { [ALLOWLIST_PATH]: { uid: 0, mode: 0o120755, kind: "link" } } }))).toMatchObject({ ok: false, reason: expect.stringContaining("is a link") });
    // Swapped for a link between the look and the open: the stat of what was opened decides.
    expect(loadAllowlist(probe({ opened: file({ uid: 501 }) }))).toMatchObject({ ok: false, reason: expect.stringContaining("not root") });
  });

  it("refuses when any folder above it could be written by someone else, so the file cannot be swapped", () => {
    expect(loadAllowlist(probe({ nodes: { "/Library/Application Support/eve-bot": dir({ uid: 501 }) } }))).toMatchObject({ ok: false, reason: expect.stringContaining("eve-bot is owned by uid 501") });
    expect(loadAllowlist(probe({ nodes: { "/Library/Application Support/eve-bot": dir({ mode: 0o040777 }) } }))).toMatchObject({ ok: false });
    expect(loadAllowlist(probe({ nodes: { "/Library/Application Support/eve-bot": { uid: 0, mode: 0o120755, kind: "link" } } }))).toMatchObject({ ok: false, reason: expect.stringContaining("is a link") });
    expect(loadAllowlist(probe({ nodes: { "/Library": dir({ mode: 0o040775 }) } }))).toMatchObject({ ok: false });
    expect(loadAllowlist(probe({ acl: ["/Library/Application Support/eve-bot"] }))).toMatchObject({ ok: false });
  });

  it("refuses a file that is not an allowlist, and never throws", () => {
    expect(loadAllowlist(probe({ text: "{nope" }))).toMatchObject({ ok: false, reason: expect.stringContaining("not valid JSON") });
    expect(loadAllowlist(probe({ text: '{"commands":"git"}' }))).toMatchObject({ ok: false, reason: expect.stringContaining("not an allowlist") });
    const broken: FileProbe = { ...probe(), read: () => { throw new Error("EIO"); } };
    expect(loadAllowlist(broken)).toMatchObject({ ok: false, reason: expect.stringContaining("EIO") });
  });

  // The companion runs only on a Mac: this reads the real file system with macOS tools (ls -lde for access lists; Linux ls has no -e).
  it.skipIf(process.platform !== "darwin")("refuses the old trial copy in the user's own Library, on the real file system", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "eve-allowlist-")));
    writeFileSync(join(home, "allowlist.json"), JSON.stringify(list));
    expect(loadAllowlist(realProbe, join(home, "allowlist.json"))).toMatchObject({ ok: false, reason: expect.stringContaining("not root") });
    symlinkSync(join(home, "allowlist.json"), join(home, "link.json"));
    expect(loadAllowlist(realProbe, join(home, "link.json"))).toMatchObject({ ok: false });
    expect(loadAllowlist(realProbe, `${home}/x/../allowlist.json`)).toMatchObject({ ok: false, reason: expect.stringContaining("not a plain absolute path") });
  });
});

describe("a companion that starts with an unsafe allowlist", () => {
  it("still says hello, but with an allowlist that allows nothing and the reason, and runs nothing", async () => {
    const state = loadAllowlist(probe({ nodes: { [ALLOWLIST_PATH]: file({ uid: 501 }) } }));
    const body = advert(state);
    expect(body).toEqual({ allowlist: {}, blocked: expect.stringContaining("not root") });
    const { parseAllowlist } = await import("../agent/lib/mac/allowlist");
    const nothing = parseAllowlist(body.allowlist)!;
    expect(allowed(nothing, { kind: "app", name: "Notes" }).ok).toBe(false);
    expect(allowed(nothing, { kind: "url", url: "https://example.com/" }).ok).toBe(false);
    expect(allowed(nothing, { kind: "command", argv: ["git", "status"], cwd: "/Users/me/Code" }).ok).toBe(false);
    expect(allowed(nothing, { kind: "write", path: "/Users/me/Code/x" }).ok).toBe(false);
    expect(advert(loadAllowlist(probe()))).toEqual({ allowlist: expect.objectContaining({ apps: ["Notes", "Finder"] }), blocked: null });
  });

  it("has no fallback to a copy in the user's own Library", async () => {
    const { readFileSync } = await import("node:fs");
    for (const source of ["companion/mac-companion.ts", "companion/allowlist-file.ts"]) {
      const text = readFileSync(join(process.cwd(), source), "utf8");
      expect(text, source).not.toMatch(/USER_ALLOWLIST|homedir\(\)[^\n]*allowlist\.json|join\(home, "allowlist\.json"\)/);
    }
  });
});

describe("the companion's own files, out of every tool's reach", () => {
  it("recognises them however they are spelled", () => {
    for (const path of [
      ALLOWLIST_PATH,
      "/Library/Application Support/eve-bot",
      "/library/application support/EVE-BOT/allowlist.json",
      "/Library/Application Support/Foo/../eve-bot/allowlist.json",
      "/Users/me/Code/../../../Library/Application Support/eve-bot/allowlist.json",
      "/System/Volumes/Data/Library/Application Support/eve-bot/allowlist.json",
      "/Library//Application Support/./eve-bot/allowlist.json",
      "/Library/Application%20Support/eve-bot/allowlist.json",
      "/Library/Application%2520Support/eve-bot/allowlist.json",
      "~/Library/Application Support/eve-bot/companion.mjs",
      "/Users/me/Library/LaunchAgents/com.eve-bot.companion.plist",
      "/Ｌibrary/Application Support/eve-bot",
    ]) expect(touchesOwnFiles(path), path).toBe(true);
    expect(touchesOwnFiles("/Users/me/Code/notes.md")).toBe(false);
    expect(touchesOwnFiles("/Library/Application Support/Other/x")).toBe(false);
    expect(guardOwnFiles({ argv: ["cat", ALLOWLIST_PATH] })).toMatchObject({ ok: false });
  });

  it("refuses them in the shared check, even when an allowlist would let the folder through", () => {
    const wide = { ...list, writeFolders: ["/"], readFolders: ["/"] };
    expect(allowed(wide, { kind: "write", path: ALLOWLIST_PATH })).toMatchObject({ ok: false, reason: expect.stringContaining("eve's own companion files") });
    expect(allowed(wide, { kind: "write", path: "/Users/me/x", realPath: ALLOWLIST_PATH })).toMatchObject({ ok: false });
    expect(allowed(wide, { kind: "command", argv: ["cat", ALLOWLIST_PATH], cwd: "/" })).toMatchObject({ ok: false });
    expect(allowed(wide, { kind: "command", argv: ["cat", "x"], cwd: "/Library/Application Support/eve-bot" })).toMatchObject({ ok: false });
  });

  function fake(links: Record<string, string> = {}) {
    const ran: string[] = [];
    const wrote: string[] = [];
    const machine: Machine = {
      exec: async (f, args) => (ran.push([f, ...args].join(" ")), { code: 0, stdout: args.includes("url") ? "https://example.com/" : "ok", stderr: "" }),
      realpath: async (path) => links[path] ?? path,
      writeFile: async (path) => void wrote.push(path),
    };
    return { machine, ran, wrote };
  }

  it("mac_write: refused directly, through ../, through a linked folder and through a link in the file's place", async () => {
    const { machine, wrote } = fake({ "/Users/me/Code/cfg": "/Library/Application Support/eve-bot", "/Users/me/Code/rules.json": ALLOWLIST_PATH });
    const wide = { ...list, writeFolders: ["/"] };
    for (const path of [ALLOWLIST_PATH, "/Users/me/Code/../../../Library/Application Support/eve-bot/allowlist.json", "/Users/me/Code/cfg/allowlist.json", "/Users/me/Code/rules.json"]) {
      await expect(runCall(wide, "write", { path, content: "{}" }, machine), path).rejects.toBeInstanceOf(Refused);
      await expect(runCall(list, "write", { path, content: "{}" }, machine), path).rejects.toBeInstanceOf(Refused);
    }
    expect(wrote).toEqual([]);
  });

  it("mac_do: no typing, opening or launching that names them", async () => {
    const { machine, ran } = fake();
    await expect(runCall(list, "do", { app: "Finder", action: "type", ref: "@e1", text: "/Library/Application Support/eve-bot/allowlist.json" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "do", { app: "Finder", action: "type", ref: "@e1", text: "~/Library/Application Support/x/../eve-bot" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "do", { app: "Finder", action: "open_url", url: "file:///Library/Application%20Support/eve-bot/allowlist.json" }, machine)).rejects.toBeInstanceOf(Refused);
    expect(ran).toEqual([]);
  });

  it("mac_browse: no opening, filling or landing on them", async () => {
    const { machine, ran } = fake();
    await expect(runCall(list, "browse", { action: "open", url: "file:///Library/Application Support/eve-bot/allowlist.json" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "browse", { action: "fill", ref: "@e2", text: "/Library/Application%20Support/eve-bot" }, machine)).rejects.toBeInstanceOf(Refused);
    expect(ran).toEqual([]);
    let at = "https://example.com/";
    const landing: Machine = { ...machine, exec: async (_f, args) => ({ code: 0, stdout: args.includes("url") ? at : "page", stderr: "" }) };
    at = "file:///Library/Application%20Support/eve-bot/allowlist.json";
    await expect(runCall(list, "browse", { action: "look" }, landing)).rejects.toBeInstanceOf(Refused);
  });
});

describe("the hub, while a companion refuses everything", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
  });

  it("refuses every mac_* call with the companion's reason, before any card, and tells HQ and the Bots why", async () => {
    const { hello } = await import("../agent/lib/mac/hands");
    const mac = await import("../agent/subagents/teammate/lib/mac");
    const reason = `There is no allowlist at ${ALLOWLIST_PATH}. Until the Mac's owner installs a reviewed allowlist with \`sudo scripts/install-allowlist.sh <file>\` (docs/mac.md), the companion refuses everything.`;
    const studio = (await hello("default", "default.cli_a", { name: "Studio", allowlist: {}, blocked: reason }))!;
    expect(studio.blocked).toBe(reason);
    const approval = mac.macApproval((input: { argv: string[] }) => ({ tool: "run", args: input, request: null }), () => "git status");
    const session = { id: "ses_1", auth: { current: null, initiator: null } } as never;
    expect(await approval.request({ session, toolInput: { argv: ["cat", "notes.md"] } })).toMatchObject({ type: "denied", reason: expect.stringContaining("sudo scripts/install-allowlist.sh") });
    const { describeMac } = await import("../agent/lib/brief");
    expect(describeMac(studio)).toContain("refuses every Mac action");

    // Once the owner installs it, the next hello clears it.
    const fixed = (await hello("default", "default.cli_a", { name: "Studio", allowlist: list, blocked: null }))!;
    expect(fixed.blocked).toBeNull();
    expect(await approval.request({ session, toolInput: { argv: ["cat", "notes.md"] } })).toBe("not-applicable");
  });

  it("refuses a call that names the companion's files before anyone is asked", async () => {
    const { hello } = await import("../agent/lib/mac/hands");
    const mac = await import("../agent/subagents/teammate/lib/mac");
    await hello("default", "default.cli_a", { name: "Studio", allowlist: list });
    const approval = mac.macApproval((input: { text: string }) => ({ tool: "do", args: { app: "Finder", action: "type", ref: "@e1", text: input.text }, request: { kind: "app", name: "Finder" } }), () => "type");
    const session = { id: "ses_1", auth: { current: null, initiator: null } } as never;
    expect(await approval.request({ session, toolInput: { text: ALLOWLIST_PATH } })).toMatchObject({ type: "denied", reason: expect.stringContaining("eve's own companion files") });
    expect(await approval.request({ session, toolInput: { text: "hello" } })).toBe("not-applicable");
  });
});
