import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, UNTRUSTED_MAC, type MacPlan } from "../lib/mac";

/** A command on the owner's paired Mac (docs/mac.md): only what its allowlist names, in its folders, never through a shell. */
const inputSchema = z.object({
  jobId: z.string(),
  argv: z.array(z.string().max(2_000)).min(1).max(40).describe('The command and its arguments, one per item, for example ["git", "status", "--short"]. No shell: no pipes, quotes or globs.'),
  cwd: z.string().max(1_000).describe("The absolute folder to run it in, on the Mac."),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input): MacPlan => ({
  tool: "run",
  args: { argv: input.argv, cwd: input.cwd },
  request: { kind: "command", argv: input?.argv ?? [], cwd: input?.cwd },
});
// Short enough to read aloud on the charm: the folder's name, not its path.
const label = ({ argv, cwd }: Input) => `On the Mac, in ${cwd.split("/").filter(Boolean).pop() ?? cwd}: ${argv.join(" ")}`;

export default defineTool({
  description:
    "Run a command on the owner's own Mac, which is not the team's computer: any command when the Mac is open, or only what its allowlist names when it has one. Commands that only look (like git status) run at once; a change that can be undone (git add, git commit) waits for a person's one-tap approval; one that cannot (rm, git push --force, git reset --hard, deleting a branch) is always asked, the card saying it cannot be undone; so is a command eve does not know. sudo never runs. When the Mac refuses something: say so, do not look for a way around it.",
  inputSchema,
  approval: macApproval(plan, label),
  label: { start: label },
  async execute(input, ctx) {
    const answer = await onMac(ctx, input.jobId, input, plan);
    return { ...answer, untrusted: UNTRUSTED_MAC };
  },
});
