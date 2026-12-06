import { describe, expect, it } from "vitest";

import { rankFolders, soundOf, soundsLike } from "../agent/lib/mac/sounds";

/** Folder names matched by how they sound (agent/lib/mac/sounds), against what speech to text really heard. */
const folders = ["/Users/me/Desktop/oss/eve-bot", "/Users/me/Desktop/oss/eve", "/Users/me/Documents/invoices", "/Users/me/Desktop/a new project", "/Users/me/Code/notes", "/Users/me/Code/nets"];

describe("folder names by sound", () => {
  it("keys words by their consonant sounds", () => {
    expect(soundOf("eve")).toBe(soundOf("ive"));
    expect(soundOf("bot")).toBe(soundOf("boat"));
    expect(soundOf("eeve")).toBe("AF");
  });

  it("finds eve-bot from what the charm heard, and not eve or invoices first", () => {
    for (const heard of ["open terminal in the ive bot fold", "open eeve boat, eeve boat and start prod", "the EveBot folder"]) {
      expect(rankFolders(heard, folders)[0]?.path).toBe("/Users/me/Desktop/oss/eve-bot");
    }
  });

  it("prefers the spelling when two names sound alike, and finds nothing for a name that is not there", () => {
    expect(soundsLike("notes", "notes")).toBeGreaterThan(soundsLike("notes", "nets"));
    expect(rankFolders("my tax returns", folders)).toEqual([]);
  });
});
