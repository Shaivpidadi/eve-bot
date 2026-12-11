import { describe, expect, it, vi } from "vitest";

import { checkDoctor, formatDoctor, probePermissions, type DoctorDeps, type ProbeDeps } from "../companion/doctor";

const NOW = Date.parse("2026-12-11T00:00:00Z");
const COMPANION_NODE = "/opt/homebrew/Cellar/node/24.0.0/bin/node";

function makeDeps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    home: "/Users/owner/Library/Application Support/eve-bot",
    label: "com.eve-bot.companion",
    uid: 501,
    now: () => NOW,
    exec: async (file, args) => {
      if (file === "agent-desktop" && args[0] === "--version") return { code: 0, stdout: "agent-desktop 1.4.0\n", stderr: "" };
      if (file === "agent-browser" && args[0] === "--version") return { code: 0, stdout: "agent-browser 0.27.1\n", stderr: "" };
      if (file === "/bin/launchctl" && args[0] === "print") return { code: 0, stdout: "state = running\n", stderr: "" };
      return { code: 1, stdout: "", stderr: `unexpected ${file} ${args.join(" ")}` };
    },
    readText: async (path) => {
      if (path.endsWith("status.json")) {
        return JSON.stringify({
          at: new Date(NOW - 10_000).toISOString(),
          connected: true,
          node: COMPANION_NODE,
          access: { accessibility: true, screenRecording: true, checkedAt: new Date(NOW - 30_000).toISOString() },
        });
      }
      if (path.endsWith("companion.json")) return JSON.stringify({ hub: "http://127.0.0.1:3000" });
      return null;
    },
    fetchProbe: async () => ({ ok: true, status: 200 }),
    ...overrides,
  };
}

describe("companion doctor", () => {
  it("reads node and permissions from fresh status.json", async () => {
    const checks = await checkDoctor(makeDeps());
    expect(checks.every((c) => c.ok)).toBe(true);

    const text = formatDoctor(checks);
    expect(text).toContain(`node: ${COMPANION_NODE}`);
    expect(text).toContain("agent-desktop: agent-desktop 1.4.0");
    expect(text).toContain("agent-browser: agent-browser 0.27.1");
    expect(text).toContain("accessibility: granted");
    expect(text).toContain("screen recording: granted");
    expect(text).toContain("launchagent: loaded (gui/501/com.eve-bot.companion, running)");
    expect(text).not.toContain("chrome");
    expect(text).toContain("hub: reachable (http://127.0.0.1:3000)");
  });

  it("points to the companion's node binary when permissions in status.json are off", async () => {
    const checks = await checkDoctor(
      makeDeps({
        readText: async (path) => {
          if (path.endsWith("status.json")) {
            return JSON.stringify({
              at: new Date(NOW - 5_000).toISOString(),
              connected: true,
              node: COMPANION_NODE,
              access: { accessibility: false, screenRecording: false, checkedAt: new Date(NOW - 5_000).toISOString() },
            });
          }
          if (path.endsWith("companion.json")) return JSON.stringify({ hub: "http://127.0.0.1:3000" });
          return null;
        },
      }),
    );
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName.node).toEqual({ name: "node", ok: true, detail: COMPANION_NODE });
    expect(byName.accessibility?.ok).toBe(false);
    expect(byName.accessibility?.detail).toContain(`System Settings > Privacy & Security > Accessibility, add ${COMPANION_NODE}`);
    expect(byName["screen recording"]?.ok).toBe(false);
    expect(byName["screen recording"]?.detail).toContain(`System Settings > Privacy & Security > Screen Recording, add ${COMPANION_NODE}`);
  });

  it("passes on what the hub said about running a Mac against it, as a note that fails nothing", async () => {
    const fresh = JSON.stringify({ at: new Date(NOW - 10_000).toISOString(), connected: true, node: COMPANION_NODE, notice: "This hub runs on Vercel.", access: { accessibility: true, screenRecording: true } });
    const checks = await checkDoctor(makeDeps({ readText: async (path) => (path.endsWith("status.json") ? fresh : path.endsWith("companion.json") ? JSON.stringify({ hub: "http://127.0.0.1:3000" }) : null) }));
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(formatDoctor(checks)).toContain("[note] hub: This hub runs on Vercel.");
  });

  it("reports 'companion not running' when status.json is older than 2 minutes or missing", async () => {
    const stale = await checkDoctor(
      makeDeps({
        readText: async (path) => {
          if (path.endsWith("status.json")) {
            return JSON.stringify({
              at: new Date(NOW - 121_000).toISOString(),
              connected: true,
              node: COMPANION_NODE,
              access: { accessibility: true, screenRecording: true, checkedAt: new Date(NOW - 121_000).toISOString() },
            });
          }
          if (path.endsWith("companion.json")) return JSON.stringify({ hub: "http://127.0.0.1:3000" });
          return null;
        },
      }),
    );
    const byName = Object.fromEntries(stale.map((c) => [c.name, c]));
    expect(byName.node?.ok).toBe(false);
    expect(byName.node?.detail).toContain("companion not running");
    expect(byName.accessibility?.detail).toContain("companion not running");
    expect(byName["screen recording"]?.detail).toContain("companion not running");
  });

  it("probePermissions tests accessibility + screen recording and always cleans up the temp screenshot dir", async () => {
    const done = vi.fn(async () => undefined);
    const deps: ProbeDeps = {
      now: () => NOW,
      scratch: async () => ({ dir: "/tmp/eve-doctor-test", done }),
      exec: async (file, args) => {
        if (file === "/usr/bin/lsappinfo" && args[0] === "front") return { code: 0, stdout: "ASN:0x0-0x1:\n", stderr: "" };
        if (file === "/usr/bin/lsappinfo" && args[0] === "info") return { code: 0, stdout: '"LSDisplayName"="Finder"\n', stderr: "" };
        if (file === "agent-desktop" && args[0] === "list-windows") return { code: 1, stdout: '{"code":"PERM_DENIED"}', stderr: "" };
        if (file === "agent-desktop" && args[0] === "screenshot") return { code: 0, stdout: "", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
    };
    const result = await probePermissions(deps);
    expect(result).toEqual({ accessibility: false, screenRecording: true, checkedAt: new Date(NOW).toISOString() });
    expect(done).toHaveBeenCalledTimes(1);
  });
});
