import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, UNTRUSTED_MAC, type MacPlan } from "../lib/mac";

/** What an app on the owner's Mac shows, as its accessibility tree with refs for mac_do (docs/mac.md). */
const inputSchema = z.object({
  jobId: z.string(),
  app: z.string().min(1).max(120).describe('An app the Mac allows, by name: "Notes", "Finder".'),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input): MacPlan => ({ tool: "look", args: { app: input?.app }, request: { kind: "app", name: input?.app ?? "" } });
const label = ({ app }: Input) => `Looking at ${app} on the Mac`;

export default defineTool({
  description:
    "See what an app on the owner's Mac shows: its window as text, each control with a ref (like @s1:e5) that mac_do can act on. Only apps the Mac's allowlist names. Look again after acting: refs go stale when the app changes.",
  inputSchema,
  approval: macApproval(plan, label),
  label: { start: label },
  async execute(input, ctx) {
    const answer = await onMac(ctx, input.jobId, input, plan);
    return { ...answer, untrusted: UNTRUSTED_MAC };
  },
});
