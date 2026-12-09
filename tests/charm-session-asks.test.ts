import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CharmSession, withoutWake } from "../agent/lib/charm/session";
import { realTimers, type CharmAsk, type CharmHub, type HubEvent } from "../agent/lib/charm/types";

/** A charm session when its turn waits on a question or an approval (plan C5.2). */
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const QUESTION: CharmAsk = { requestId: "q1", type: "question", prompt: "Which calendar?", options: [{ id: "w", label: "Work" }, { id: "h", label: "Home" }] };
const APPROVAL: CharmAsk = { requestId: "a1", type: "approval", prompt: "Send it?", title: "Send email to Dana", options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }] };
const MAC: CharmAsk = { requestId: "m1", type: "approval", prompt: "Approve Write TODO.md in notes-repo on the Mac?", title: "Approve Write TODO.md in notes-repo on the Mac?", options: APPROVAL.options };

function rig(ask: CharmAsk, heard: string[], open: CharmAsk[] = []) {
  const texts: Record<string, unknown>[] = [];
  const spoken: string[] = [];
  const answers: unknown[] = [];
  const turns: string[] = [];
  const hub: CharmHub = {
    news: async () => ({ said: [], end: 0 }),
    position: () => 0,
    async *turn(words): AsyncGenerator<HubEvent> {
      turns.push(words);
      yield { kind: "ask", ask };
      yield { kind: "done" };
    },
    async *answer(requestId, response): AsyncGenerator<HubEvent> {
      answers.push({ requestId, ...response });
      yield { kind: "text", delta: "Work it is." };
      yield { kind: "done" };
    },
  };
  const voice = { transcribe: async () => heard.shift() ?? "", speak: async (text: string) => (spoken.push(text), [new Uint8Array([1])]) };
  const socket = { sendText: (text: string) => texts.push(JSON.parse(text)), sendBinary: () => undefined, close: () => undefined };
  const session = new CharmSession(socket, voice, hub, realTimers, "s", undefined, undefined, async () => open);
  session.onText('{"type":"hello"}');
  const press = async () => {
    session.onText('{"type":"listen","state":"start","mode":"manual"}');
    session.onBinary(new Uint8Array([0xf8]));
    session.onText('{"type":"listen","state":"stop"}');
    await vi.advanceTimersByTimeAsync(1_000);
  };
  const tap = async (word: string) => {
    session.onText(`{"type":"listen","state":"detect","text":"${word}"}`);
    session.onText('{"type":"listen","state":"start","mode":"auto"}');
    await vi.advanceTimersByTimeAsync(1_000);
  };
  return { press, tap, spoken, answers, turns, texts, session };
}

describe("asks in a charm session", () => {
  it("says Okay when an answered sign-off brings back nothing to say, so the board leaves its turn", async () => {
    const signOff: CharmAsk = { requestId: "s1", type: "question", prompt: "HQ finished it but needs you.", options: [{ id: "approve", label: "Approve" }, { id: "revise", label: "Send back" }] };
    const r = rig(QUESTION, ["Approve."], [signOff]);
    (r as unknown as { session: { hub: CharmHub } }).session.hub.answer = async function* () {
      yield { kind: "done" } as HubEvent;
    };
    await r.press();
    expect(r.spoken).toEqual(["Okay."]);
    expect(r.texts.filter((t) => t.type === "tts").map((t) => t.state)).toEqual(["start", "sentence_start", "stop"]);
  });


  it("never takes the wake word alone as the answer: a pause after it, then the yes, approves", async () => {
    const r = rig(QUESTION, ["Hi, E.S.P.", "Hi ESP, approve."], [MAC]);
    r.session.onText('{"type":"listen","state":"detect","text":"Hi,ESP"}');
    await r.press();
    expect(r.spoken).toEqual([]);
    expect(r.answers).toEqual([]);
    await r.press();
    expect(r.answers).toEqual([{ requestId: "m1", optionId: "approve" }]);
    expect(withoutWake("Hi, ESP. What's next?", "Hi,ESP")).toBe("What's next?");
    expect(withoutWake("Highest tide today?", "Hi,ESP")).toBe("Highest tide today?");
  });


  it("answers an approval still waiting in the room before any new request, and never queues one behind it", async () => {
    const r = rig(QUESTION, ["what's the weather", "yes, go ahead"], [MAC]);
    await r.press();
    expect(r.turns).toEqual([]);
    expect(r.spoken).toEqual(["Write TODO.md in notes-repo on the Mac. Say approve or deny, or tap."]);
    expect(r.texts).toContainEqual(expect.objectContaining({ type: "alert", status: "Approve?", message: "Write TODO.md in notes-repo on the Mac" }));
    await r.press();
    expect(r.answers).toEqual([{ requestId: "m1", optionId: "approve" }]);
  });

  it("keeps its place in the room before an approval still open, so a later visit finds it", async () => {
    const r = rig(QUESTION, ["yes"]);
    r.session.offer({ ...MAC, cursor: 57 });
    expect(r.session.openAskCursor()).toBe(57);
    await r.press();
    expect(r.answers).toEqual([{ requestId: "m1", optionId: "approve" }]);
    expect(r.session.openAskCursor()).toBeNull();
  });

  it("takes a tap on Approve or Deny, and says so when nothing waits", async () => {
    const r = rig(QUESTION, [], [MAC]);
    await r.tap("deny");
    expect(r.answers).toEqual([{ requestId: "m1", optionId: "deny" }]);
    expect(r.texts.some((t) => t.type === "stt")).toBe(false);
    const none = rig(QUESTION, []);
    await none.tap("approve");
    expect(none.spoken).toEqual(["Nothing is waiting for your OK now."]);
    expect(none.turns).toEqual([]);
  });

  it("hears the next press after a tapped answer is cut short by the button below", async () => {
    const r = rig(QUESTION, ["what time is it"], [MAC]);
    (r as unknown as { session: { hub: CharmHub } }).session.hub.answer = async function* (_id, _response, signal) {
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      yield { kind: "done" } as HubEvent;
    };
    await r.tap("approve");
    r.session.onText('{"type":"abort"}');
    await vi.advanceTimersByTimeAsync(1_000);
    await r.press();
    expect(r.texts.filter((t) => t.type === "stt").map((t) => t.text)).toEqual(["what time is it"]);
  });

  it("stops a turn still speaking when Approve is tapped, so two turns never share the speaker", async () => {
    const r = rig(QUESTION, ["send the notes"], [MAC]);
    let cut = false;
    (r as unknown as { session: { hub: CharmHub } }).session.hub.turn = async function* (_words, signal) {
      yield { kind: "text", delta: "Working on it." } as HubEvent;
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      cut = true;
      yield { kind: "done" } as HubEvent;
    };
    (r as unknown as { session: { waiting: () => Promise<CharmAsk[]> } }).session.waiting = async () => [];
    await r.press();
    await r.tap("approve");
    expect(cut).toBe(true);
  });

  it("gives the speech server a signal, so a stalled one cannot hold the turn", async () => {
    const r = rig(QUESTION, []);
    let given: AbortSignal | undefined;
    (r as unknown as { session: { voice: { transcribe: (ogg: Uint8Array, signal?: AbortSignal) => Promise<string> } } }).session.voice.transcribe = async (_ogg, signal) => ((given = signal), "");
    await r.press();
    expect(given).toBeInstanceOf(AbortSignal);
  });

  it("never sends a bare yes or no as a request when nothing waits, so it cannot reach HQ late", async () => {
    const r = rig(QUESTION, ["Yes, approved.", "No.", "yes, turn the lights on"]);
    await r.press();
    await r.press();
    expect(r.spoken).toEqual(["Nothing is waiting for your OK now.", "Nothing is waiting for your OK now."]);
    expect(r.turns).toEqual([]);
    await r.press();
    expect(r.turns).toEqual(["yes, turn the lights on"]);
  });

  it("reads a question's options, asks again when unclear, and answers by voice", async () => {
    const r = rig(QUESTION, ["what's on my calendar", "hmm", "the work one"]);
    await r.press();
    expect(r.spoken).toEqual(["Which calendar? Say Work or Home."]);
    await r.press();
    expect(r.spoken.at(-1)).toBe("Which calendar? Say Work or Home.");
    expect(r.answers).toEqual([]);
    await r.press();
    expect(r.answers).toEqual([{ requestId: "q1", optionId: "w" }]);
    expect(r.spoken.at(-1)).toBe("Work it is.");
    expect(r.turns).toEqual(["what's on my calendar"]);
  });

  it("lets a question go on never mind, and the next press is a new turn", async () => {
    const r = rig(QUESTION, ["calendar", "never mind", "what time is it"]);
    await r.press();
    await r.press();
    expect(r.spoken.at(-1)).toBe("Okay, I left it.");
    await r.press();
    expect(r.turns).toEqual(["calendar", "what time is it"]);
    expect(r.answers).toEqual([]);
  });

  it("takes an approval from its own turn by voice, after showing it", async () => {
    const r = rig(APPROVAL, ["email dana the notes", "approve"]);
    await r.press();
    expect(r.spoken).toEqual(["Send email to Dana. Say approve or deny, or tap."]);
    expect(r.texts.some((t) => t.type === "alert" && t.status === "Approve?" && t.message === "Send email to Dana")).toBe(true);
    await r.press();
    expect(r.answers).toEqual([{ requestId: "a1", optionId: "approve" }]);
    expect(r.turns).toEqual(["email dana the notes"]);
  });
});
