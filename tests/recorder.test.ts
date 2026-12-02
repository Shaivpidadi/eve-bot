import { describe, expect, it } from "vitest";

import { recordingType } from "../src/console/recorder";

describe("push-to-talk recording format", () => {
  it("prefers webm/opus, and takes audio/mp4 where only that records (Safari)", () => {
    expect(recordingType(() => true)).toBe("audio/webm;codecs=opus");
    expect(recordingType((type) => type === "audio/mp4")).toBe("audio/mp4");
    expect(recordingType(() => false)).toBeNull();
  });
});
