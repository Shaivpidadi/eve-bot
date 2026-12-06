import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, UNTRUSTED_MAC, type MacPlan } from "../lib/mac";

/** One action in an app on the owner's Mac (docs/mac.md): always a person's approval first, a spoken one when it cannot be undone. */
const inputSchema = z.object({
  jobId: z.string(),
  app: z.string().min(1).max(120).describe("The app it happens in, by name, as the allowlist names it."),
  action: z.enum(["launch", "click", "type", "press", "open_url", "close_app"]),
  ref: z.string().max(80).optional().describe("For click and type: a ref from mac_look, like @s1:e5."),
  text: z.string().max(5_000).optional().describe("For type: the text. For press: a key combo like cmd+s or return."),
  url: z.string().max(2_000).optional().describe("For open_url: the web address, opened in the app named."),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input): MacPlan => ({
  tool: "do",
  args: { app: input?.app, action: input?.action, ref: input?.ref, text: input?.text, url: input?.url },
  request: input?.action === "open_url" ? { kind: "url", url: input.url ?? "" } : { kind: "app", name: input?.app ?? "" },
});
const label = ({ app, action, text, url }: Input) => `On the Mac, ${app}: ${action}${url ? ` ${url}` : text ? ` "${text.slice(0, 60)}"` : ""}`;

export default defineTool({
  description:
    "Do one thing in an app on the owner's Mac: launch or quit it, click or type into a control (a ref from mac_look), press keys, or open a web address. Every action waits for a person's approval: one tap for what can be undone; a spoken yes that names it for what cannot (pressing what sends or deletes, typing into a terminal). Only apps and sites the Mac's allowlist names.",
  inputSchema,
  approval: macApproval(plan, label),
  label: { start: label },
  async execute(input, ctx) {
    const answer = await onMac(ctx, input.jobId, input, plan);
    return { ...answer, untrusted: UNTRUSTED_MAC };
  },
});
