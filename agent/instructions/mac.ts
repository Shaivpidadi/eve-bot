import { defineDynamic, defineInstructions } from "eve/instructions";

import { describeMac } from "../lib/brief";
import { perTurn } from "../lib/dynamic";
import { onlineMac } from "../lib/mac/hands";
import { operator } from "../lib/session";

/**
 * The owner's paired Mac (docs/mac.md), when it is online. HQ has no Mac
 * tools of its own: the Bots do (mac_find, mac_run, mac_look, mac_do…). So
 * HQ hands Mac work to a Bot as a job, rather than telling the owner it
 * cannot reach their Mac. Resolved per turn: a Mac comes and goes.
 */
export default defineDynamic(async (ctx) => {
  const content = await perTurn(ctx, async () => {
    const mac = await onlineMac(operator(ctx).workspaceId);
    if (mac === null) return null;
    if (mac.blocked) {
      return [
        "## The owner's Mac",
        "",
        `The owner's own Mac is paired and online, but its companion is refusing every Mac action: ${mac.blocked}`,
        "If the owner asks for anything on their Mac, say that plainly, in a sentence or two, including what to run to fix it. Do not make a job for it: no Bot can act on the Mac until the owner fixes the allowlist.",
      ].join("\n");
    }
    return [
      "## The owner's Mac",
      "",
      `The owner's own Mac is paired and online. It is not the team's computer. You have no tools for it; your Bots do (mac_find, mac_run, mac_look, mac_do, mac_write, mac_browse), through its companion. Work on that Mac (its files, its git repositories, its apps) is always a job: assign it to a Bot with forMac: true and run it, naming the folder or app in the brief. Anything else (a question you can answer, small talk, general knowledge) never touches the Mac: answer it yourself, and a job for it leaves forMac out. Run it in the same turn the owner asks: never answer that you will check their Mac without having run the job. Never tell the owner you cannot reach their Mac while it is listed here. Reading, opening and changes that can be undone run at once; only what cannot be undone is asked (a tap or a yes). A spoken request often mishears a folder's name ("ive bot" for eve-bot): do not ask the owner which folder they meant; make the job with the words as heard, and the Bot finds the folder by sound (mac_find).`,
      describeMac(mac),
    ].join("\n");
  });
  return content === null ? null : defineInstructions({ content });
});
