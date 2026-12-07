import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Learning from mistakes the runtime caught (agent/lib/lessons.ts): one rule each, kept where it is used. */
const answers: (string | null)[] = [];
const prompts: string[] = [];

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.doMock("ai", () => ({
    Output: { object: (spec: unknown) => spec },
    generateText: async (input: { prompt: string }) => (prompts.push(input.prompt), { output: { lesson: answers.shift() ?? null }, usage: {}, providerMetadata: {} }),
  }));
  vi.doMock("../agent/lib/memory/capture", () => ({ helperModel: async () => ({ model: "quick", id: "quick" }) }));
  vi.doMock("../agent/lib/spend", () => ({ chargeUsage: async () => undefined, reportedCost: () => null }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  answers.length = 0;
  prompts.length = 0;
});

describe("learning from mistakes", () => {
  it("gives HQ a rule from what it did wrong, shows it the rules it has, and keeps none twice", async () => {
    const { learnFromMistake, hqLessons } = await import("../agent/lib/lessons");
    answers.push("Call the tool that starts the work before telling the person it is happening.", null);
    expect(await learnFromMistake("w1", { hq: true }, 'You replied "Committing it now" and called no tool.')).toBe("Call the tool that starts the work before telling the person it is happening.");
    expect(await learnFromMistake("w1", { hq: true }, 'You replied "Checking your Mac now" and called no tool.')).toBeNull();
    expect(prompts[1]).toContain("- Call the tool that starts the work");
    expect(await hqLessons("w1")).toHaveLength(1);
  });

  it("puts a Bot's lesson in its playbook, which every brief replays", async () => {
    const { hireBot, getBot } = await import("../agent/lib/bots");
    const { learnFromMistake } = await import("../agent/lib/lessons");
    const bot = await hireBot({ workspaceId: "w1", hiredBy: "operator", name: "Ava", role: "Generalist", persona: "Careful." });
    answers.push("Commit and verify before ending a turn; call finish_job in the same turn.");
    await learnFromMistake("w1", { botId: bot.id, jobId: "job_1" }, "You ended your turn without calling finish_job.");
    expect((await getBot("w1", bot.id))?.playbook).toContain("Commit and verify before ending a turn; call finish_job in the same turn.");
    // HQ keeps it too: it writes the next brief.
    expect(await (await import("../agent/lib/lessons")).hqLessons("w1")).toContain("Commit and verify before ending a turn; call finish_job in the same turn.");
  });
});
