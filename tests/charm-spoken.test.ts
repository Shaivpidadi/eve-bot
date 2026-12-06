import { describe, expect, it } from "vitest";

import { SentenceStream, toSpoken } from "../agent/lib/charm/spoken";

/** Spoken text for the charm (plan C1.3). */
const all = (text: string, step = 3) => {
  const stream = new SentenceStream();
  const out: string[] = [];
  for (let i = 0; i < text.length; i += step) out.push(...stream.push(text.slice(i, i + step)));
  return [...out, ...stream.flush()];
};

describe("toSpoken", () => {
  it("reads markdown as speech", () => {
    expect(toSpoken("## Plan\n**Two** meetings, see [the doc](https://x.io/a) and `npm test`.")).toBe("Plan Two meetings, see the doc and npm test.");
    expect(toSpoken("- first\n- second\n1. third")).toBe("first second third");
    expect(toSpoken("Open https://example.com/a?b=1 now")).toBe("Open a link now");
    expect(toSpoken("> quoted _gently_")).toBe("quoted gently");
    expect(toSpoken("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("a, b. 1, 2.");
  });

  it("drops code blocks entirely", () => {
    expect(toSpoken("Run this:\n```bash\nrm -rf /tmp/x\n```\nThen wait.")).toBe("Run this: Then wait.");
  });
});

describe("SentenceStream", () => {
  it("hands back each sentence as soon as it ends, whatever the chunking", () => {
    const text = "You have two meetings. The first is at 9.30 with Dr. Lee! Want a reminder? ";
    const expected = ["You have two meetings.", "The first is at 9.30 with Dr. Lee!", "Want a reminder?"];
    for (const step of [1, 2, 5, 80]) expect(all(text, step)).toEqual(expected);
  });

  it("waits to see what follows a full stop before ending a sentence", () => {
    const stream = new SentenceStream();
    expect(stream.push("It costs 3.")).toEqual([]);
    expect(stream.push("5 dollars, e.g. at example.com today. Next")).toEqual(["It costs 3.5 dollars, e.g. at example.com today."]);
    expect(stream.flush()).toEqual(["Next"]);
  });

  it("splits two messages run together with no space, and says a dash as a comma", () => {
    const text = "Starting that on your Mac now \u2014 opening Terminal.Which folder do you mean? And example.com stays. ";
    expect(all(text, 3)).toEqual(["Starting that on your Mac now, opening Terminal.", "Which folder do you mean?", "And example.com stays."]);
  });

  it("splits list items and paragraphs, and skips code in the middle of an answer", () => {
    const text = "Done:\n\n- wrote the file\n- ran the tests\n\n```ts\nconst x = 1. // not a sentence.\n```\nAll green.";
    expect(all(text, 4)).toEqual(["Done:", "wrote the file", "ran the tests", "All green."]);
  });

  it("speaks nothing for punctuation alone or an unfinished code block", () => {
    expect(all("... --- !!")).toEqual([]);
    expect(all("Here:\n```js\nalert(1);")).toEqual(["Here:"]);
  });
});
