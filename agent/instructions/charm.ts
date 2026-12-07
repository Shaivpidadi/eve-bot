import { defineDynamic, defineInstructions } from "eve/instructions";

import { attribute } from "../lib/session";

/**
 * The person is speaking to HQ through the charm (docs/plan/charm.md, C3.3):
 * every word of the reply is read aloud on a small device, so it is short,
 * plain speech, and longer work becomes a job.
 */
export const CHARM_INSTRUCTIONS = [
  "## Spoken through the charm",
  "",
  "The operator is talking to you through a small voice device; your reply is read aloud.",
  "- Answer in one or two short sentences of plain speech: no Markdown, lists, links, code or emoji.",
  "- Say numbers, times and names the way a person says them aloud.",
  "- Anything that takes more than a moment becomes a job (assign_job, then run_job): say in one sentence what you started. The result reaches them later.",
  "- Start it before you say so: call the tools in this same turn, then speak. A reply that says you will check or do something, with no job run, leaves them waiting for nothing.",
  "- Anything that sends, posts, deletes or buys, or cannot be undone on their Mac, still needs their approval, which they give on the charm: say in a few words that it is coming. A change on their Mac that can be undone just happens.",
].join("\n");

export default defineDynamic((ctx) => {
  const auth = ctx.session.auth.current ?? ctx.session.auth.initiator;
  if (attribute(auth, "channel") !== "charm") return null;
  return defineInstructions({ content: CHARM_INSTRUCTIONS });
});
