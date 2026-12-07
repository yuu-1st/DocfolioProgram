#!/usr/bin/env node
import { Server, specTypeSchemas } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";
import { commandCatalog, type CommandName } from "./command-catalog.js";
import { commandFailure, renderResult, runCommand } from "./commands.js";
import { resolveProjectDocuments } from "./project-config.js";
import { reason } from "./session-store.js";

// CLI コマンドの追加で MCP の公開範囲が変わらないようにする。
const mcpCommands = [
  "status", "advance-a", "advance-b", "start", "commit", "check", "format",
  "id-rename", "id-map", "read", "questions", "view", "html",
] as const satisfies readonly CommandName[];
const tools = mcpCommands
  .map((command) => ({ command, name: `doc_${command.replaceAll("-", "_")}` }));

/** SDK の stdio を使い、入力違反も CLI と同じ構造化 tool error で返す。 */
function createServer(projectRoot: string, documentsRoot: string): Server {
  const server = new Server({ name: "docfolio", version: "0.0.0" }, { capabilities: { tools: {} } });
  const toolList = specTypeSchemas.ListToolsResult["~standard"].validate({
    tools: tools.map(({ name, command }) => ({
      name, description: commandCatalog[command].description,
      inputSchema: z.toJSONSchema(commandCatalog[command].input, { io: "input" }),
    })),
  });
  if (toolList.issues) throw new Error("公開ツールの入力スキーマが不正です。");
  server.setRequestHandler("tools/list", () => toolList.value);
  server.setRequestHandler("tools/call", async ({ params }) => {
    const tool = tools.find(({ name }) => name === params.name);
    const args = params.arguments ?? {};
    const result = tool ? await runCommand(tool.command, args, { projectRoot, documentsRoot: async () => documentsRoot })
      : commandFailure(new Error(`未知のツールです: ${params.name}`));
    const format = "format" in args && args.format === "md" && result.ok ? "md" : "json";
    return server.projectCallToolResult({
      content: [{ type: "text", text: renderResult(result, format) }],
      ...(result.ok ? {} : { isError: true }),
    }, undefined);
  });
  return server;
}

try {
  if (process.argv.length > 2) throw new Error("docfolio-mcp に起動引数はありません。");
  const projectRoot = process.cwd();
  const documentsRoot = await resolveProjectDocuments(projectRoot);
  serveStdio(() => createServer(projectRoot, documentsRoot), {
    onerror: (error) => console.error(`MCP エラー: ${reason(error)}`),
  });
} catch (error) {
  console.error(`MCP 起動エラー: ${reason(error)}`);
  process.exitCode = 1;
}
