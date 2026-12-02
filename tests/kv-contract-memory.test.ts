import { vi } from "vitest";

import { kvContract } from "./kv-contract";

// The memory driver keeps one map per module instance: a fresh import is an empty store.
kvContract("memory", async () => {
  vi.resetModules();
  return (await import("../agent/lib/store/memory")).inMemoryKv();
});
