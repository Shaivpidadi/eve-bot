import { posix } from "node:path";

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

/**
 * `git -C <folder> status` as `git status` run in that folder: the same command, but one the
 * Mac's checks can read (its folder checked, its subcommand known). Left as it was, the option
 * before the subcommand made a read like `rev-parse` an action that "cannot be undone".
 */
export function inFolder(input: { readonly argv: readonly string[]; readonly cwd: string }): { argv: string[]; cwd: string } {
  let argv = [...input.argv];
  let cwd = input.cwd;
  // Only to an absolute folder: a relative one with no absolute base stays as given, and the Mac refuses it.
  while (argv[0] === "git" && argv[1] === "-C" && argv[2] !== undefined && argv[2] !== "" && (posix.isAbsolute(argv[2]) || posix.isAbsolute(cwd))) {
    cwd = posix.resolve(cwd, argv[2]);
    argv = ["git", ...argv.slice(3)];
  }
  return { argv, cwd };
}

const plan = (given: Input): MacPlan => {
  const { argv, cwd } = inFolder({ argv: given?.argv ?? [], cwd: given?.cwd ?? "" });
  return { tool: "run", args: { argv, cwd }, request: { kind: "command", argv, cwd } };
};
// Short enough to read aloud on the charm: the folder's name, not its path.
const label = (given: Input) => {
  const { argv, cwd } = inFolder(given);
  return `On the Mac, in ${cwd.split("/").filter(Boolean).pop() ?? cwd}: ${argv.join(" ")}`;
};

export default defineTool({
  description:
    "Run a command on the owner's own Mac, which is not the team's computer: any command when the Mac is open, or only what its allowlist names when it has one. Commands that only look (like git status) run at once; a change that can be undone (git add, git commit) runs at once too; one that cannot (rm, git push --force, git reset --hard, deleting a branch) is always asked, the card saying it cannot be undone; so is a command eve does not know. sudo never runs. Use it only for what the job asks on the Mac, never to answer a general question. To see an app's windows or what is on screen, use mac_look, not osascript. When the Mac refuses something: say so, do not look for a way around it.",
  inputSchema,
  approval: macApproval(plan, label),
  label: { start: label },
  async execute(input, ctx) {
    const answer = await onMac(ctx, input.jobId, input, plan);
    return { ...answer, untrusted: UNTRUSTED_MAC };
  },
});
