import { describe, expect, it } from "vitest";

import { placeOf } from "../agent/lib/mac/places";
import { EVE_WORDS, vocabulary } from "../agent/lib/speech/vocabulary";

/** What speech to text is told: eve's words, then this workspace's own names, learned from use. */
describe("the speech vocabulary", () => {
  it("names the folders Bots worked in, never a home folder", () => {
    expect(placeOf("run", { argv: ["git", "log"], cwd: "/Users/me/Desktop/oss/eve-bot" })).toBe("eve-bot");
    expect(placeOf("write", { path: "/Users/me/Notes/list.md" })).toBe("Notes");
    expect(placeOf("run", { argv: ["ls"], cwd: "/Users/me" })).toBeNull();
    expect(placeOf("look", { app: "Finder" })).toBeNull();
  });

  it("adds the workspace's names to eve's own words, once each, and stays short", () => {
    expect(vocabulary({})).toBe(EVE_WORDS);
    expect(vocabulary({ bots: ["Atlas", "Atlas"], macs: ["Studio"], places: ["eve-bot", "Notes"] })).toBe(`${EVE_WORDS} Bots: Atlas. Macs: Studio. Folders: eve-bot, Notes.`);
    expect(vocabulary({ places: Array.from({ length: 200 }, (_, i) => `folder-${i}`) }).length).toBeLessThanOrEqual(600);
  });
});
