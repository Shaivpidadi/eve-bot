import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CharmSession } from "../agent/lib/charm/session";
import { realTimers, type CharmAsk, type CharmHub, type HubEvent } from "../agent/lib/charm/types";

/** A charm session when its turn waits on a question or an approval (plan C5.2). */
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const QUESTION: CharmAsk = { requestId: "q1", type: "question", prompt: "Which calendar?", options: [{ id: "w", label: "Work" }, { id: "h", label: "Home" }] };
const APPROVAL: CharmAsk = { requestId: "a1", type: "approval", prompt: "Send it?", title: "Send email to Dana", options: [{ id: "approve", label: "Approve" }] };

function rig(ask: CharmAsk, heard: string[], open: string[] = []) {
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
  return { press, spoken, answers, turns, texts };
}

describe("asks in a charm session", () => {
  it("does not queue a new request behind an approval still waiting in the room: it says so", async () => {
    const r = rig(QUESTION, ["what's the weather"], ["Approve Write TODO.md in notes-repo on the Mac?"]);
    await r.press();
    expect(r.turns).toEqual([]);
    expect(r.spoken).toEqual(["Something is waiting for your OK in the console first. Ask me again once it's done."]);
    expect(r.texts).toContainEqual(expect.objectContaining({ type: "alert", status: "Waiting for you", message: "Approve Write TODO.md in notes-repo on the Mac?" }));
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

  it("never approves by voice: says where to approve, shows an alert, and treats 'approve' as a new turn", async () => {
    const r = rig(APPROVAL, ["email dana the notes", "approve"]);
    await r.press();
    expect(r.spoken).toEqual(["That needs your OK in the console or on Telegram: Send email to Dana"]);
    expect(r.texts.some((t) => t.type === "alert" && t.message === "Send email to Dana")).toBe(true);
    await r.press();
    expect(r.answers).toEqual([]);
    expect(r.turns).toEqual(["email dana the notes", "approve"]);
  });
});
