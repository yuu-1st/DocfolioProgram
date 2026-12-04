#!/usr/bin/env node
import { createInterface, type Interface } from "node:readline";
import { commandCatalog, isCommandName, isQueryCommand, type CommandName } from "./command-catalog.js";
import { commandFailure, renderResult, runCommand } from "./commands.js";
import { resolveProjectDocuments } from "./project-config.js";

type CliFormat = "text" | "json" | "md";

/** 値の欠落を、後続のオプションを消費する前に判定する。 */
function optionValue(args: readonly string[], index: number, flag: string, freeText = false): string {
  const value = args[index];
  if (value === undefined || (value === "" && flag !== "--next") ||
      (freeText ? /^--\S*$/u.test(value) : value.startsWith("--"))) {
    throw new Error(`${flag} の値を指定してください。`);
  }
  return value;
}

/** CLI のオプションを MCP と共有する入力へ変換する。改名の組は並びも検証する。 */
function parseOptions(command: CommandName, args: readonly string[]): { input: object; format: CliFormat } {
  const query = isQueryCommand(command);
  const input: Record<string, unknown> = {};
  const keys = new Map(Object.keys(commandCatalog[command].input.shape)
    .map((key) => [`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`, key]));
  const changes: { from: string; to: string }[] = [];
  let format: CliFormat | undefined;
  for (let i = 0; i < args.length; i++) {
    // オプションと同形の本文は --next=--注記 のように値を明示できる。
    const attached = command === "commit" ? /^(--(?:summary|next))=([\s\S]*)$/u.exec(args[i]) : null;
    const flag = attached?.[1] ?? args[i];
    if (flag === "--format") {
      if (format) throw new Error("--format は一度だけ指定できます。");
      const value = optionValue(args, ++i, flag);
      if (value !== "json" && !(value === "md" && query)) {
        throw new Error(`${command} の --format には ${query ? "json または md" : "json"} を指定してください。`);
      }
      format = value;
    } else if (command === "id-rename" && flag === "--from") {
      const from = optionValue(args, ++i, flag);
      if (args[++i] !== "--to") throw new Error("--from <旧ID> の直後に --to <新ID> を指定してください。");
      changes.push({ from, to: optionValue(args, ++i, "--to") });
    } else {
      const key = keys.get(flag);
      if (!key || key === "changes") throw new Error(`未知の引数です: ${flag}`);
      if (Object.hasOwn(input, key)) throw new Error(`${flag} は一度だけ指定できます。`);
      input[key] = flag === "--check" ? true : attached?.[2] ??
        optionValue(args, ++i, flag, command === "commit" && (key === "summary" || key === "next"));
    }
  }
  if (command === "id-rename") input.changes = changes;
  if (query) input.format = format ?? "md";
  return { input, format: format ?? (query ? "md" : "text") };
}

/** TTY 入力は必要な質問まで開かず、複数行が続けて入力されても順に使う。 */
function terminalInput() {
  let reader: Interface | undefined;
  let lines: AsyncIterator<string> | undefined;
  return {
    /** 端末に質問を表示し、入力が閉じられた場合は空行と区別する。 */
    async ask(prompt: string): Promise<string> {
      reader ??= createInterface({ input: process.stdin, output: process.stderr });
      lines ??= reader[Symbol.asyncIterator]();
      process.stderr.write(prompt);
      const answer = await lines.next();
      if (answer.done) throw new Error("対話入力が終了しました。");
      return answer.value;
    },
    /** 処理終了後に端末の入力監視を残さない。 */
    close(): void {
      reader?.close();
    },
  };
}

/** 起動時の cwd を固定し、機械向け出力と終了コードを一度だけ返す。 */
async function main(args: readonly string[], projectRoot: string): Promise<void> {
  const [command, ...options] = args;
  let format: CliFormat = options.some((flag, index) => flag === "--format" && options[index + 1] === "json") ? "json" : "text";
  const input = terminalInput();
  try {
    if (!isCommandName(command)) {
      throw new Error(command ? `未知のコマンドです: ${command}` : "使用法: docfolio <command> [引数]");
    }
    const parsed = parseOptions(command, options);
    format = parsed.format;
    const result = await runCommand(command, parsed.input, {
      projectRoot, documentsRoot: () => resolveProjectDocuments(projectRoot),
      ask: command === "init" && process.stdin.isTTY && format !== "json" ? input.ask : undefined,
    });
    const stream = result.ok ? process.stdout : process.stderr;
    const text = renderResult(result, format);
    stream.write(text.endsWith("\n") ? text : `${text}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${renderResult(commandFailure(error), format)}\n`);
    process.exitCode = 1;
  } finally {
    input.close();
  }
}

await main(process.argv.slice(2), process.cwd());
