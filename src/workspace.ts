import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { checkDocuments, type CheckResult, type RenameValidation } from "./check.js";
import { formatDocument } from "./format.js";
import type { DocumentSource } from "./source.js";

/** 設定と管理状態は呼出元が解決して渡す。ディスク上の管理状態はこの層では更新しない。 */
export interface DocumentWorkspace {
  /** 呼出元で設定を解決済みの文書ルート（絶対パス）。 */
  readonly documentRoot: string;
  readonly initialized: boolean;
  readonly editing: boolean;
  readonly interruption: {
    readonly kind: "unpublished-revision" | "residue" | "post-publication" | "rename" | "indeterminate";
    readonly reason?: string;
  } | null;
}

export class WorkspaceError extends Error {
  /** 検証の診断とは別に、成立条件または読取りのエラーを伝える。 */
  constructor(
    readonly code: "invalid-root" | "uninitialized" | "not-editing" | "interrupted" | "read-failed",
    message: string,
    readonly path?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkspaceError";
  }
}

export interface FormatFileIssue {
  readonly path: string;
  readonly lines: readonly number[];
}

export interface FormatCheckResult {
  readonly ok: boolean;
  readonly files: readonly FormatFileIssue[];
}

export type FormatWriteResult =
  | { readonly ok: true; readonly written: readonly string[] }
  | { readonly ok: false; readonly written: readonly string[]; readonly failed: { readonly path: string; readonly cause: unknown } };

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const noFollow = constants.O_NOFOLLOW ?? 0;

/** 通常ファイルだけを開く。書込みモードでもこの時点では作成・切り詰めをしない。 */
async function openDocument(filename: string, flag: number) {
  if (!(await lstat(filename)).isFile()) throw new Error("通常ファイルではありません。");
  const handle = await open(filename, flag | noFollow);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("通常ファイルではありません。");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** README.md とリンクを除外し、管理対象の UTF-8 文書を相対パス順に収集する。 */
export async function collectDocuments(documentRoot: string): Promise<DocumentSource[]> {
  if (!isAbsolute(documentRoot)) {
    throw new WorkspaceError("invalid-root", "解決済みの文書ルートを絶対パスで指定してください。");
  }
  const documents: DocumentSource[] = [];
  /** 実ディレクトリだけを再帰走査する。 */
  async function collect(relative: string): Promise<void> {
    const directory = join(documentRoot, relative);
    let entries;
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error("実ディレクトリではありません。");
      entries = await readdir(directory, { withFileTypes: true });
    } catch (cause) {
      throw new WorkspaceError("read-failed", `文書ディレクトリを読み取れません: ${relative || "."}`, relative || ".", { cause });
    }
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await collect(path);
      } else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md") {
        try {
          const handle = await openDocument(join(documentRoot, path), constants.O_RDONLY);
          try {
            documents.push({ path, text: decoder.decode(await handle.readFile()) });
          } finally {
            await handle.close();
          }
        } catch (cause) {
          throw new WorkspaceError("read-failed", `文書を読み取れません: ${path}`, path, { cause });
        }
      }
    }
  }
  await collect("");
  return documents.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** 注入された管理状態を使い、書込み禁止のときは走査・書込みより先に停止する。 */
function requireWorkspace(workspace: DocumentWorkspace, writing: boolean): void {
  if (workspace.initialized !== true) throw new WorkspaceError("uninitialized", "Documents が未初期化です。init を実行してください。");
  if (!writing) return;
  if (workspace.interruption !== null) {
    const reason = workspace.interruption?.reason;
    throw new WorkspaceError("interrupted",
      `中断状態がないことを確認できません。status で状態を確認し、手作業で復旧してください。${reason ? ` ${reason}` : ""}`);
  }
  if (workspace.editing !== true) throw new WorkspaceError("not-editing", "編集中でないため、書式を整形できません。");
}

/** 初期化済みの現在の編集内容を検証する。非編集中・中断中でも書き込まない。 */
export async function checkWorkspace(workspace: DocumentWorkspace, rename?: RenameValidation): Promise<CheckResult> {
  requireWorkspace(workspace, false);
  return checkDocuments(await collectDocuments(workspace.documentRoot), rename);
}

/** 初期化済みの管理対象を読み取り、書式に適合しないファイルと行だけを返す。 */
export async function checkWorkspaceFormat(workspace: DocumentWorkspace): Promise<FormatCheckResult> {
  requireWorkspace(workspace, false);
  const documents = await collectDocuments(workspace.documentRoot);
  const files = documents.flatMap(({ path, text }) => {
    const { lines } = formatDocument(text);
    return lines.length ? [{ path, lines }] : [];
  });
  return { ok: files.length === 0, files };
}

/** 内容を書き切ってから Edit 内のパスを置き換え、元の inode を変更しない。 */
async function writeDocument(root: string, path: string, text: string, check?: () => Promise<void>): Promise<void> {
  let directory = root;
  const segments = path.split("/");
  for (const part of segments.slice(0, -1)) {
    if (!(await lstat(directory)).isDirectory()) throw new Error("文書の親が実ディレクトリではありません。");
    directory = join(directory, part);
  }
  if (!(await lstat(directory)).isDirectory()) throw new Error("文書の親が実ディレクトリではありません。");
  const filename = join(directory, segments.at(-1)!);
  const original = await openDocument(filename, constants.O_WRONLY);
  const stat = await original.stat({ bigint: true }).finally(() => original.close());
  const temporary = join(directory, `.docfolio-format-${randomUUID()}.tmp`);
  if (check) await check();
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.chmod(Number(stat.mode & 0o777n));
    } finally {
      await handle.close();
    }
    const current = await lstat(filename, { bigint: true });
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new Error("整形中に文書が差し替わりました。");
    }
    if (check) await check();
    await rename(temporary, filename);
  } catch (error) {
    try {
      await rm(temporary, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "文書の整形と一時ファイルの削除に失敗しました。");
    }
    throw error;
  }
}

/** 編集中かつ中断がない場合だけ不適合ファイルを更新し、失敗箇所以降は処理しない。 */
export async function formatWorkspace(workspace: DocumentWorkspace, check?: () => Promise<void>): Promise<FormatWriteResult> {
  requireWorkspace(workspace, true);
  const root = workspace.documentRoot;
  const documents = await collectDocuments(root);
  const written: string[] = [];
  for (const doc of documents) {
    const { text, lines } = formatDocument(doc.text);
    if (!lines.length) continue;
    try {
      await writeDocument(root, doc.path, text, check);
    } catch (cause) {
      return { ok: false, written, failed: { path: doc.path, cause } };
    }
    written.push(doc.path);
  }
  return { ok: true, written };
}
