import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { commandCatalog } from "./command-catalog.js";
import { requireDirectory, writeNew } from "./store-files.js";

const skill = `---
name: docfolio
description: docfolio の公開コマンドで文書の検証・版管理・取得・比較・HTML生成を行う。
---

# docfolio コマンド利用

対象プロジェクトのルートで \`docfolio <command>\` を起動する。npm スクリプトを設定済みなら
\`npm run docfolio -- <command>\` で実行できる。すべてのコマンドで \`--format json\` を指定できる。
\`read\`、\`questions\`、\`view\` の CLI 既定出力は Markdown。

## コマンドと引数

${Object.values(commandCatalog).map(({ usage, description }) => `- \`${usage}\` — ${description}`).join("\n")}

\`--documents-path\` は既存設定がある場合は同じ場所を指定する。設定がなければ
引数または対話で指定する。対話の空入力では \`notes/Documents/\` を使い、
初期化後に Skill 出力を選べる。非対話または JSON 出力では質問しない。
変更ありの \`commit\` では \`--summary\` または Draft に変更概要が必要。

CLI・MCP の同期領域を使う通常操作（\`status\` を含む）は、最初の同期確認で
\`History/.docfolio-writers/\` が欠落していれば、既存の同期用 SQLite が正常な場合に限り
空の同期ディレクトリを作る。同期用 SQLite が欠落・異常の場合や同名のファイル・リンクがある場合は
修復しない。実行途中で同期ディレクトリが失われても、同じ実行中は再作成しない。

## 実行例

\`\`\`sh
docfolio init --documents-path notes/Documents
docfolio status
docfolio start
docfolio check
docfolio format --check
docfolio commit --summary "編集内容を記録"
docfolio read --revision v1.0.0 --id overview-example --format json
docfolio questions --revision v1.0.0
docfolio view --from v1.0.0 --to v1.0.1
docfolio html
docfolio export-skill --output .github/skills/docfolio
\`\`\`

## MCP

同じプロジェクトルートから \`docfolio-mcp\` を stdio で起動する。
\`init\`、\`repair-sync\`、\`export-skill\` は CLI 専用。それ以外の各コマンドに \`doc_\` で始まるツールがある
（コマンドのハイフンをアンダースコアに置換）。ツールの既定出力は JSON。

## 失敗時の確認

- 終了コード \`1\` または MCP の \`isError\` の場合は理由を確認する。
- 引数の必須・排他条件と、対象のプロジェクトルート、設定、保存版を確認する。
- 診断があれば対象のパス・行を確認する。中断は \`status\` で確認する。
- 保存版の公開後に HTML だけ失敗したときは、再保存せず \`html\` を実行する。
- 初期化後に Skill 出力だけ失敗したときは、出力先を確認して \`export-skill\` を実行する。
`;

/** 既存 Skill を上書きせず、プロジェクト設定や文書に依存しない内容を出力する。 */
export async function exportSkill(projectRoot: string, output: string): Promise<{ path: string }> {
  if (!output.trim() || output.includes("\0")) throw new Error("Skill の出力先ディレクトリを指定してください。");
  const directory = resolve(projectRoot, output);
  const path = resolve(directory, "SKILL.md");
  await mkdir(directory, { recursive: true });
  await requireDirectory(directory);
  try {
    await writeNew(path, Buffer.from(skill), 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`SKILL.md が既にあります: ${path}`, { cause: error });
    throw error;
  }
  return { path };
}
