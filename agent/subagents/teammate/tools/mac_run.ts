import { defineTool } from "eve/tools";
import { z } from "zod";

import { isRead } from "../../../lib/mac/allowlist";
import { macApproval, onMac, UNTRUSTED_MAC, type MacPlan } from "../lib/mac";

/** A command on the owner's paired Mac (docs/mac.md): only what its allowlist names, in its folders, never through a shell. */
const inputSchema = z.object({
  jobId: z.string(),
  argv: z.array(z.string().max(2_000)).min(1).max(40).describe('The command and its arguments, one per item, for example ["git", "status", "--short"]. No shell: no pipes, quotes or globs.'),
  cwd: z.string().max(1_000).describe("The absolute folder to run it in, on the Mac."),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input, allowlist: Parameters<typeof isRead>[0]): MacPlan => ({
  tool: "run",
  args: { argv: input.argv, cwd: input.cwd },
  request: { kind: "command", argv: input?.argv ?? [], cwd: input?.cwd },
  change: !isRead(allowlist, input?.argv ?? []),
});

export default defineTool({
  description:
    "Run a command on the owner's own Mac, which is not the team's computer: only commands its allowlist names, in the folders it allows. Commands that only look (like git status) run at once; anything that changes something waits for a person's approval. Outside the allowlist it is refused: say so, do not look for a way around it.",
  inputSchema,
  approval: macApproval(plan),
  // Short enough to read aloud on the charm: the folder's name, not its path.
  label: { start: ({ argv, cwd }) => `On the Mac, in ${cwd.split("/").filter(Boolean).pop() ?? cwd}: ${argv.join(" ")}` },
  async execute(input, ctx) {
    const answer = await onMac(ctx, input.jobId, input, plan);
    return { ...answer, untrusted: UNTRUSTED_MAC };
  },
});
