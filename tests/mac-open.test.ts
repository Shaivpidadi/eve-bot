import { describe, expect, it } from "vitest";

import { allowed, OPEN_LIST, parseAllowlist } from "../agent/lib/mac/allowlist";
import { classifyCall, classifyCommand } from "../agent/lib/mac/buckets";
import { Refused, runCall, type Machine } from "../companion/executors";

/** A Mac with no allowlist file (docs/mac.md): nothing is refused for not being listed; the buckets decide who is asked. */
const run = (argv: string[]) => classifyCommand(OPEN_LIST, argv).bucket;

describe("an open Mac", () => {
  it("allows any app, site, folder and command, but never eve's own files or sudo", () => {
    expect(allowed(OPEN_LIST, { kind: "app", name: "Terminal" }).ok).toBe(true);
    expect(allowed(OPEN_LIST, { kind: "url", url: "https://anything.example/" }).ok).toBe(true);
    expect(allowed(OPEN_LIST, { kind: "command", argv: ["make", "test"], cwd: "/Users/me/Elsewhere" }).ok).toBe(true);
    expect(allowed(OPEN_LIST, { kind: "write", path: "/Users/me/notes.md" }).ok).toBe(true);
    expect(allowed(OPEN_LIST, { kind: "command", argv: ["sudo", "ls"] }).ok).toBe(false);
    expect(allowed(OPEN_LIST, { kind: "write", path: "/Library/Application Support/eve-bot/allowlist.json" }).ok).toBe(false);
    expect(allowed(OPEN_LIST, { kind: "url", url: "file:///etc/passwd" }).ok).toBe(false);
  });

  it("runs reads and opening at once, asks one tap for what can be undone, and a spoken yes for the rest", () => {
    expect(run(["git", "status"])).toBe(1);
    expect(run(["cat", "README.md"])).toBe(1);
    expect(classifyCall(OPEN_LIST, "do", { app: "Terminal", action: "open_folder", path: "/Users/me/Code" }).bucket).toBe(1);
    expect(run(["git", "commit", "-m", "x"])).toBe(2);
    expect(run(["mkdir", "notes"])).toBe(1);
    expect(run(["command", "-v", "claude"])).toBe(1);
    expect(classifyCall(OPEN_LIST, "write", { path: "/Users/me/a.md", content: "x" }).bucket).toBe(2);
    expect(run(["rm", "a.md"])).toBe(3);
    expect(run(["git", "push", "--force"])).toBe(3);
    // A command eve does not know can do anything; nor does a plain `open`, which can run a script.
    expect(run(["python3", "x.py"])).toBe(3);
    expect(run(["open", "x.command"])).toBe(3);
    expect(classifyCall(OPEN_LIST, "do", { app: "Terminal", action: "type", text: "claude" }).bucket).toBe(3);
  });

  it("asks for a spoken yes before anything reaches keys or passwords, a read too", () => {
    expect(run(["cat", "/Users/me/.ssh/id_ed25519"])).toBe(3);
    expect(run(["cat", ".env"])).toBe(3);
    expect(classifyCall(OPEN_LIST, "write", { path: "/Users/me/.aws/credentials", content: "x" }).bucket).toBe(3);
    expect(run(["cat", "environment.md"])).toBe(1);
  });

  it("survives the trip to the hub", () => {
    expect(parseAllowlist(JSON.parse(JSON.stringify(OPEN_LIST)))?.open).toBe(true);
  });

  it("opens only a folder, in the app named", async () => {
    const ran: string[] = [];
    const machine: Machine = {
      exec: async (file, args) => (ran.push([file, ...args].join(" ")), { code: 0, stdout: "", stderr: "" }),
      realpath: async (path) => path,
      writeFile: async () => undefined,
      kind: async (path) => (path.endsWith(".command") ? "file" : "dir"),
    };
    expect(await runCall(OPEN_LIST, "do", { app: "Terminal", action: "open_folder", path: "/Users/me/Code" }, machine)).toEqual({ done: "open_folder", folder: "/Users/me/Code" });
    await expect(runCall(OPEN_LIST, "do", { app: "Terminal", action: "open_folder", path: "/Users/me/x.command" }, machine)).rejects.toBeInstanceOf(Refused);
    expect(ran).toEqual(["/usr/bin/open -a Terminal /Users/me/Code"]);
  });
});
