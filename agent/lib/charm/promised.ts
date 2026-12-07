import { generateText, Output } from "ai";
import { z } from "zod";

import { spent } from "../jev";
import { helperModel } from "../memory/capture";
import { HELPER_MAX_OUTPUT, withGatewayOptions } from "../models";
import { chargeUsage, reportedCost } from "../spend";

const VERDICT = z.object({
  promised: z.boolean().describe("True only when the speaker says they are starting or doing something now, or will right away."),
});

/**
 * Whether a reply from a turn that called no tool says an action is starting
 * now ("Committing that now"): asked of the quick model, so no list of words
 * decides. A reply that answers, asks, or declines is not one. False whenever
 * the model cannot say.
 */
export async function promisedAction(workspaceId: string, reply: string): Promise<boolean> {
  const text = reply.trim().slice(0, 600);
  if (text === "") return false;
  try {
    const { model, id: modelId } = await helperModel(workspaceId);
    const result = await generateText({
      model,
      maxOutputTokens: HELPER_MAX_OUTPUT,
      output: Output.object({ schema: VERDICT }),
      providerOptions: withGatewayOptions(),
      system:
        "You read one reply an assistant spoke to a person. Say whether the assistant says it is starting, doing, or about to do some action on the person's behalf now (for example committing files, checking a computer, sending, writing). An answer to a question, a question back, or a refusal is not an action being started.",
      prompt: text,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(20_000),
    });
    void chargeUsage(workspaceId, "hq", spent(result.usage, result.providerMetadata, modelId), { costReported: reportedCost(result.providerMetadata) !== null }).catch(() => undefined);
    return result.output.promised;
  } catch {
    return false;
  }
}
