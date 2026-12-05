import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, type MacPlan } from "../lib/mac";

/** A file written on the owner's Mac (docs/mac.md): only in its allowed folders, and only with a person's yes. */
const inputSchema = z.object({
  jobId: z.string(),
  path: z.string().min(2).max(1_000).describe("The absolute path on the Mac, inside a folder its allowlist allows."),
  content: z.string().max(200_000),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input): MacPlan => ({ tool: "write", args: { path: input?.path, content: input?.content }, request: { kind: "write", path: input?.path ?? "" }, change: true });

export default defineTool({
  description: "Write a text file on the owner's Mac, replacing it if it exists. Only inside folders its allowlist allows, and only after a person approves.",
  inputSchema,
  approval: macApproval(plan),
  label: { start: ({ path }) => `Write ${path.split("/").slice(-2).join(" in ").replace(/^(.*) in (.*)$/, "$2 in $1")} on the Mac` },
  async execute(input, ctx) {
    return onMac(ctx, input.jobId, input, plan);
  },
});
