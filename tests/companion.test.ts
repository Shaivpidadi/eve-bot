import { describe, expect, it } from "vitest";

import { Refused, runCall, type Machine } from "../companion/executors";

/** The companion's executors (plan M2.2, M2.5): its own allowlist decides, with links resolved and no shell. */
const list = {
  apps: ["Notes"],
  hosts: ["example.com"],
  commands: [["git", "commit"]],
  reads: [["git", "status"]],
  writeFolders: ["/Users/me/Code"],
  readFolders: [],
};

function fake(links: Record<string, string> = {}) {
  const ran: { file: string; args: readonly string[]; cwd?: string }[] = [];
  const wrote: string[] = [];
  const machine: Machine = {
    exec: async (file, args, options) => (ran.push({ file, args, cwd: options.cwd }), { code: 0, stdout: "ok", stderr: "" }),
    realpath: async (path) => links[path] ?? path,
    writeFile: async (path) => void wrote.push(path),
  };
  return { machine, ran, wrote };
}

describe("the companion", () => {
  it("runs an allowed command in an allowed folder, argv as given and no shell", async () => {
    const { machine, ran } = fake();
    expect(await runCall(list, "run", { argv: ["git", "status", "--short"], cwd: "/Users/me/Code/app" }, machine)).toMatchObject({ exitCode: 0, stdout: "ok" });
    expect(ran).toEqual([{ file: "git", args: ["status", "--short"], cwd: "/Users/me/Code/app" }]);
  });

  it("refuses what its own file does not allow, whatever the hub let through, and runs nothing", async () => {
    const { machine, ran, wrote } = fake({ "/Users/me/Code/link": "/Users/me/.ssh" });
    await expect(runCall(list, "run", { argv: ["git", "push"], cwd: "/Users/me/Code" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "run", { argv: ["git", "commit", "-m", "x"], cwd: "/Users/me/Code/link" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "run", { argv: ["sh", "-c", "git status"], cwd: "/Users/me/Code" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "write", { path: "/Users/me/Code/link/authorized_keys", content: "x" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "do", { app: "Terminal", action: "launch" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "do", { app: "Notes", action: "open_url", url: "https://evil.com" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "erase", {}, machine)).rejects.toBeInstanceOf(Refused);
    expect(ran).toEqual([]);
    expect(wrote).toEqual([]);
  });

  it("drives an allowed app through agent-desktop, in its own session of refs", async () => {
    const { machine, ran } = fake();
    await runCall(list, "look", { app: "Notes" }, machine);
    await runCall(list, "do", { app: "Notes", action: "type", ref: "@s1:e4", text: "Milk", approved: 2 }, machine);
    expect(ran.map((call) => [call.file, ...call.args].join(" "))).toEqual([
      "agent-desktop --session eve-companion list-windows --app Notes",
      "agent-desktop --session eve-companion snapshot --app Notes -i --compact",
      "agent-desktop --session eve-companion type @s1:e4 Milk",
    ]);
  });

  it("types into Terminal by having Terminal run the line, the words as an argument, not by keystrokes", async () => {
    const { machine, ran } = fake();
    await runCall({ ...list, apps: ["Terminal"] }, "do", { app: "Terminal", action: "type", ref: "@s1:e2", text: 'claude "x"; rm', approved: 3 }, machine);
    expect(ran).toEqual([{ file: "/usr/bin/osascript", args: ["-e", "on run argv", "-e", 'tell application "Terminal" to do script (item 1 of argv) in front window', "-e", "end run", "--", 'claude "x"; rm'], cwd: undefined }]);
  });

  it("looks at the window asked for when an app has several, else the focused one, and names the others", async () => {
    const ran: string[] = [];
    const windows = { data: [{ id: "w-1", title: "eve-bot — zsh", is_focused: false }, { id: "w-2", title: "claude — 269×66", is_focused: true }] };
    const machine: Machine = {
      exec: async (_file, args) => (ran.push(args.slice(2).join(" ")), { code: 0, stdout: args.includes("list-windows") ? JSON.stringify(windows) : "tree", stderr: "" }),
      realpath: async (path) => path,
      writeFile: async () => undefined,
    };
    const many = { ...list, apps: ["Terminal"] };
    expect(await runCall(many, "look", { app: "Terminal", window: "eve-bot" }, machine)).toEqual({ app: "Terminal", window: "tree", shown: "eve-bot — zsh", otherWindows: ["claude — 269×66"] });
    expect(await runCall(many, "look", { app: "Terminal" }, machine)).toMatchObject({ shown: "claude — 269×66" });
    expect(ran.filter((call) => call.startsWith("snapshot"))).toEqual(["snapshot --window-id w-1 -i --compact", "snapshot --window-id w-2 -i --compact"]);
  });

  it("finds a folder by how its name sounds, only under the folders it may read, and never in hidden or app data", async () => {
    const tree: Record<string, string[]> = { "/Users/me/Code": ["app", "eve-bot", ".ssh", "node_modules"], "/Users/me/Code/app": ["src"], "/Users/me/Other": ["eve-bot"] };
    const { machine } = fake();
    const looking = { ...machine, folders: async (path: string) => tree[path] ?? [] };
    const found = (await runCall({ ...list, readFolders: ["/Users/me/Other"] }, "find", { name: "the ive bot folder" }, looking)) as { folders: { path: string }[] };
    expect(found.folders.map((folder) => folder.path)).toEqual(["/Users/me/Code/eve-bot", "/Users/me/Other/eve-bot"]);
    expect(((await runCall(list, "find", { name: "ssh" }, looking)) as { folders: unknown[] }).folders).toEqual([]);
  });

  it("browses allowed sites in its own Chrome profile, and returns nothing from a page it was led off to", async () => {
    let at = "https://example.com/";
    const ran: string[] = [];
    const machine: Machine = {
      exec: async (file, args) => (ran.push([file, ...args].join(" ")), { code: 0, stdout: args.includes("url") ? at : "page", stderr: "" }),
      realpath: async (path) => path,
      writeFile: async () => undefined,
    };
    expect(await runCall(list, "browse", { action: "open", url: "https://example.com/" }, machine)).toEqual({ url: "https://example.com/", page: "page" });
    expect(ran[0]).toMatch(/^agent-browser --session eve-companion --profile .*eve-bot\/chrome open https:\/\/example.com\/$/);
    await expect(runCall(list, "browse", { action: "open", url: "https://evil.com/" }, machine)).rejects.toBeInstanceOf(Refused);
    at = "https://evil.com/login";
    await expect(runCall(list, "browse", { action: "click", ref: "@e3" }, machine)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "browse", { action: "eval", text: "x" }, machine)).rejects.toBeInstanceOf(Refused);
  });

  it("writes a new file inside an allowed folder", async () => {
    const { machine, wrote } = fake();
    // A new file: its path does not resolve yet.
    const fresh: Machine = { ...machine, realpath: async (path) => (path.endsWith(".md") ? Promise.reject(new Error("ENOENT")) : path), kind: async () => "missing" };
    expect(await runCall(list, "write", { path: "/Users/me/Code/notes.md", content: "hi", approved: 2 }, fresh)).toEqual({ written: "/Users/me/Code/notes.md", bytes: 2 });
    expect(wrote).toEqual(["/Users/me/Code/notes.md"]);
  });
});
