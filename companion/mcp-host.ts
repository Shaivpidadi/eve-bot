import { readFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * Local stdio MCP host for the Mac companion (docs/mac.md).
 * Reads `mcp.json`, starts each stdio server lazily on first use, caches
 * clients, and closes them on shutdown. Env values come only from mcp.json.
 */
export interface McpServerConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}
export interface McpToolInfo {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: unknown;
}
export interface McpServerList {
  readonly name: string;
  readonly tools: readonly McpToolInfo[];
  readonly error?: string;
}
export interface McpCallResult {
  readonly server: string;
  readonly tool: string;
  readonly content: string;
  readonly isError?: boolean;
}
export interface McpHost {
  configured(): boolean;
  list(): Promise<{ servers: McpServerList[] }>;
  call(server: string, tool: string, args: Record<string, unknown>): Promise<McpCallResult>;
  close(): Promise<void>;
}

const SCHEMA_MAX_BYTES = 2_048;
const RESULT_MAX_BYTES = 30_000;
const CALL_TIMEOUT_MS = 60_000;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parses `mcp.json` into stdio-only server configs; ignores remote/invalid entries. */
export function parseMcpConfig(raw: unknown): Record<string, McpServerConfig> {
  if (!isRecord(raw) || !isRecord(raw.mcpServers)) return {};
  const out: Record<string, McpServerConfig> = {};
  for (const [name, entry] of Object.entries(raw.mcpServers)) {
    if (!name.trim() || !isRecord(entry) || "url" in entry) continue;
    if (typeof entry.command !== "string" || entry.command.trim() === "") continue;
    if (entry.args !== undefined && (!Array.isArray(entry.args) || !entry.args.every((a) => typeof a === "string"))) continue;
    let env: Record<string, string> | undefined;
    if (entry.env !== undefined) {
      if (!isRecord(entry.env)) continue;
      env = Object.fromEntries(Object.entries(entry.env).filter((kv): kv is [string, string] => typeof kv[1] === "string"));
    }
    out[name] = { command: entry.command, ...(entry.args ? { args: entry.args as string[] } : {}), ...(env ? { env } : {}) };
  }
  return out;
}

/** Slices a UTF-8 string to fit within `maxBytes`, appending `suffix` when truncated. */
export function capUtf8(text: string, maxBytes: number, suffix = "\n… (truncated)"): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let end = Math.min(text.length, budget);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > budget) end -= Math.max(1, Math.ceil((Buffer.byteLength(text.slice(0, end), "utf8") - budget) / 3));
  return `${text.slice(0, end)}${suffix}`;
}

/** Caps an MCP tool's JSON inputSchema to `maxBytes` (2 KB default). */
export function trimSchema(schema: unknown, maxBytes = SCHEMA_MAX_BYTES): unknown {
  const value = schema === undefined ? {} : schema;
  const raw = JSON.stringify(value) ?? "{}";
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return value;
  for (let cut = Math.min(raw.length, maxBytes); cut > 0; cut = Math.max(0, cut - Math.max(16, Math.ceil(cut * 0.15)))) {
    const wrapped = { truncated: true, preview: `${raw.slice(0, cut)}…` };
    if (Buffer.byteLength(JSON.stringify(wrapped), "utf8") <= maxBytes) return wrapped;
  }
  return { truncated: true };
}

/** Extracts text from an MCP callTool result, dropping images/audio with a note and capping text to 30 KB. */
export function formatMcpResult(raw: unknown, maxBytes = RESULT_MAX_BYTES): { content: string; isError?: boolean } {
  if (!isRecord(raw)) return { content: capUtf8(String(raw ?? ""), maxBytes) };
  const parts: string[] = [];
  if (Array.isArray(raw.content)) {
    for (const item of raw.content) {
      if (!isRecord(item)) continue;
      if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
      else if (item.type === "image") parts.push("[image omitted]");
      else if (item.type === "audio") parts.push("[audio omitted]");
      else if (item.type === "resource" && isRecord(item.resource)) parts.push(typeof item.resource.text === "string" ? item.resource.text : "[binary resource omitted]");
      else if (item.type === "resource_link") parts.push(`[resource: ${typeof item.name === "string" ? item.name : typeof item.uri === "string" ? item.uri : "link"}]`);
      else parts.push(JSON.stringify(item));
    }
  } else if ("toolResult" in raw) parts.push(typeof raw.toolResult === "string" ? raw.toolResult : JSON.stringify(raw.toolResult));
  return { content: capUtf8(parts.join("\n"), maxBytes), ...(raw.isError === true ? { isError: true } : {}) };
}

export function createMcpHost(configPath: string, log?: (line: string) => void, options?: { timeoutMs?: number }): McpHost {
  const timeoutMs = options?.timeoutMs ?? CALL_TIMEOUT_MS;
  const live = new Map<string, Promise<{ readonly key: string; readonly client: Client }>>();
  let closed = false;

  const loadConfig = (): Record<string, McpServerConfig> => {
    try {
      return parseMcpConfig(JSON.parse(readFileSync(configPath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") log?.(`mcp.json unreadable: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  };

  const connect = async (name: string, cfg: McpServerConfig): Promise<Client> => {
    const key = JSON.stringify(cfg);
    const existing = live.get(name);
    if (existing) {
      const entry = await existing.catch(() => null);
      if (entry && entry.key === key) return entry.client;
      if (live.get(name) === existing) live.delete(name);
      await entry?.client.close().catch(() => undefined);
    }
    const defaultPath = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin"}`;
    const ref: { p?: Promise<{ readonly key: string; readonly client: Client }> } = {};
    const starting = (async () => {
      const transport = new StdioClientTransport({ command: cfg.command, args: cfg.args ? [...cfg.args] : [], env: { PATH: defaultPath, ...(cfg.env ?? {}) }, stderr: "ignore" });
      const client = new Client({ name: "eve-companion", version: "0.2.0" });
      transport.onclose = () => { if (live.get(name) === ref.p) live.delete(name); };
      try {
        await client.connect(transport, { timeout: timeoutMs });
      } catch (error) {
        if (live.get(name) === ref.p) live.delete(name);
        await transport.close().catch(() => undefined);
        throw error;
      }
      if (closed) {
        await client.close().catch(() => undefined);
        throw new Error("MCP host closed");
      }
      log?.(`mcp server "${name}" started`);
      return { key, client };
    })();
    ref.p = starting;
    live.set(name, starting);
    return (await starting).client;
  };

  return {
    configured: () => Object.keys(loadConfig()).length > 0,
    async list() {
      const servers: McpServerList[] = [];
      for (const [name, serverCfg] of Object.entries(loadConfig())) {
        try {
          const listed = await (await connect(name, serverCfg)).listTools(undefined, { timeout: timeoutMs });
          servers.push({ name, tools: listed.tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), inputSchema: trimSchema(t.inputSchema) })) });
        } catch (error) {
          servers.push({ name, tools: [], error: error instanceof Error ? error.message : String(error) });
        }
      }
      return { servers };
    },
    async call(server, tool, args) {
      const serverCfg = loadConfig()[server];
      if (!serverCfg) throw new Error(`MCP server "${server}" is not configured.`);
      if (!tool.trim()) throw new Error("MCP call requires a tool name.");
      const result = await (await connect(server, serverCfg)).callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs });
      return { server, tool, ...formatMcpResult(result) };
    },
    async close() {
      closed = true;
      const entries = [...live.values()];
      live.clear();
      await Promise.allSettled(entries.map((pending) => pending.then((e) => e.client.close())));
    },
  };
}
