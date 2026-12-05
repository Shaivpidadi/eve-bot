import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, UNTRUSTED_MAC, type MacPlan } from "../lib/mac";

/** The web on the owner's Mac, through agent-browser in its own Chrome profile there (docs/mac.md). */
const inputSchema = z.object({
  jobId: z.string(),
  action: z.enum(["open", "look", "read", "click", "fill", "press"]),
  url: z.string().max(2_000).optional().describe("For open: the address, on a site the Mac's allowlist names."),
  ref: z.string().max(80).optional().describe("For click and fill: a ref from the page, like @e5."),
  text: z.string().max(5_000).optional().describe("For fill: the text. For press: a key like Enter."),
});
type Input = z.infer<typeof inputSchema>;

const CHANGES = new Set(["click", "fill", "press"]);

const plan = (input: Input): MacPlan => ({
  tool: "browse",
  args: { action: input?.action, url: input?.url, ref: input?.ref, text: input?.text },
  request: input?.action === "open" ? { kind: "url", url: input.url ?? "" } : null,
  change: CHANGES.has(input?.action ?? ""),
});

export default defineTool({
  description:
    "Use a browser on the owner's Mac (its own Chrome profile there, where sign-ins stay): open a page on a site the Mac's allowlist names, look at it (elements with refs like @e5) or read its text; click, fill or press keys there, each after a person's approval. A page on a site the Mac does not allow is never returned.",
  inputSchema,
  approval: macApproval(plan),
  label: { start: ({ action, url, text }) => `On the Mac's browser: ${action}${url ? ` ${url}` : text ? ` "${text.slice(0, 60)}"` : ""}` },
  async execute(input, ctx) {
    const answer = await onMac(ctx, input.jobId, input, plan);
    return { ...answer, untrusted: UNTRUSTED_MAC };
  },
});
