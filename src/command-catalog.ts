import { z } from "zod/v4";

const value = z.string().min(1);
const filePath = value.refine((text) => Boolean(text.trim()) && !text.includes("\0"), "有効なパスを指定してください。");
const selection = { id: value.optional(), shortId: value.optional() };
const format = z.enum(["json", "md"]).optional();
const pair = z.strictObject({ from: value, to: value });
const empty = z.strictObject({});

/** 同時指定できない範囲のうち、実際に指定された数を数える。 */
function specified(...values: (string | undefined)[]): number {
  return values.filter((text) => text !== undefined).length;
}

export const commandCatalog = {
  init: { input: z.strictObject({ documentsPath: filePath.optional() }),
    usage: "init [--documents-path <パス>]", description: "設定と Documents の不足する構成を初期化する。" },
  status: { input: empty, usage: "status", description: "保存版・編集状態・未確定変更・中断を確認する。" },
  "repair-sync": { input: empty, usage: "repair-sync",
    description: "CLI 専用。対象への書込みを止めてから、欠落した同期ディレクトリだけを復旧する。" },
  "advance-a": { input: empty, usage: "advance-a", description: "次回の編集区切りを A にする。" },
  "advance-b": { input: empty, usage: "advance-b", description: "次回の編集区切りを B にする。" },
  start: { input: empty, usage: "start", description: "編集を開始する。" },
  commit: { input: z.strictObject({ summary: value.optional(), next: z.string().optional() }),
    usage: "commit [--summary <変更概要>] [--next <次回メモ>]", description: "変更があれば版を公開し、HTML を生成する。" },
  check: { input: empty, usage: "check", description: "現在の文書を検証する。" },
  format: { input: z.strictObject({ check: z.boolean().optional() }),
    usage: "format [--check]", description: "書式を整形する。--check は読取りのみで不適合を検出する。" },
  "id-rename": { input: z.strictObject({ changes: z.array(pair).min(1) }),
    usage: "id-rename --from <旧ID> --to <新ID> [--from <旧ID> --to <新ID> …]",
    description: "正式 ID を一括改名する。--from と直後の --to を一組として指定する。" },
  "id-map": { input: pair, usage: "id-map --from <旧ID> --to <新ID>", description: "手編集済みの改名対応を一組登録する。" },
  read: { input: z.strictObject({ revision: value, ...selection, format })
    .refine(({ id, shortId }) => specified(id, shortId) === 1, "id または shortId を一つ指定してください。"),
    usage: "read --revision <版> (--id <正式ID> | --short-id <短縮ID>) [--format json|md]",
    description: "保存版から仕様を取得する。" },
  questions: { input: z.strictObject({ revision: value, ...selection, format })
    .refine(({ id, shortId }) => specified(id, shortId) <= 1, "id と shortId は同時に指定できません。"),
    usage: "questions --revision <版> [--id <正式ID> | --short-id <短縮ID>] [--format json|md]",
    description: "保存版の全体または指定範囲の未決定事項を取得する。" },
  view: { input: z.strictObject({ from: value, to: value, id: value.optional(), fromShortId: value.optional(),
    toShortId: value.optional(), format }).refine(({ id, fromShortId, toShortId }) =>
      specified(id, fromShortId, toShortId) <= 1, "id・fromShortId・toShortId は同時に指定できません。"),
    usage: "view --from <版> --to <版> [--id <正式ID> | --from-short-id <短縮ID> | --to-short-id <短縮ID>] [--format json|md]",
    description: "二つの版の全体または指定範囲を比較する。" },
  html: { input: empty, usage: "html", description: "閲覧用 HTML を生成する。保存版は作らない。" },
  "export-skill": { input: z.strictObject({ output: filePath }),
    usage: "export-skill --output <出力先ディレクトリ>", description: "公開コマンドの利用 Skill を新規出力する。" },
};

export type CommandName = keyof typeof commandCatalog;

/** 実際に公開するコマンドだけを許可する。 */
export function isCommandName(value: string | undefined): value is CommandName {
  return value !== undefined && Object.hasOwn(commandCatalog, value);
}

/** Markdown との切替がある取得・比較コマンドを識別する。 */
export function isQueryCommand(command: CommandName): boolean {
  return command === "read" || command === "questions" || command === "view";
}
