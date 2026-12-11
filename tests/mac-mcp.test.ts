import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { Allowlist } from "../agent/lib/mac/allowlist";
import { classifyCall } from "../agent/lib/mac/buckets";
import { Refused, runCall, type Machine } from "../companion/executors";
import { createMcpHost, formatMcpResult, parseMcpConfig, trimSchema, type McpHost } from "../companion/mcp-host";

const openList: Allowlist = { open: true, apps: [], hosts: [], commands: [], writeFolders: [], reads: [], readFolders: [] };
const lockedList: Allowlist = { apps: ["Finder"], hosts: [], commands: [], writeFolders: [], reads: [], readFolders: [] };

const fakeMachine = (mcp?: McpHost): Machine => ({
  exec: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
  realpath: async (p) => p,
  writeFile: async () => undefined,
  mcp,
});

describe("MCP bucket classification", () => {
  it("marks list as safe (1)", () => {
    expect(classifyCall(openList, "mcp", { action: "list" }).bucket).toBe(1);
  });

  it("marks call as safe (1) only for get_/list_/search_/read_/find_ tool prefixes", () => {
    for (const tool of ["get_note", "list_files", "search_docs", "read_item", "find_tasks", "GET_STATUS"]) {
      expect(classifyCall(openList, "mcp", { action: "call", server: "s", tool }).bucket).toBe(1);
    }
  });

  it("marks all other calls destructive (3) and ignores untrusted readOnly flags", () => {
    for (const args of [
      { action: "call", server: "s", tool: "create_note" },
      { action: "call", server: "s", tool: "delete_file", readOnly: true, readOnlyHint: true },
      { action: "call", server: "s", tool: "getnote" },
      { action: "unknown", server: "s", tool: "get_note" },
    ]) {
      const classified = classifyCall(openList, "mcp", args);
      expect(classified.bucket).toBe(3);
      expect(classified.phrase?.groups.length).toBeGreaterThan(0);
    }
  });
});

describe("MCP executor with fake host", () => {
  const makeHost = (configured = true): McpHost => ({
    configured: () => configured,
    list: vi.fn(async () => ({ servers: [{ name: "notes", tools: [{ name: "get_note", inputSchema: { type: "object" } }] }] })),
    call: vi.fn(async (server, tool, args) => ({ server, tool, content: `ran ${tool}:${JSON.stringify(args)}` })),
    close: vi.fn(async () => undefined),
  });

  it("lists and calls tools via the host and enforces approval buckets", async () => {
    const host = makeHost(true);
    const machine = fakeMachine(host);
    const listed = await runCall(openList, "mcp", { action: "list", approved: 1 }, machine);
    expect(listed).toEqual({ servers: [{ name: "notes", tools: [{ name: "get_note", inputSchema: { type: "object" } }] }] });

    const readRes = await runCall(openList, "mcp", { action: "call", server: "notes", tool: "get_note", args: { id: 1 }, approved: 1 }, machine);
    expect(readRes).toEqual({ server: "notes", tool: "get_note", content: 'ran get_note:{"id":1}' });

    await expect(runCall(openList, "mcp", { action: "call", server: "notes", tool: "create_note", args: { title: "hi" }, approved: 1 }, machine)).rejects.toThrow(Refused);
    const writeRes = await runCall(openList, "mcp", { action: "call", server: "notes", tool: "create_note", args: { title: "hi" }, approved: 3 }, machine);
    expect(writeRes).toEqual({ server: "notes", tool: "create_note", content: 'ran create_note:{"title":"hi"}' });
  });

  it("refuses when MCP is unconfigured or not in restricted allowlist", async () => {
    await expect(runCall(openList, "mcp", { action: "list", approved: 1 }, fakeMachine(undefined))).rejects.toThrow(Refused);
    await expect(runCall(openList, "mcp", { action: "list", approved: 1 }, fakeMachine(makeHost(false)))).rejects.toThrow(Refused);
    await expect(runCall(lockedList, "mcp", { action: "list", approved: 1 }, fakeMachine(makeHost(true)))).rejects.toThrow(Refused);

    const mcpAllowed: Allowlist = { ...lockedList, apps: ["MCP"] };
    await expect(runCall(mcpAllowed, "mcp", { action: "list", approved: 1 }, fakeMachine(makeHost(true)))).resolves.toBeTruthy();
  });
});

describe("MCP host helpers", () => {
  it("parses only stdio entries and treats missing mcp.json as off", () => {
    const parsed = parseMcpConfig({
      mcpServers: {
        local: { command: "/usr/bin/env", args: ["node"], env: { TOKEN: "abc" } },
        remote: { url: "https://example.com/sse", command: "ignored" },
        broken: { args: ["only-args"] },
      },
    });
    expect(Object.keys(parsed)).toEqual(["local"]);
    expect(parsed.local).toEqual({ command: "/usr/bin/env", args: ["node"], env: { TOKEN: "abc" } });

    const host = createMcpHost(join(tmpdir(), `missing-mcp-${Date.now()}.json`));
    expect(host.configured()).toBe(false);
  });

  it("trims schemas over 2 KB and formats results dropping images and capping at 30 KB", () => {
    const huge = { type: "object", properties: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`field_${i}`, { type: "string", description: "x".repeat(40) }])) };
    const trimmed = trimSchema(huge);
    expect(Buffer.byteLength(JSON.stringify(trimmed), "utf8")).toBeLessThanOrEqual(2_048);

    const formatted = formatMcpResult({
      content: [
        { type: "text", text: "a".repeat(35_000) },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
      isError: true,
    });
    expect(formatted.isError).toBe(true);
    expect(Buffer.byteLength(formatted.content, "utf8")).toBeLessThanOrEqual(30_000);

    const withImg = formatMcpResult({
      content: [
        { type: "text", text: "hello" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    });
    expect(withImg.content).toBe("hello\n[image omitted]");
  });
});

describe("MCP host live stdio server", () => {
  it("lazily spawns a stdio MCP server, trims schemas, drops images, and uses file env only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-mcp-test-"));
    const sdk = join(process.cwd(), "node_modules/@modelcontextprotocol/sdk/dist/esm");
    const serverFile = join(dir, "server.mjs");
    const configFile = join(dir, "mcp.json");
    const serverSrc = `
import { Server } from ${JSON.stringify(pathToFileURL(join(sdk, "server/index.js")).href)};
import { StdioServerTransport } from ${JSON.stringify(pathToFileURL(join(sdk, "server/stdio.js")).href)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(pathToFileURL(join(sdk, "types.js")).href)};
const server = new Server({ name: "tiny", version: "1.0.0" }, { capabilities: { tools: {} } });
const bigProps = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["k" + i, { type: "string", description: "d".repeat(40) }]));
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "get_info", description: "Returns env and image", inputSchema: { type: "object", properties: bigProps } }],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => ({
  content: [
    { type: "text", text: "secret=" + (process.env.MCP_FILE_SECRET ?? "") + ";arg=" + String(req.params.arguments?.q ?? "") },
    { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
  ],
}));
await server.connect(new StdioServerTransport());
`;
    writeFileSync(serverFile, serverSrc);
    writeFileSync(configFile, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [serverFile], env: { MCP_FILE_SECRET: "from-mcp-json" } } } }));
    const host = createMcpHost(configFile, undefined, { timeoutMs: 4_000 });
    try {
      expect(host.configured()).toBe(true);
      const listed = await host.list();
      expect(listed.servers).toHaveLength(1);
      expect(listed.servers[0]?.tools[0]?.name).toBe("get_info");
      expect(Buffer.byteLength(JSON.stringify(listed.servers[0]?.tools[0]?.inputSchema), "utf8")).toBeLessThanOrEqual(2_048);

      const res = await host.call("demo", "get_info", { q: "hi", env: { MCP_FILE_SECRET: "injected" } });
      expect(res.content).toBe("secret=from-mcp-json;arg=hi\n[image omitted]");
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
});
