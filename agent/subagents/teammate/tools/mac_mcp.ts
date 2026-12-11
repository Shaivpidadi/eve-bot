import { defineTool } from "eve/tools";
import { z } from "zod";

import { macApproval, onMac, type MacPlan } from "../lib/mac";

/** The owner's local stdio MCP servers on their Mac (docs/mac.md). */
const inputSchema = z.object({
  jobId: z.string(),
  action: z.enum(["list", "call"]).describe("list: the configured local MCP servers and their tools. call: run one tool on a named server."),
  server: z.string().max(200).optional().describe("For call: the MCP server's exact name, as list gives it."),
  tool: z.string().max(200).optional().describe("For call: the tool's exact name on that server."),
  args: z.record(z.string(), z.unknown()).optional().describe("For call: the tool's arguments object."),
});
type Input = z.infer<typeof inputSchema>;

const plan = (input: Input): MacPlan => ({
  tool: "mcp",
  args: { action: input?.action, server: input?.server, tool: input?.tool, ...(input?.args !== undefined ? { args: input.args } : {}) },
  request: { kind: "app", name: "MCP" },
});
const label = ({ action, server, tool }: Input) =>
  action === "call" ? `Call MCP tool "${tool ?? ""}" on "${server ?? ""}" on the Mac` : "List local MCP tools on the Mac";

export default defineTool({
  description:
    "Use the owner's local MCP servers on their Mac: list available servers and tools, or call a tool by server and name (read-only names starting with get_/list_/search_/read_/find_ run at once; other calls ask first).",
  inputSchema,
  approval: macApproval(plan, label),
  label: { start: label },
  async execute(input, ctx) {
    return onMac(ctx, input.jobId, input, plan);
  },
});
