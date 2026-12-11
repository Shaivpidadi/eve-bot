import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, type MacPlan } from "../lib/mac";

/** The owner's Shortcuts on their Mac (docs/mac.md), and setting its clipboard. */
const inputSchema = z.object({
  jobId: z.string(),
  action: z.enum(["list", "run", "copy"]).describe("list: the owner's Shortcuts by name. run: run one by its exact name. copy: put text on the Mac's clipboard."),
  name: z.string().max(200).optional().describe("For run: the Shortcut's exact name, as list gives it."),
  text: z.string().max(20_000).optional().describe("For copy: the text to put on the clipboard."),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input): MacPlan => ({ tool: "shortcut", args: { action: input?.action, name: input?.name, text: input?.text }, request: { kind: "app", name: "Shortcuts" } });
const label = ({ action, name }: Input) => (action === "run" ? `Run the Shortcut "${name ?? ""}" on the Mac` : action === "copy" ? "Set the Mac's clipboard" : "List the Mac's Shortcuts");

export default defineTool({
  description:
    "Use the owner's Shortcuts on their Mac: list them, run one by its exact name (always asked first: a Shortcut can send, pay or delete), or put text on the Mac's clipboard (runs at once). Prefer an existing Shortcut over clicking through apps when one fits.",
  inputSchema,
  approval: macApproval(plan, label),
  label: { start: label },
  async execute(input, ctx) {
    return onMac(ctx, input.jobId, input, plan);
  },
});
