import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, UNTRUSTED_MAC, type MacPlan } from "../lib/mac";

/** A folder on the owner's Mac by what its name sounds like (docs/mac.md). */
const inputSchema = z.object({
  jobId: z.string(),
  name: z.string().min(1).max(200).describe('The folder\'s name as the owner said it or as it was heard: "ive bot", "eeve boat", "the notes project".'),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input): MacPlan => ({ tool: "find", args: { name: input?.name }, request: null });
const label = ({ name }: Input) => `Finding the folder "${name}" on the Mac`;

export default defineTool({
  description:
    "Find a folder on the owner's Mac by its name, matched by how it sounds: a spoken request is often misheard (\"ive bot\" for eve-bot). Returns the best few folders with a score from 0 to 1. Use it before asking the owner which folder they meant; when one folder clearly leads, use it and say which. Runs at once.",
  inputSchema,
  approval: macApproval(plan, label),
  label: { start: label },
  async execute(input, ctx) {
    const answer = await onMac(ctx, input.jobId, input, plan);
    return { ...answer, untrusted: UNTRUSTED_MAC };
  },
});
