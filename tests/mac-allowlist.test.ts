import { describe, expect, it } from "vitest";

import { allowed, isRead, parseAllowlist, type Allowlist } from "../agent/lib/mac/allowlist";

/** The Mac's allowlist (plan M2.3): what is listed passes, and the usual tricks do not. */
const list: Allowlist = {
  apps: ["Safari", "com.apple.Notes"],
  hosts: ["linear.app", "*.notion.so"],
  commands: [["git", "status"], ["/usr/bin/open", "-a", "Safari"]],
  writeFolders: ["/Users/bot/Work"],
};
const ok = (request: Parameters<typeof allowed>[1]) => allowed(list, request).ok;

describe("a Mac's allowlist", () => {
  it("lets listed apps, hosts, commands and folders through", () => {
    expect(ok({ kind: "app", name: "safari" })).toBe(true);
    expect(ok({ kind: "url", url: "https://linear.app/team/issue/1" })).toBe(true);
    expect(ok({ kind: "url", url: "https://acme.notion.so/page" })).toBe(true);
    expect(ok({ kind: "command", argv: ["git", "status", "--short"] })).toBe(true);
    expect(ok({ kind: "write", path: "/Users/bot/Work/notes/today.md" })).toBe(true);
  });

  it("refuses unlisted apps, and launching them through open", () => {
    expect(ok({ kind: "app", name: "Terminal" })).toBe(false);
    expect(ok({ kind: "command", argv: ["/usr/bin/open", "-a", "Terminal"] })).toBe(false);
    expect(ok({ kind: "command", argv: ["open", "-a", "Safari"] })).toBe(false);
  });

  it("refuses shells and commands that only start like a listed one", () => {
    expect(ok({ kind: "command", argv: ["sh", "-c", "git status; rm -rf ~"] })).toBe(false);
    expect(ok({ kind: "command", argv: ["git", "push"] })).toBe(false);
    expect(ok({ kind: "command", argv: ["git"] })).toBe(false);
    expect(ok({ kind: "command", argv: ["git", "status\0", "x"] })).toBe(false);
    expect(ok({ kind: "command", argv: [] })).toBe(false);
  });

  it("refuses look-alike hosts, the bare apex of a wildcard, credentials tricks and other schemes", () => {
    expect(ok({ kind: "url", url: "https://linear.app.evil.com/" })).toBe(false);
    expect(ok({ kind: "url", url: "https://evil.com/?linear.app" })).toBe(false);
    expect(ok({ kind: "url", url: "https://linear.app@evil.com/" })).toBe(false);
    expect(ok({ kind: "url", url: "https://notion.so/" })).toBe(false);
    expect(ok({ kind: "url", url: "file:///etc/passwd" })).toBe(false);
    expect(ok({ kind: "url", url: "javascript:alert(1)" })).toBe(false);
  });

  it("refuses path traversal, neighbours with the same prefix, links out, and relative paths", () => {
    expect(ok({ kind: "write", path: "/Users/bot/Work/../.ssh/authorized_keys" })).toBe(false);
    expect(ok({ kind: "write", path: "/Users/bot/WorkSecrets/x" })).toBe(false);
    expect(ok({ kind: "write", path: "/Users/bot/Work/link", realPath: "/Users/bot/Library/Keychains/login.keychain-db" })).toBe(false);
    expect(ok({ kind: "write", path: "Work/x" })).toBe(false);
  });

  it("compares folders as APFS does: case and Unicode form do not open a way around it", () => {
    expect(ok({ kind: "write", path: "/users/BOT/work/x.md" })).toBe(true);
    expect(allowed({ ...list, writeFolders: ["/Users/bot/Café"] }, { kind: "write", path: "/Users/bot/Café/x" }).ok).toBe(true);
  });

  it("lets reads run in their own folders, and keeps changes to the write folders", () => {
    const repo: Allowlist = { ...list, commands: [["git", "commit"]], reads: [["git", "status"]], readFolders: ["/Users/bot/Code"] };
    expect(isRead(repo, ["git", "status", "--short"])).toBe(true);
    expect(isRead(repo, ["git", "commit", "-m", "x"])).toBe(false);
    expect(allowed(repo, { kind: "command", argv: ["git", "status"], cwd: "/Users/bot/Code/app" }).ok).toBe(true);
    expect(allowed(repo, { kind: "command", argv: ["git", "commit", "-m", "x"], cwd: "/Users/bot/Code/app" }).ok).toBe(false);
    expect(allowed(repo, { kind: "command", argv: ["git", "commit", "-m", "x"], cwd: "/Users/bot/Work/app" }).ok).toBe(true);
    expect(allowed(repo, { kind: "command", argv: ["git", "status"], cwd: "/Users/bot/.ssh" }).ok).toBe(false);
  });

  it("refuses options that make an allowed command run code or write files", () => {
    const repo: Allowlist = { ...list, reads: [["git", "log"]] };
    expect(allowed(repo, { kind: "command", argv: ["git", "log", "--output=/Users/bot/.zshrc"] }).ok).toBe(false);
    expect(allowed(repo, { kind: "command", argv: ["git", "status", "-c", "core.pager=sh"] }).ok).toBe(false);
    expect(allowed(repo, { kind: "command", argv: ["git", "log", "--oneline"] }).ok).toBe(true);
  });

  it("reads a ruleset from JSON, and refuses one of the wrong shape", () => {
    expect(parseAllowlist({ commands: [["git", "status"]], writeFolders: ["/x"] })).toEqual({ apps: [], hosts: [], commands: [["git", "status"]], writeFolders: ["/x"], reads: [], readFolders: [] });
    expect(parseAllowlist({ commands: "git" })).toBeNull();
    expect(parseAllowlist(null)).toBeNull();
  });

  it("says why, in words a Bot can pass on", () => {
    expect(allowed(list, { kind: "app", name: "Terminal" })).toEqual({ ok: false, reason: 'The app "Terminal" is not on this Mac\'s allowlist.' });
  });
});
