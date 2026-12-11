import { beforeEach, describe, expect, it, vi } from "vitest";

import * as rooms0 from "../agent/lib/roomstate";
import { isWedged, OPEN_TURN_STALL_MS, WEDGED_AFTER_MS } from "../agent/lib/roomstate";

const t0 = Date.parse("2026-09-22T09:00:00.000Z");
const at = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

/** When a thread counts as wedged: a message went in, no turn followed, and long enough has passed. */
describe("isWedged", () => {
  it("is calm while nothing was sent, or a turn followed the last message", () => {
    expect(isWedged(null, t0)).toBe(false);
    expect(isWedged({ sentAt: null, turnAt: null }, t0)).toBe(false);
    expect(isWedged({ sentAt: at(0), turnAt: at(500) }, t0 + WEDGED_AFTER_MS * 2)).toBe(false);
  });

  it("gives a fresh message its grace, then calls it", () => {
    expect(isWedged({ sentAt: at(0), turnAt: null }, t0 + WEDGED_AFTER_MS - 1)).toBe(false);
    expect(isWedged({ sentAt: at(0), turnAt: null }, t0 + WEDGED_AFTER_MS)).toBe(true);
    // A turn from before this message does not count as picking it up.
    expect(isWedged({ sentAt: at(60_000), turnAt: at(0) }, t0 + 60_000 + WEDGED_AFTER_MS)).toBe(true);
    expect(isWedged({ sentAt: "not a date", turnAt: null }, t0 + WEDGED_AFTER_MS)).toBe(false);
  });
});

describe("isWedged with a turn open", () => {
  it("never calls a thread wedged while a turn is running: since eve 0.79 a job's run keeps it open", () => {
    expect(isWedged({ sentAt: at(0), turnAt: null, active: true }, t0 + WEDGED_AFTER_MS * 3)).toBe(false);
    expect(isWedged({ sentAt: at(0), turnAt: null, active: false }, t0 + WEDGED_AFTER_MS * 3)).toBe(true);
  });
});

describe("a thread's earlier sessions", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
  });

  it("calls an open turn wedged once a message sent into it never reached its stream", () => {
    const later = t0 + OPEN_TURN_STALL_MS;
    const open = { sentAt: at(0), turnAt: null, active: true, sentLine: 349 };
    // The stream did not move: nothing took the message in (a paused turn whose run died).
    expect(isWedged(open, later, WEDGED_AFTER_MS, 349)).toBe(true);
    // The turn took it in: a job still working, never cut off.
    expect(isWedged(open, later, WEDGED_AFTER_MS, 351)).toBe(false);
    // Too soon (one long command keeps a working turn quiet for minutes), or nothing known: left alone.
    expect(isWedged(open, t0 + WEDGED_AFTER_MS * 2, WEDGED_AFTER_MS, 349)).toBe(false);
    expect(isWedged(open, later)).toBe(false);
    expect(isWedged({ ...open, sentLine: null }, later, WEDGED_AFTER_MS, 349)).toBe(false);
    // The runtime's notes keep arriving every minute: the stream's own time is what counts.
    expect(isWedged({ ...open, sentAt: at(OPEN_TURN_STALL_MS - 1_000), sentLineAt: at(0) }, later, WEDGED_AFTER_MS, 349)).toBe(true);
  });

  it("keeps the sessions a thread moved off, oldest first, and clears them when it starts over", async () => {
    const rooms = await import("../agent/lib/roomstate");
    await rooms.noteSession("ws", "desk", "s1");
    await rooms.noteSession("ws", "desk", "s1");
    await rooms.noteSession("ws", "desk", "s2");
    expect(await rooms.getRoomState("ws", "desk")).toMatchObject({ sessionId: "s2", sessions: ["s1"] });
    // The watchdog moving it on keeps the one it left.
    await rooms.restartRoom("ws", "desk");
    await rooms.noteSession("ws", "desk", "s3");
    expect(await rooms.getRoomState("ws", "desk")).toMatchObject({ sessionId: "s3", sessions: ["s1", "s2"] });
    await rooms.resetRoom("ws", "desk");
    expect(await rooms.getRoomState("ws", "desk")).toMatchObject({ sessionId: null, sessions: [] });
  });

  it("restarts a room once when two senders find it wedged together", async () => {
    const rooms = await import("../agent/lib/roomstate");
    const from = (await rooms.getRoomState("ws", "twice"))?.generation ?? 0;
    expect(await rooms.restartRoomFrom("ws", "twice", from)).toEqual({ generation: from + 1, restarted: true });
    // The second saw the same stuck generation: it leaves the first one's restart alone.
    expect(await rooms.restartRoomFrom("ws", "twice", from)).toEqual({ generation: from + 1, restarted: false });
    expect(await rooms.getRoomState("ws", "twice")).toMatchObject({ generation: from + 1, restarts: 1 });
  });

  it("remembers when a stream stalled, through the runtime's notes and later sends into the same stall", async () => {
    const rooms = await import("../agent/lib/roomstate");
    await rooms.noteSent("ws", "stall", at(0), 349);
    await rooms.noteSent("ws", "stall", at(60_000));
    await rooms.noteSent("ws", "stall", at(90_000), 349);
    expect(await rooms.getRoomState("ws", "stall")).toMatchObject({ sentAt: at(90_000), sentLine: 349, sentLineAt: at(0) });
    // The stream moved: the clock starts again; a restart clears it.
    await rooms.noteSent("ws", "stall", at(120_000), 352);
    expect(await rooms.getRoomState("ws", "stall")).toMatchObject({ sentLine: 352, sentLineAt: at(120_000) });
    await rooms.noteSent("ws", "stall", at(130_000), null);
    expect(await rooms.getRoomState("ws", "stall")).toMatchObject({ sentLine: null, sentLineAt: null });
    // A fresh session (short stream) or a new turn never inherits the old stall.
    for (const clear of [() => rooms.restartRoom("ws", "stall"), () => rooms.noteTurnStarted("ws", "stall")]) {
      await rooms.noteSent("ws", "stall", at(140_000), 349);
      await clear();
      expect(await rooms.getRoomState("ws", "stall")).toMatchObject({ sentLine: null, sentLineAt: null });
    }
  });
});

describe("predecessorIn", () => {
  it("names the session a new one took over from, and nothing in a fresh room", () => {
    expect(rooms0.predecessorIn(null, "s1")).toBeNull();
    expect(rooms0.predecessorIn({ sessionId: null, sessions: [] }, "s1")).toBeNull();
    // Restarted: the old session moved to the list, the new one has not been noted yet.
    expect(rooms0.predecessorIn({ sessionId: null, sessions: ["s1", "s2"] }, "s3")).toBe("s2");
    // Already noted as current.
    expect(rooms0.predecessorIn({ sessionId: "s3", sessions: ["s1", "s2"] }, "s3")).toBe("s2");
    // eve replaced a stranded session at the same address: the room still names the old one.
    expect(rooms0.predecessorIn({ sessionId: "s2", sessions: ["s1"] }, "s3")).toBe("s2");
  });
});
