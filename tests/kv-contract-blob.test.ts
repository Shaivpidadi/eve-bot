import { afterAll, beforeAll, vi } from "vitest";

import { FakeBlobService, useFakeBlobEnv } from "./blob-fake";
import { kvContract } from "./kv-contract";

/** The Blob driver through the real @vercel/blob SDK, against the local fake of the service. */
const blob = new FakeBlobService();

beforeAll(() => blob.start());
afterAll(() => blob.stop());

kvContract("vercel-blob (fake service)", async () => {
  blob.reset();
  vi.resetModules();
  useFakeBlobEnv();
  return (await import("../agent/lib/store/blob")).blobKv("t");
});
