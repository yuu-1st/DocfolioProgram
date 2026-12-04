import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export const cliEntry = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const mcpEntry = fileURLToPath(new URL("../../dist/mcp.js", import.meta.url));

export async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "docfolio-entry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function snapshot(root: string) {
  return Promise.all((await readdir(root, { recursive: true })).sort().map(async (path) => {
    const absolute = join(root, path);
    const { mode, ino, mtimeNs, ctimeNs, size } = await lstat(absolute, { bigint: true });
    const content = (mode & 0o170000n) === 0o100000n ? await readFile(absolute) : null;
    return { path, mode, ino, mtimeNs, ctimeNs, size, content };
  }));
}

export function cli(cwd: string, args: string[], status = 0) {
  const result = spawnSync(process.execPath, [cliEntry, ...args], { cwd, encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null, args.join(" "));
  assert.equal(result.status, status, `${args.join(" ")}\n${result.stdout}${result.stderr}`);
  return result;
}

export function cliJson(cwd: string, args: string[], status = 0) {
  const { stdout, stderr } = cli(cwd, [...args, "--format", "json"], status);
  assert.equal(status === 0 ? stderr : stdout, "", args.join(" "));
  const value = JSON.parse(status === 0 ? stdout : stderr);
  if (status !== 0) assert.ok(value.reason, args.join(" "));
  return value;
}

export async function connectMcp(t: TestContext, cwd: string) {
  const child = spawn(process.execPath, [mcpEntry], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(child, "close");
  // 起動時のエラーも後片付けまで捕捉する。
  void closed.catch(() => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const stop = async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    try { await closed; } finally { clearTimeout(timer); }
  };
  t.after(stop);
  let id = 0;
  const send = (payload: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  const request = async (method: string, params = {}) => {
    const requestId = ++id;
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      send({ id: requestId, method, params });
      const line = await lines.next();
      assert.equal(line.done, false, `${method}: 応答なし ${stderr}`);
      const response = JSON.parse(line.value!);
      assert.equal(response.id, requestId, method);
      assert.equal(response.error, undefined, `${method}: ${JSON.stringify(response.error)}`);
      return response.result;
    } finally { clearTimeout(timer); }
  };
  const initialized = await request("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "docfolio-test", version: "1" },
  });
  assert.equal(initialized.serverInfo.name, "docfolio");
  send({ method: "notifications/initialized" });
  return {
    list: () => request("tools/list"),
    async call(name: string, args = {}, error = false) {
      const result = await request("tools/call", { name, arguments: args });
      assert.equal(result.isError ?? false, error, `${name} ${JSON.stringify(args)} → ${JSON.stringify(result)}`);
      assert.equal(result.content.length, 1, name);
      assert.equal(result.content[0].type, "text", name);
      return result.content[0].text as string;
    },
  };
}

export const sharedCommands = [
  "status", "advance-a", "advance-b", "start", "commit", "check", "format", "id-rename",
  "id-map", "read", "questions", "view", "html",
];
export const toolName = (command: string) => `doc_${command.replaceAll("-", "_")}`;
