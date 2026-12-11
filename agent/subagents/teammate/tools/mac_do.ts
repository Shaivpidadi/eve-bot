import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, UNTRUSTED_MAC, type MacPlan } from "../lib/mac";

/** One action in an app on the owner's Mac (docs/mac.md): a change that can be undone runs at once; what cannot be undone is always asked, and says so. */
const inputSchema = z.object({
  jobId: z.string(),
  app: z.string().min(1).max(120).describe("The app it happens in, by name, as the allowlist names it."),
  action: z.enum(["launch", "open_folder", "click", "type", "press", "open_url", "close_app", "scroll", "right_click", "select", "toggle"]),
  ref: z.string().max(80).optional().describe("For click, type, scroll, right_click, select and toggle: a ref from mac_look, like @s1:e5."),
  text: z.string().max(5_000).optional().describe("For type: the text (in Terminal, a command line: it runs, Return included, in Terminal's front window; no ref needed). For press: a key combo like cmd+s or return. For scroll: up, down, left or right. For select: the option to choose."),
  url: z.string().max(2_000).optional().describe("For open_url: the web address, opened in the app named."),
  path: z.string().max(1_000).optional().describe("For open_folder: an absolute folder, opened in the app named (Terminal opens a window there)."),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input): MacPlan => ({
  tool: "do",
  args: { app: input?.app, action: input?.action, ref: input?.ref, text: input?.text, url: input?.url, path: input?.path },
  request: input?.action === "open_url" ? { kind: "url", url: input.url ?? "" } : { kind: "app", name: input?.app ?? "" },
});
const label = ({ app, action, text, url, path }: Input) => `On the Mac, ${app}: ${action}${url ? ` ${url}` : path ? ` ${path}` : text ? ` "${text.slice(0, 60)}"` : ""}`;

export default defineTool({
  description:
    "Do one thing in an app on the owner's Mac: launch or quit it, open a folder in it (open_folder: Terminal opens a window in that folder), click, type into, scroll, right-click, toggle or choose an option in a control (a ref from mac_look; in Terminal, type runs the line in its front window, so do not press Return after it), press keys, or open a web address. Launching and opening run at once. A change that can be undone runs at once; what cannot be undone (pressing what sends or deletes, typing or pressing return in a terminal) is always asked, and the card says it cannot be undone.",
  inputSchema,
  approval: macApproval(plan, label),
  label: { start: label },
  async execute(input, ctx) {
    const answer = await onMac(ctx, input.jobId, input, plan);
    return { ...answer, untrusted: UNTRUSTED_MAC };
  },
});
