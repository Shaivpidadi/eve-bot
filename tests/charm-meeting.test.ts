import { beforeEach, describe, expect, it, vi } from "vitest";

/** A meeting recorded over several connections keeps each part for the one that ends it. */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
});

const MEETING = "m-0123456789ab";

const pair = async (n: number) => {
  const devices = await import("../agent/lib/charm/devices");
  const mac = `AA:BB:CC:DD:EE:0${n}`;
  const client = `5f0e6c1a-1111-4b2b-9c9c-01234567890${n}`;
  await devices.addDevice({ workspaceId: "acme", deviceId: mac, clientId: client, name: `Charm ${n}`, by: "owner" });
  return (await devices.deviceForBoard(mac, client))!.token;
};

const call = async (token: string, init: { method: "GET" | "POST"; body?: unknown; meeting?: string }) => {
  const { charmNotes } = await import("../agent/lib/charm/routes");
  const url = `http://127.0.0.1:4274/bot/v1/charm/notes${init.meeting !== undefined ? `?meeting=${init.meeting}` : ""}`;
  const response = await charmNotes(new Request(url, { method: init.method, headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "127.0.0.2" }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
  return { status: response.status, body: (await response.json()) as { parts?: unknown[]; error?: string } };
};

describe("charm meeting parts", () => {
  it("keeps parts in order, replaces a part sent again, and starts over for a new meeting", async () => {
    const { saveMeetingPart, meetingParts } = await import("../agent/lib/charm/meeting");
    await saveMeetingPart("acme", "d1", MEETING, { n: 2, seconds: 230, transcript: "second" });
    await saveMeetingPart("acme", "d1", MEETING, { n: 1, seconds: 240, transcript: "first" });
    await saveMeetingPart("acme", "d1", MEETING, { n: 2, seconds: 231.7, transcript: "second, again" });
    expect(await meetingParts("acme", "d1", MEETING)).toEqual([
      { n: 1, seconds: 240, transcript: "first" },
      { n: 2, seconds: 231, transcript: "second, again" },
    ]);
    expect(await meetingParts("acme", "d1", "m-another-meeting")).toEqual([]);
    await saveMeetingPart("acme", "d1", "m-another-meeting", { n: 1, seconds: 5, transcript: "new" });
    expect(await meetingParts("acme", "d1", MEETING)).toEqual([]);
    // Another charm's meeting is its own.
    expect(await meetingParts("acme", "d2", "m-another-meeting")).toEqual([]);
  });

  it("refuses what is not a part", async () => {
    const { saveMeetingPart } = await import("../agent/lib/charm/meeting");
    expect(await saveMeetingPart("acme", "d1", "../x", { n: 1, seconds: 1, transcript: "" })).toBe(false);
    expect(await saveMeetingPart("acme", "d1", MEETING, { n: 0, seconds: 1, transcript: "" })).toBe(false);
    expect(await saveMeetingPart("acme", "d1", MEETING, { n: 1, seconds: -1, transcript: "" })).toBe(false);
    expect(await saveMeetingPart("acme", "d1", MEETING, { n: 1, seconds: 1, transcript: "x".repeat(200_001) })).toBe(false);
  });

  it("is reached with the charm's own token, and only its own meeting", async () => {
    const [one, two] = [await pair(1), await pair(2)];
    expect((await call("nope", { method: "GET", meeting: MEETING })).status).toBe(401);
    expect((await call(one, { method: "POST", body: { meeting: MEETING, n: 1, seconds: 240, transcript: "hello" } })).status).toBe(200);
    expect((await call(one, { method: "POST", body: { meeting: MEETING, n: "1" } })).status).toBe(400);
    expect((await call(one, { method: "GET" })).status).toBe(400);
    expect((await call(one, { method: "GET", meeting: MEETING })).body.parts).toEqual([{ n: 1, seconds: 240, transcript: "hello" }]);
    expect((await call(two, { method: "GET", meeting: MEETING })).body.parts).toEqual([]);
  });
});
