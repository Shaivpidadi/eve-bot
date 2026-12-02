import { describe, expect, it } from "vitest";

import { matchAnswer, planAsk } from "../agent/lib/charm/asks";
import type { CharmAsk } from "../agent/lib/charm/types";

/** What the charm does with a turn's question or approval (plan C5.2). */
const question: CharmAsk = { requestId: "q", type: "question", prompt: "Which calendar?", options: [{ id: "w", label: "Work" }, { id: "h", label: "Home" }, { id: "s", label: "Side project" }] };
const approval: CharmAsk = { requestId: "a", type: "approval", prompt: "Send the email to Dana?", title: "Send email to dana@example.com", options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }] };

describe("planAsk", () => {
  it("reads a question's options aloud and takes the answer by voice", () => {
    expect(planAsk(question)).toEqual({ line: "Which calendar? Say Work, Home or Side project.", byVoice: true });
  });

  it("never takes an approval or a budget by voice: it says so and shows an alert", () => {
    const plan = planAsk(approval);
    expect(plan.byVoice).toBe(false);
    expect(plan.line).toBe("That needs your OK in the console or on Telegram: Send email to dana@example.com");
    expect(plan.alert).toEqual({ type: "alert", status: "Waiting for you", message: "Send email to dana@example.com", emotion: "thinking" });
    expect(planAsk({ ...question, type: "budget" }).byVoice).toBe(false);
    expect(planAsk({ ...question, options: [] }).byVoice).toBe(false);
  });
});

describe("matchAnswer", () => {
  it("matches a label said anywhere, or the option's place", () => {
    expect(matchAnswer("Work.", question)).toEqual({ optionId: "w" });
    expect(matchAnswer("the side project one please", question)).toEqual({ optionId: "s" });
    expect(matchAnswer("the second", question)).toEqual({ optionId: "h" });
    expect(matchAnswer("number 3", question)).toEqual({ optionId: "s" });
  });

  it("asks again rather than guess, and lets the person leave it", () => {
    expect(matchAnswer("work or home", question)).toBeNull();
    expect(matchAnswer("homework", question)).toBeNull();
    expect(matchAnswer("hmm", question)).toBeNull();
    expect(matchAnswer("", question)).toBeNull();
    expect(matchAnswer("never mind", question)).toBe("cancel");
  });
});
