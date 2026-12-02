import { describe, expect, it } from "vitest";

import { countLines, sizeProblem, steps } from "../scripts/gate.mjs";

describe("commit gate: size", () => {
  it("sums added and removed lines across files", () => {
    const count = countLines("10\t2\tagent/lib/a.ts\n5\t0\ttests/a.test.ts\n");
    expect(count).toEqual({ lines: 17, files: ["agent/lib/a.ts", "tests/a.test.ts"], skipped: [] });
  });

  it("does not count the lockfile, but names it", () => {
    const count = countLines("900\t850\tpackage-lock.json\n3\t1\tpackage.json\n");
    expect(count.lines).toBe(4);
    expect(count.skipped).toEqual(["package-lock.json"]);
  });

  it("counts a binary file as one line", () => {
    expect(countLines("-\t-\ttests/fixtures/clip.ogg\n").lines).toBe(1);
  });

  it("keeps tabs in paths", () => {
    expect(countLines("1\t1\todd\tname.md").files).toEqual(["odd\tname.md"]);
  });

  it("refuses 200 lines and allows 199", () => {
    expect(sizeProblem({ lines: 199 })).toBeNull();
    expect(sizeProblem({ lines: 200 })).toContain("under 200");
    expect(sizeProblem({ lines: 250 })).toContain("250 changed lines");
  });
});

describe("commit gate: steps", () => {
  it("runs tests then types", () => {
    expect(steps([]).map((step) => step.name)).toEqual(["tests", "types"]);
  });

  it("adds the build, without the sandbox prewarm, on --build", () => {
    const build = steps(["--build"]).at(-1);
    expect(build?.name).toBe("build");
    expect(build?.env).toEqual({ BOT_SKIP_SANDBOX_PREWARM: "1" });
  });
});
