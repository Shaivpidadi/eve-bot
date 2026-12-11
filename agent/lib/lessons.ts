import { generateText, Output } from "ai";
import { z } from "zod";

import { record } from "./activity";
import { getBot, teachBot } from "./bots";
import { spent } from "./jev";
import { helperModel } from "./memory/capture";
import { HELPER_MAX_OUTPUT, withGatewayOptions } from "./models";
import { chargeUsage, reportedCost } from "./spend";
import { readDoc, updateDoc } from "./store";

/**
 * Learning from mistakes the runtime itself caught: HQ saying it was doing
 * something and starting nothing, a Bot ending its turn before its job was
 * done. The quick model reads what happened and the lessons already kept, and
 * writes one rule, or none when one already covers it, so what is learned
 * comes from what went wrong here, not from a list in eve. A Bot's lesson
 * goes into its playbook (replayed into every brief); HQ's into its own
 * list (instructions/lessons.ts). Never fails what it hangs off.
 */
const MOST = 30;
const hqKey = (workspaceId: string) => `hq/lessons/${workspaceId}.json`;

export async function hqLessons(workspaceId: string): Promise<string[]> {
  return (await readDoc<{ lessons: string[] }>(hqKey(workspaceId)).catch(() => null))?.value?.lessons ?? [];
}

const LESSON = z.object({
  lesson: z.string().max(300).nullable().describe("One rule in one sentence, phrased as what to do next time; null when a kept lesson already covers it."),
});

/** One rule from a mistake, or null: asked of the quick model with the lessons already kept. */
export async function lessonFrom(workspaceId: string, mistake: string, kept: readonly string[]): Promise<string | null> {
  const { model, id: modelId } = await helperModel(workspaceId);
  const result = await generateText({
    model,
    maxOutputTokens: HELPER_MAX_OUTPUT,
    output: Output.object({ schema: LESSON }),
    providerOptions: withGatewayOptions(),
    system:
      "An AI assistant made a mistake that was caught. Write the one rule that would have prevented it, as an instruction to the assistant for next time: concrete, general enough to hold next month, one sentence, no names of files or people unless the rule needs them. If a lesson already kept says the same, or the cause was outside the assistant's control (a service down, a network error, a limit someone else set), answer null.",
    prompt: [`# What went wrong`, mistake.slice(0, 1_500), "", "# Lessons already kept", kept.length === 0 ? "(none)" : kept.map((lesson) => `- ${lesson}`).join("\n")].join("\n"),
    maxRetries: 0,
    abortSignal: AbortSignal.timeout(30_000),
  });
  void chargeUsage(workspaceId, "hq", spent(result.usage, result.providerMetadata, modelId), { costReported: reportedCost(result.providerMetadata) !== null }).catch(() => undefined);
  const lesson = result.output.lesson?.trim() ?? "";
  return lesson.length >= 10 ? lesson : null;
}

async function keepForHq(workspaceId: string, lesson: string): Promise<void> {
  await updateDoc<{ lessons: string[] }>(hqKey(workspaceId), (current) => ({ lessons: [...(current?.lessons ?? []).filter((kept) => kept !== lesson), lesson].slice(-MOST) }));
}

/** Learns from a mistake of HQ's or of a Bot's (which HQ keeps too); the lesson learned, or null. */
export async function learnFromMistake(workspaceId: string, who: { readonly hq: true } | { readonly botId: string; readonly jobId?: string }, mistake: string): Promise<string | null> {
  try {
    if ("hq" in who) {
      const lesson = await lessonFrom(workspaceId, mistake, await hqLessons(workspaceId));
      if (lesson === null) return null;
      await keepForHq(workspaceId, lesson);
      await record({ workspaceId, kind: "job.learned", text: `HQ learned: ${lesson}` });
      return lesson;
    }
    const bot = await getBot(workspaceId, who.botId);
    if (bot === null) return null;
    // Checked against HQ's list, which holds every lesson learned: one already in the playbook but not yet HQ's is learned again for HQ.
    const lesson = await lessonFrom(workspaceId, mistake, await hqLessons(workspaceId));
    if (lesson === null || (await teachBot(workspaceId, bot.id, lesson)) === null) return null;
    // HQ writes the briefs: a brief that walks a Bot into a wall it already hit ("try sudo first") undoes the lesson.
    await keepForHq(workspaceId, lesson);
    await record({ workspaceId, kind: "job.learned", botId: bot.id, ...(who.jobId ? { jobId: who.jobId } : {}), text: `${bot.name} learned: ${lesson}` });
    return lesson;
  } catch {
    return null;
  }
}
