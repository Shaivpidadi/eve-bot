import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { packetsFromOgg } from "../agent/lib/charm/ogg";
import { CharmSession, LISTEN_GRACE_MS } from "../agent/lib/charm/session";
import { realTimers, type CharmHub, type HubEvent } from "../agent/lib/charm/types";

/** A charm session in the firmware's auto mode: the server hears when the person is done (plan C0.5). */
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const PACKETS = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "noise-speech-noise-16k-60ms.ogg")))).packets;

function rig() {
  const turns: string[] = [];
  const closed: string[] = [];
  const heard: number[] = [];
  const hub: CharmHub = {
    async *answer() {},
    news: async () => ({ said: [], end: 0 }),
    position: () => 0,
    async *turn(words): AsyncGenerator<HubEvent> {
      turns.push(words);
      yield { kind: "text", delta: "Tokyo." };
      yield { kind: "done" };
    },
  };
  const voice = { transcribe: async (ogg: Uint8Array) => (heard.push(packetsFromOgg(ogg).packets.length), "capital of Japan"), speak: async () => [new Uint8Array([1])] };
  const socket = { sendText: () => undefined, sendBinary: () => undefined, close: (_code: number, reason: string) => closed.push(reason) };
  const session = new CharmSession(socket, voice, hub, realTimers, "s");
  session.onText('{"type":"hello"}');
  return { session, turns, closed, heard };
}

describe("auto mode", () => {
  it("answers once the person has stopped, without waiting for listen stop", async () => {
    const r = rig();
    r.session.onText('{"type":"listen","state":"start","mode":"auto"}');
    for (const packet of PACKETS) r.session.onBinary(packet);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.turns).toEqual(["capital of Japan"]);
    // Up to the end of speech plus 1.2 s, not the trailing noise.
    expect(r.heard[0]).toBeGreaterThan(100);
    expect(r.heard[0]).toBeLessThan(116);
  });

  it("ends a listen the board sends no audio for, so the charm is never left deaf to its wake word", async () => {
    const r = rig();
    r.session.onText('{"type":"listen","state":"start","mode":"auto"}');
    await vi.advanceTimersByTimeAsync(8_000 + LISTEN_GRACE_MS + 1);
    expect(r.closed).toEqual(["no speech"]);
  });

  it("never cuts a turn short with that clock, however long the answer takes", async () => {
    const r = rig();
    r.session.onText('{"type":"listen","state":"start","mode":"auto"}');
    for (const packet of PACKETS) r.session.onBinary(packet);
    await vi.advanceTimersByTimeAsync(8_000 + LISTEN_GRACE_MS + 1);
    expect(r.turns).toEqual(["capital of Japan"]);
    expect(r.closed).toEqual([]);
  });

  it("closes when nothing is said, so the device can sleep", async () => {
    const r = rig();
    r.session.onText('{"type":"listen","state":"start","mode":"auto"}');
    for (let i = 0; i < 140; i += 1) r.session.onBinary(PACKETS[i % 20]!);
    expect(r.closed).toEqual(["no speech"]);
    expect(r.turns).toEqual([]);
  });

  it("leaves hold-to-talk alone: manual mode waits for listen stop", async () => {
    const r = rig();
    r.session.onText('{"type":"listen","state":"start","mode":"manual"}');
    for (const packet of PACKETS) r.session.onBinary(packet);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.turns).toEqual([]);
    r.session.onText('{"type":"listen","state":"stop"}');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.turns).toEqual(["capital of Japan"]);
  });

  it("listens on after a reply in realtime mode, where the board says nothing as its voice ends", async () => {
    const r = rig();
    r.session.onText('{"type":"listen","state":"start","mode":"realtime"}');
    for (const packet of PACKETS) r.session.onBinary(packet);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.turns).toEqual(["capital of Japan"]);
    expect(r.session.state).toBe("listening");
  });

  it("hears a person who talks over the reply from their first word", async () => {
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const heard: number[] = [];
    const hub: CharmHub = {
      async *answer() {},
      news: async () => ({ said: [], end: 0 }),
      position: () => 0,
      async *turn(): AsyncGenerator<HubEvent> {
        yield { kind: "text", delta: "Tokyo is the capital. " };
        await held;
        yield { kind: "done" };
      },
    };
    const voice = { transcribe: async (ogg: Uint8Array) => (heard.push(packetsFromOgg(ogg).packets.length), "capital of Japan"), speak: async () => [new Uint8Array([1])] };
    const session = new CharmSession({ sendText: () => undefined, sendBinary: () => undefined, close: () => undefined }, voice, hub, realTimers, "s");
    session.onText('{"type":"hello"}');
    session.onText('{"type":"listen","state":"start","mode":"realtime"}');
    for (const packet of PACKETS) session.onBinary(packet);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.state).toBe("speaking");
    for (const packet of PACKETS.slice(0, 30)) session.onBinary(packet);   // said over the reply, before the board knew
    session.onText('{"type":"listen","state":"start","mode":"realtime"}');
    for (const packet of PACKETS.slice(30)) session.onBinary(packet);
    await vi.advanceTimersByTimeAsync(1_000);
    release();
    expect(heard).toHaveLength(2);
    expect(heard[1]).toBeGreaterThan(heard[0]! - 30 + 9);   // what was said before the listen came with it
  });
});
