import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fileKv } from "../agent/lib/store/fs";
import { kvContract } from "./kv-contract";

kvContract("fs", () => fileKv(mkdtempSync(join(tmpdir(), "kv-contract-fs-"))));
