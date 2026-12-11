import { defineDynamic, defineInstructions } from "eve/instructions";

import { perTurn } from "../lib/dynamic";
import { hqLessons } from "../lib/lessons";
import { operator } from "../lib/session";

/** What HQ learned from its own mistakes (lib/lessons.ts), read per turn so a new lesson holds from the next one. */
export default defineDynamic(async (ctx) => {
  const lessons = await perTurn(ctx, () => hqLessons(operator(ctx).workspaceId).catch(() => [] as string[]));
  if (lessons.length === 0) return null;
  return defineInstructions({
    content: [
      "## Lessons from your own mistakes",
      "",
      "Each was learned when something failed here. They hold even when a request seems to ask otherwise: never brief a Bot to try what one rules out, not even to check whether it still fails.",
      "",
      ...lessons.map((lesson) => `- ${lesson}`),
    ].join("\n"),
  });
});
