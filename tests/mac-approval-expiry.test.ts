import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A Mac approval nobody answered for half an hour is denied before anyone is shown it or queues
 * behind it: on Dec 8 one sat for a day, and every "hello" on the charm went to its card first.
 */

type Route = { method: string; path: string; handler: (request: Request, args: unknown) => Promise<Response> };
const lengthRoute = async (): Promise<Route> => {
  const ops = (await import("../agent/channels/ops")).default as unknown as { routes: Route[] };
  return ops.routes.find((route) => route.method === "GET" && route.path === "/bot/v1/rooms/:room/length")!;
};
const card = (requestId: string, prompt: string, minutesAgo: number, kind = "approval") => ({ requestId, kind, prompt, at: new Date(Date.now() - minutesAgo * 60_000).toISOString() });

describe("a Mac approval that waits too long", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
    vi.stubEnv("BOT_CONSOLE_TOKEN", "");
    vi.stubEnv("BOT_CONSOLE_TOKENS", "");
  });

  it("is picked out only when it is a Mac card past the limit", async () => {
    const { staleMacApprovals } = await import("../agent/lib/roomstate");
    const pending = [
      card("old", "Not known to eve: On the Mac, in /: osascript -e x. Approve?", 24 * 60),
      card("fresh", "Destructive, cannot be undone: rm todo.md. Approve?", 5),
      card("email", "Send the email to Dana?", 24 * 60),
      card("q", "Not known to eve: which?", 24 * 60, "question"),
    ];
    expect(staleMacApprovals(pending, Date.now()).map((entry) => entry.requestId)).toEqual(["old"]);
  });

  it("is denied when the room is next read, and is no longer shown as waiting", async () => {
    const { notePending, getRoomState } = await import("../agent/lib/roomstate");
    await notePending("default", "charm", [card("old", "Not known to eve: On the Mac, in /: osascript -e x. Approve?", 24 * 60), card("fresh", "Reversible. Approve git commit?", 1)]);
    const responded: unknown[] = [];
    const from = () => ({ respond: async (answers: unknown) => (responded.push(answers), { sessionId: "s" }) });
    const route = await lengthRoute();
    const response = await route.handler(new Request("http://localhost/bot/v1/rooms/charm/length"), { from, params: { room: "charm" }, resolveSession: async () => null, attachSession: () => ({}) });
    const body = (await response.json()) as { pending: { requestId: string }[]; expired?: string[] };
    expect(body.expired).toEqual(["Not known to eve: On the Mac, in /: osascript -e x. Approve?"]);
    expect(responded).toEqual([[{ interactionId: "old", optionId: "deny", text: "Nobody answered in time, so it was not done." }]]);
    expect(body.pending.map((entry) => entry.requestId)).toEqual(["fresh"]);
    expect((await getRoomState("default", "charm"))?.pending.map((entry) => entry.requestId)).toEqual(["fresh"]);
  });
});

describe("a long Mac card, as the room keeps it", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
  });

  it("loses its middle, not the start that says what kind of card it is or the end that says why", async () => {
    const hook = (await import("../agent/hooks/audit")).default as unknown as { events: Record<string, (event: unknown, ctx: unknown) => Promise<void>> };
    const ctx = { session: { id: "s1", auth: { current: { principalId: "owner", principalType: "user", authenticator: "test", attributes: { workspaceId: "default", room: "charm" } }, initiator: null } } };
    const title = `Destructive, cannot be undone: On the Mac, in notes: rm ${"a-long-name ".repeat(80)}(it deletes 80 files). Approve?`;
    await hook.events["interaction.opened"]!({ data: { interactionId: "i1", request: { kind: "approval", prompt: "x", title, options: [] } } }, ctx);
    const { getRoomState } = await import("../agent/lib/roomstate");
    const kept = (await getRoomState("default", "charm"))!.pending[0]!.prompt;
    expect(kept.length).toBeLessThanOrEqual(600);
    expect(kept.startsWith("Destructive, cannot be undone: On the Mac")).toBe(true);
    expect(kept.endsWith("(it deletes 80 files). Approve?")).toBe(true);
  });
});
