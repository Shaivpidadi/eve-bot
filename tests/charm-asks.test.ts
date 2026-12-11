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

  it("takes an approval on the charm, by voice or a tap, and keeps a budget in the console", () => {
    const plan = planAsk(approval);
    expect(plan.byVoice).toBe(true);
    expect(plan.line).toBe("Send email to dana@example.com. Say approve or deny, or tap.");
    expect(plan.alert).toEqual({ type: "alert", status: "Approve?", message: "Send email to dana@example.com", emotion: "thinking" });
    expect(planAsk({ ...approval, title: "Approve Write TODO.md in notes-repo on the Mac?" }).line).toBe("Write TODO.md in notes-repo on the Mac. Say approve or deny, or tap.");
    expect(planAsk({ ...question, type: "budget" }).byVoice).toBe(false);
    expect(planAsk({ ...question, options: [] }).byVoice).toBe(false);
  });
});

describe("matchAnswer", () => {
  it("hears yes or no to an approval, and nothing unclear", () => {
    expect(matchAnswer("Yes, go ahead.", approval)).toEqual({ optionId: "approve" });
    expect(matchAnswer("approve", approval)).toEqual({ optionId: "approve" });
    expect(matchAnswer("No, don't.", approval)).toEqual({ optionId: "deny" });
    expect(matchAnswer("deny", approval)).toEqual({ optionId: "deny" });
    expect(matchAnswer("yes no", approval)).toBeNull();
    expect(matchAnswer("what time is it", approval)).toBeNull();
  });

  it("takes only the word approve for what cannot be undone, never a passing okay", () => {
    for (const title of ['Not known to eve: On the Mac, in /: osascript -e tell application "Terminal". Once you approve it, this exact command runs again without asking. Approve?', "Destructive, cannot be undone: On the Mac, in notes: rm TODO.md. Approve?"]) {
      const unsafe = { ...approval, title };
      for (const casual of ["okay", "sure", "yes", "yeah, go ahead", "do it"]) expect(matchAnswer(casual, unsafe)).toBeNull();
      expect(matchAnswer("yes, approve", unsafe)).toEqual({ optionId: "approve" });
      expect(matchAnswer("approved", unsafe)).toEqual({ optionId: "approve" });
      expect(matchAnswer("no", unsafe)).toEqual({ optionId: "deny" });
    }
    expect(matchAnswer("okay", approval)).toEqual({ optionId: "approve" });   // what can be undone still takes a plain yes
  });

  it("denies an approval on never mind or cancel, rather than asking again forever", () => {
    for (const words of ["never mind", "forget it", "leave it", "cancel", "stop, never mind, yes"]) expect(matchAnswer(words, approval)).toEqual({ optionId: "deny" });
  });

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
  it("asks the owner to take over a Bot's browser, which no spoken yes can answer", () => {
    const plan = planAsk({ ...approval, title: "Approve Asking you to take over: Sign in to Gmail with the team's Google account.?" });
    expect(plan.byVoice).toBe(false);
    expect(plan.line).toMatch(/^Your turn\. Sign in to Gmail with the team's Google account\. Open the Bot's computer/);
    expect(plan.alert).toMatchObject({ status: "Your turn" });
  });
});
