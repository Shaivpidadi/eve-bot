import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { packetsFromOgg } from "../agent/lib/charm/ogg";
import { APOLOGY, CharmSession, NOTES_START, moodForWords, noteSummary } from "../agent/lib/charm/session";
import { LIMITS, realTimers, type CharmHub, type HubEvent } from "../agent/lib/charm/types";

/** The charm session state machine (plan C1.4), on fake timers with a fake socket, voice and hub. */
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const replying = (events: HubEvent[]): CharmHub => ({
  async *answer() {},
  news: async () => ({ said: [], end: 0 }),
  position: () => 0,
  async *turn() {
    for (const event of events) yield event;
  },
});

function rig(options: { words?: string; packets?: number; hub?: CharmHub } = {}) {
  const texts: Record<string, unknown>[] = [];
  const binary: number[] = [];
  const closed: string[] = [];
  const heard: number[][] = [];
  const spoken: string[] = [];
  const socket = {
    sendText: (text: string) => texts.push(JSON.parse(text)),
    sendBinary: () => binary.push(Date.now()),
    close: (_code: number, reason: string) => closed.push(reason),
  };
  const voice = {
    transcribe: async (ogg: Uint8Array) => (heard.push(packetsFromOgg(ogg).packets.map((p) => p[1]!)), options.words ?? "what's next"),
    speak: async (text: string) => (spoken.push(text), Array.from({ length: options.packets ?? 2 }, () => new Uint8Array([0xf8]))),
  };
  const hub = options.hub ?? replying([{ kind: "engine", name: "Claude" }, { kind: "text", delta: "Hi there. Second one." }, { kind: "done" }]);
  const reports: unknown[] = [];
  const session = new CharmSession(socket, voice, hub, realTimers, "sess_1", (error) => reports.push(error));
  return { session, texts, binary, closed, heard, spoken, reports };
}

async function talk(r: ReturnType<typeof rig>) {
  r.session.onText(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  r.session.onText('{"type":"listen","state":"start","mode":"manual"}');
  for (let i = 0; i < 3; i += 1) r.session.onBinary(new Uint8Array([0xf8, i]));
  r.session.onText('{"type":"listen","state":"stop"}');
  await vi.advanceTimersByTimeAsync(1_000);
}

describe("CharmSession", () => {
  it("records a meeting in notes mode, keeps the line open, and asks HQ to write it up", async () => {
    const asked: string[] = [];
    const hub: CharmHub = { ...replying([]), async *turn(words) { asked.push(words); yield { kind: "text", delta: "Saved." }; yield { kind: "done" }; } };
    const r = rig({ hub, words: "we ship on friday" });
    r.session.onText(JSON.stringify({ type: "hello", version: 1 }));
    r.session.onText('{"type":"listen","state":"start","mode":"manual"}');
    r.session.onText('{"type":"notes","state":"start"}');
    expect(r.session.state).toBe("notes");
    // Real speech, round and round: a chunk with no voice in it is skipped, whenever the meter loads.
    const speech = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "noise-speech-noise-16k-60ms.ogg")))).packets;
    for (let i = 0; i < 600; i += 1) r.session.onBinary(speech[i % speech.length]!);
    r.session.onText('{"type":"listen","state":"start","mode":"manual"}');   // ignored: still the meeting
    await vi.advanceTimersByTimeAsync(65_000);
    expect(r.closed).toEqual([]);   // no idle close mid-meeting
    expect(r.texts.filter((t) => t.type === "notes" && t.state === "live")).toHaveLength(2);
    r.session.onText('{"type":"notes","state":"stop"}');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.texts).toContainEqual(expect.objectContaining({ type: "caption", text: "Writing notes..." }));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^Meeting notes from the charm, under a minute recorded\. This is a new meeting/);
    expect(asked[0]).toContain("we ship on friday we ship on friday");   // two chunks: 500 packets, then 100
    expect(r.spoken).toContain("Saved.");
    const savedAt = r.texts.findIndex((t) => t.type === "notes" && t.state === "saved");
    const stopAt = r.texts.findIndex((t) => t.type === "tts" && t.state === "stop");
    expect(savedAt).toBeGreaterThan(-1);
    expect(savedAt).toBeLessThan(stopAt);
    expect(r.texts[savedAt]).toMatchObject({ type: "notes", state: "saved", seconds: 36, summary: "Saved." });
    expect(r.texts[savedAt + 1]).toMatchObject({ type: "llm", emotion: "sparkle" });
  });

  it("sends notes saved/empty/failed outcomes, skips HQ on empty stop or close, and never sends failed on abort", async () => {
    expect(noteSummary("Saving your note now. Saved \u2014 the launch moves to Friday.")).toBe("The launch moves to Friday.");
    expect(noteSummary("Saved - release 2.4 ships Friday.")).toBe("Release 2.4 ships Friday.");
    expect(noteSummary(`Saved: ${"word ".repeat(30)}end.`).length).toBeLessThanOrEqual(90);
    expect(noteSummary(`Saved: ${"word ".repeat(30)}end.`)).toMatch(/^Word .*\.\.\.$/);

    const speech = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "noise-speech-noise-16k-60ms.ogg")))).packets;
    const run = async (opts: { words?: string; hub?: CharmHub; packets?: Uint8Array[]; end: "stop" | "abort" | "close" }) => {
      const r = rig({ words: opts.words, hub: opts.hub });
      r.session.onText(JSON.stringify({ type: "hello", version: 1 }));
      r.session.onText('{"type":"notes","state":"start"}');
      for (const p of opts.packets ?? []) r.session.onBinary(p);
      if (opts.end === "close") {
        r.session.onClose();
      } else {
        r.session.onText('{"type":"notes","state":"stop"}');
        if (opts.end === "abort") r.session.onText('{"type":"abort","reason":"button"}');
      }
      await vi.advanceTimersByTimeAsync(2_000);
      return r;
    };

    // Saved with pre-tool preamble: uses text after the last tool call, last sentence, capitalised.
    const preambleHub = replying([
      { kind: "text", delta: "Saving your note now - launch moving to Friday, Sam on the blog post" },
      { kind: "call", name: "write_file" },
      { kind: "text", delta: "Saved \u2014 the launch moves to Friday." },
      { kind: "done" },
    ]);
    const saved = await run({ hub: preambleHub, words: "launch moves to friday", packets: speech, end: "stop" });
    expect(saved.texts).toContainEqual(expect.objectContaining({ type: "notes", state: "saved", summary: "The launch moves to Friday." }));

    // Empty stop: sends state "empty", skips HQ and TTS completely.
    const askedEmpty: string[] = [];
    const emptyHub: CharmHub = { ...replying([]), async *turn(w) { askedEmpty.push(w); yield { kind: "done" }; } };
    const empty = await run({ hub: emptyHub, end: "stop" });
    expect(empty.texts).toContainEqual(expect.objectContaining({ type: "notes", state: "empty", seconds: 0 }));
    expect(askedEmpty).toEqual([]);
    expect(empty.spoken).toEqual([]);
    expect(empty.texts.some((t) => t.type === "tts")).toBe(false);

    // Failed stop: sends state "failed".
    const failingHub: CharmHub = { ...replying([]), /* eslint-disable-next-line require-yield */ async *turn() { throw new Error("hub down"); } };
    const failed = await run({ hub: failingHub, words: "ship friday", packets: speech, end: "stop" });
    expect(failed.texts).toContainEqual(expect.objectContaining({ type: "notes", state: "failed" }));

    // Aborted stop: sends neither saved nor failed.
    const slowHub: CharmHub = { ...replying([]), async *turn() { await new Promise((res) => setTimeout(res, 10_000)); yield { kind: "done" }; } };
    const aborted = await run({ hub: slowHub, words: "ship friday", packets: speech, end: "abort" });
    expect(aborted.texts.some((t) => t.type === "notes" && (t.state === "saved" || t.state === "failed"))).toBe(false);

    // onClose with empty transcript skips hub.turn; with speech still sends to HQ.
    const askedClose: string[] = [];
    const closeHub: CharmHub = { ...replying([]), async *turn(w) { askedClose.push(w); yield { kind: "done" }; } };
    await run({ hub: closeHub, end: "close" });
    expect(askedClose).toEqual([]);
    await run({ hub: closeHub, words: "ship friday", packets: speech, end: "close" });
    expect(askedClose).toHaveLength(1);
  });

  it("starts notes on the board when asked to take notes, and sends HQ nothing", async () => {
    const asked: string[] = [];
    const hub: CharmHub = { ...replying([]), async *turn(words) { asked.push(words); yield { kind: "done" }; } };
    const r = rig({ hub, words: "Could you take some notes?" });
    await talk(r);
    expect(r.texts).toContainEqual(expect.objectContaining({ type: "notes", state: "start" }));
    expect(asked).toEqual([]);
    expect(NOTES_START.test("take notes")).toBe(true);
    expect(NOTES_START.test("start taking meeting notes")).toBe(true);
    expect(NOTES_START.test("what did my notes say")).toBe(false);
  });

  it("tells the board it is still thinking through a long turn, which it would otherwise hang up on after 120 s", async () => {
    const slow: CharmHub = {
      ...replying([]),
      async *turn() {
        await new Promise((resolve) => setTimeout(resolve, 100_000));
        yield { kind: "text", delta: "Done." };
        yield { kind: "done" };
      },
    };
    const r = rig({ hub: slow });
    await talk(r);
    const working = () => r.texts.filter((t) => t.type === "llm" && (t.emotion === "thinking" || t.emotion === "overwhelmed")).length;
    const first = working();
    await vi.advanceTimersByTimeAsync(95_000);
    expect(working() - first).toBe(4);   // overwhelmed at 15 s, then nudges at 30, 60 and 90 s
    expect(r.texts.filter((t) => t.type === "llm" && t.emotion === "overwhelmed")).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(working() - first).toBe(4);   // none once it answered
    expect(r.texts.at(-1)).toMatchObject({ type: "llm", emotion: "sparkle" });
  });

  it("sends loving on praise, overwhelmed on stress or 3+ tools, and sparkle after a hard turn", async () => {
    expect(moodForWords("Thank you so much!")).toBe("loving");
    expect(moodForWords("No thanks, I'm good.")).toBeNull();
    expect(moodForWords("Thanks, but that's wrong.")).toBeNull();
    expect(moodForWords("I'm so overwhelmed with too many meetings.")).toBe("overwhelmed");
    expect(moodForWords("Not stressed at all.")).toBeNull();

    const praised = rig({ words: "Thanks, you're awesome!" });
    await talk(praised);
    expect(praised.texts.slice(-2)).toMatchObject([{ type: "tts", state: "stop" }, { type: "llm", emotion: "loving" }]);

    const brushedOff = rig({ words: "No thanks." });
    await talk(brushedOff);
    expect(brushedOff.texts.some((t) => t.type === "llm" && t.emotion === "loving")).toBe(false);

    const stressed = rig({ words: "I'm so stressed out today." });
    await talk(stressed);
    expect(stressed.texts.slice(-2)).toMatchObject([{ type: "tts", state: "stop" }, { type: "llm", emotion: "overwhelmed" }]);

    const busy = rig({
      hub: replying([
        { kind: "call", name: "web_search" },
        { kind: "call", name: "read_file" },
        { kind: "call", name: "write_file" },
        { kind: "text", delta: "All done." },
        { kind: "done" },
      ]),
    });
    await talk(busy);
    const faces = busy.texts.filter((t) => t.type === "llm").map((t) => t.emotion);
    expect(faces).toEqual(["thinking", "overwhelmed", "sparkle"]);
    expect(busy.texts.slice(-2)).toMatchObject([{ type: "tts", state: "stop" }, { type: "llm", emotion: "sparkle" }]);
  });

  it("answers hello with our audio, ignores everything before it, and closes a socket that never says hello", async () => {
    const r = rig();
    r.session.onText('{"type":"listen","state":"start"}');
    expect(r.session.state).toBe("hello");
    r.session.onText(JSON.stringify({ type: "hello", version: 1 }));
    expect(r.texts[0]).toMatchObject({ type: "hello", session_id: "sess_1", audio_params: { sample_rate: 24000, frame_duration: 20 } });
    const silent = rig();
    await vi.advanceTimersByTimeAsync(LIMITS.helloMs);
    expect(silent.closed).toEqual(["no hello"]);
  });

  it("turns a board with MCP to its dark theme at hello", () => {
    const r = rig();
    r.session.onText(JSON.stringify({ type: "hello", version: 1, features: { mcp: true } }));
    expect(r.texts[1]).toMatchObject({ type: "mcp", payload: { method: "tools/call", params: { name: "self.screen.set_theme", arguments: { theme: "dark" } } } });
    const plain = rig();
    plain.session.onText(JSON.stringify({ type: "hello", version: 1 }));
    expect(plain.texts.some((t) => t.type === "mcp")).toBe(false);
  });

  it("hears a press, shows the words, thinks, speaks the reply and goes idle", async () => {
    const r = rig();
    await talk(r);
    expect(r.heard).toEqual([[0, 1, 2]]);
    expect(r.spoken).toEqual(["Hi there.", "Second one."]);
    expect(r.texts.map((t) => `${t.type}:${t.state ?? t.text ?? ""}`)).toEqual(["hello:", "stt:what's next", "llm:🤔", "tts:start", "tts:sentence_start", "tts:sentence_start", "tts:stop"]);
    expect(r.session.state).toBe("idle");
  });

  it("stops speaking on abort and on a new press, and drops audio sent while not listening", async () => {
    const r = rig({ packets: 500 });
    r.session.onBinary(new Uint8Array([1]));
    await talk(r);
    expect(r.heard).toEqual([[0, 1, 2]]);
    r.session.onText('{"type":"abort","reason":"wake_word_detected"}');
    const sent = r.binary.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.binary.length).toBe(sent);
    expect(r.texts.at(-1)).toMatchObject({ type: "tts", state: "stop" });
    expect(r.session.state).toBe("idle");
  });

  it("waits 8 s for speech after a tap, and 10 s for a follow-up after a reply", async () => {
    const quiet = (r: ReturnType<typeof rig>, packets: number) => {
      r.session.onText('{"type":"listen","state":"start","mode":"auto"}');
      for (let i = 0; i < packets; i += 1) r.session.onBinary(new Uint8Array([0xbb, 1, 2]));
    };
    const tap = rig();
    tap.session.onText(JSON.stringify({ type: "hello", version: 1 }));
    quiet(tap, 132);
    expect(tap.closed).toEqual([]);
    quiet(tap, 134);
    expect(tap.closed).toEqual(["no speech"]);
    const after = rig();
    await talk(after);
    quiet(after, 160);   // 9.6 s: still listening (a tap's 8 s would have ended it)
    expect(after.closed).toEqual([]);
    for (let i = 0; i < 8; i += 1) after.session.onBinary(new Uint8Array([0xbb, 1, 2]));
    expect(after.closed).toEqual(["no speech"]);
  });

  it("listens on after a sound that held no words (the board's own alert beep), rather than leave it unheard", async () => {
    const r = rig({ words: "" });
    r.session.onText(JSON.stringify({ type: "hello", version: 1 }));
    r.session.onText('{"type":"listen","state":"start","mode":"auto"}');
    const recorded = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "noise-speech-noise-16k-60ms.ogg")))).packets;
    for (const packet of recorded) if (r.session.state === "listening") r.session.onBinary(packet);
    await vi.advanceTimersByTimeAsync(100);
    expect(r.heard).toHaveLength(1);
    expect(r.session.state).toBe("listening");
    r.session.onBinary(recorded[0]!);
    expect(r.texts.some((t) => t.type === "stt")).toBe(false);
    expect(r.closed).toEqual([]);
  });

  it("listens on after sounds without words for 8 s in all, not 8 s more per knock", async () => {
    const r = rig({ words: "" });
    r.session.onText(JSON.stringify({ type: "hello", version: 1 }));
    r.session.onText('{"type":"listen","state":"start","mode":"auto"}');
    const recorded = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "noise-speech-noise-16k-60ms.ogg")))).packets;
    // Knock after knock, each heard as nothing: the listening ends within the one window.
    for (let round = 0; round < 6 && r.session.state === "listening"; round += 1) {
      for (const packet of recorded) if (r.session.state === "listening") r.session.onBinary(packet);
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(r.heard.length).toBeLessThan(6);
    // Let go as no speech, so the board's mic is not left open; nothing was cut, so nothing is reported.
    expect(r.closed).toEqual(["no speech"]);
    expect(r.reports).toEqual([]);
    // A new press later starts its own window.
    const again = rig({ words: "" });
    again.session.onText(JSON.stringify({ type: "hello", version: 1 }));
    again.session.onText('{"type":"listen","state":"start","mode":"auto"}');
    for (const packet of recorded) if (again.session.state === "listening") again.session.onBinary(packet);
    await vi.advanceTimersByTimeAsync(100);
    expect(again.session.state).toBe("listening");
  });

  it("runs no turn for silence, and closes after 45 s idle", async () => {
    const r = rig({ words: "  " });
    await talk(r);
    expect(r.spoken).toEqual([]);
    expect(r.texts.map((t) => t.type)).toEqual(["hello"]);
    await vi.advanceTimersByTimeAsync(LIMITS.idleMs);
    expect(r.closed).toEqual(["idle"]);
    expect(r.session.state).toBe("closed");
  });

  it("apologises out loud when the hub fails", async () => {
    const r = rig({
      hub: {
        async *answer() {},
        news: async () => ({ said: [], end: 0 }),
        position: () => 0,
        // eslint-disable-next-line require-yield
        async *turn() {
          throw new Error("hub down");
        },
      },
    });
    await talk(r);
    expect(r.spoken).toEqual([APOLOGY]);
    expect(r.session.state).toBe("idle");
  });

  it("shows the answer as text and ends the turn when speech itself fails, so neither the answer nor the device is left waiting", async () => {
    const r = rig();
    const reports: unknown[] = [];
    const voice = { transcribe: async () => "hello", speak: async () => Promise.reject(new Error("422 no opus")) };
    const session = new CharmSession({ sendText: (t: string) => r.texts.push(JSON.parse(t)), sendBinary: () => undefined, close: () => undefined }, voice, replying([{ kind: "text", delta: "Hi." }, { kind: "done" }]), realTimers, "s", (e) => reports.push(e));
    session.onText('{"type":"hello"}');
    session.onText('{"type":"listen","state":"start","mode":"manual"}');
    session.onBinary(new Uint8Array([0xf8]));
    session.onText('{"type":"listen","state":"stop"}');
    await vi.advanceTimersByTimeAsync(1_000);
    const tts = r.texts.filter((t) => t.type === "tts").map((t) => `${t.state}${t.text ? `:${t.text}` : ""}`);
    expect(tts).toEqual(["start", "sentence_start:Hi.", "stop"]);
    expect(reports.length).toBe(1);
    // And on the face, which shows no conversation: as an alert.
    expect(r.texts.find((t) => t.type === "alert")).toMatchObject({ status: "Could not speak", message: "Hi.", emotion: "sad" });
    expect(session.state).toBe("idle");
  });

  it("holds news that comes while it listens until the turn is over, so its chime is never heard as words", async () => {
    const r = rig();
    r.session.onText(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
    r.session.onText('{"type":"listen","state":"start","mode":"manual"}');
    r.session.notify({ type: "alert", status: "While you were away", message: "Done.", emotion: "happy" });
    expect(r.texts.some((t) => t.type === "alert")).toBe(false);
    r.session.onBinary(new Uint8Array([0xf8, 1]));
    r.session.onText('{"type":"listen","state":"stop"}');
    await vi.advanceTimersByTimeAsync(2_000);
    const order = r.texts.map((t) => (t.type === "tts" ? `tts:${t.state}` : t.type));
    expect(order.slice(-2)).toEqual(["tts:stop", "alert"]);
  });

  it("holds news a moment after hello, so a press that connects to talk never hears its chime", async () => {
    const r = rig();
    r.session.onText(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
    r.session.notify({ type: "alert", status: "While you were away", message: "Done.", emotion: "happy" });
    r.session.onText('{"type":"listen","state":"start","mode":"manual"}');   // the press, just after
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.texts.some((t) => t.type === "alert")).toBe(false);   // still listening: held for after the turn
    const quiet = rig();   // a check-in: nobody asks to listen, the news shows
    quiet.session.onText(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
    quiet.session.notify({ type: "alert", status: "While you were away", message: "Done.", emotion: "happy" });
    expect(quiet.texts.some((t) => t.type === "alert")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(quiet.texts.filter((t) => t.type === "alert")).toHaveLength(1);
  });

  it("asks the hub to follow through only on a reply from a turn that called no tool", async () => {
    const checked: string[] = [];
    const hub = (events: HubEvent[]): CharmHub => ({ ...replying(events), followThrough: async (reply: string) => void checked.push(reply) });
    const r1 = rig({ hub: hub([{ kind: "text", delta: "Committing that now." }, { kind: "done" }]) });
    await talk(r1);
    const r2 = rig({ hub: hub([{ kind: "call" }, { kind: "text", delta: "Done." }, { kind: "done" }]) });
    await talk(r2);
    expect(checked).toEqual(["Committing that now."]);
  });

  it("shows what HQ is doing while it works, by the tool it called, and nothing for a tool not worth a word", async () => {
    const r = rig({ hub: replying([{ kind: "call", name: "notify" }, { kind: "call", name: "mcp_local__mac_run" }, { kind: "call" }, { kind: "text", delta: "Done." }, { kind: "call", name: "web_search" }, { kind: "done" }]) });
    await talk(r);
    expect(r.texts.filter((t) => t.type === "caption")).toEqual([expect.objectContaining({ type: "caption", text: "Using your Mac..." })]);   // none once it is talking
  });

  it("lets go of a sound the model doubts was speech in the follow-up window, never a word it is sure of", async () => {
    const heard: Record<string, unknown>[] = [{ text: "What's next?", noSpeech: 0.01, logprob: -0.3 }, { text: "Bop bop.", noSpeech: 0.72, logprob: -1.3 }, { text: "Thanks.", noSpeech: 0.03, logprob: -0.77 }];
    const turns: string[] = [];
    const lines: string[] = [];
    const voice = { transcribe: async () => heard.shift() as { text: string }, speak: async () => [new Uint8Array([0xf8])] };
    const hub: CharmHub = { ...replying([]), async *turn(words) { turns.push(words); yield { kind: "call" }; yield { kind: "text", delta: "Sure." }; yield { kind: "done" }; } };
    const session = new CharmSession({ sendText: () => undefined, sendBinary: () => undefined, close: () => undefined }, voice, hub, realTimers, "s", undefined, undefined, undefined, (line) => lines.push(line));
    session.onText('{"type":"hello"}');
    for (let press = 0; press < 3; press += 1) {
      session.onText('{"type":"listen","state":"start","mode":"manual"}');
      session.onBinary(new Uint8Array([0xf8]));
      session.onText('{"type":"listen","state":"stop"}');
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(turns).toEqual(["What's next?", "Thanks."]);
    expect(lines.some((line) => line.includes('let go of a sound heard as "Bop bop."'))).toBe(true);
  });

  it("logs one line per turn on where its time went: hearing, HQ's first sentence, the voice", async () => {
    const lines: string[] = [];
    const slow = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const voice = { transcribe: async () => (await slow(4_000), "hello"), speak: async () => (await slow(500), [new Uint8Array([0xf8])]) };
    const hub: CharmHub = { ...replying([]), async *turn() { await slow(1_500); yield { kind: "text", delta: "Hi." }; yield { kind: "done" }; } };
    const session = new CharmSession({ sendText: () => undefined, sendBinary: () => undefined, close: () => undefined }, voice, hub, realTimers, "s", undefined, undefined, undefined, (line) => lines.push(line));
    session.onText('{"type":"hello"}');
    session.onText('{"type":"listen","state":"start","mode":"manual"}');
    session.onBinary(new Uint8Array([0xf8]));
    session.onText('{"type":"listen","state":"stop"}');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lines.filter((line) => line.startsWith("turn "))).toEqual(["turn (1 packets): heard 4.0s, model -, first sentence 5.5s, voice 6.0s, done 6.0s"]);
    // And when the board was told speech was over, to see a board left speaking.
    expect(lines).toContain("speech stop sent (speaking)");
  });
});
