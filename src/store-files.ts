import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** ENOENT 以外の異常を「存在しない」として扱わない。 */
export async function inspectPath(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** 設定解決済みのルートを固定する。ルート配下ではリンクをたどらない。 */
export async function resolveDocumentsRoot(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error("解決済みの Documents の絶対パスを指定してください。");
  const resolved = resolve(path);
  await requireDirectory(resolved);
  return realpath(resolved);
}

/** リンクではない実ディレクトリだけを受け付ける。 */
export async function requireDirectory(path: string): Promise<void> {
  if (!(await inspectPath(path))?.isDirectory()) throw new Error(`実ディレクトリではありません: ${path}`);
}

/** 版に記録するパスは空でないスラッシュ区切りの相対パスとする。 */
export function relativeSegments(path: string): string[] {
  const segments = path.split("/");
  if (segments.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) {
    throw new Error(`不正な相対パスです: ${path}`);
  }
  return segments;
}

/** 管理対象への書込み前に親を順に確認し、Edit 外へ解決するパスは拒否する。 */
export async function documentPath(root: string, path: string): Promise<string> {
  const segments = relativeSegments(path);
  const filename = resolve(root, ...segments);
  if (relative(root, filename) !== segments.join(sep) ||
      (sep === "\\" && segments.some((part) => /[\\:]|[. ]$/.test(part)))) {
    throw new Error(`Edit 内のパスとして解決できません: ${path}`);
  }
  let directory = root;
  await requireDirectory(directory);
  for (const part of segments.slice(0, -1)) {
    directory = join(directory, part);
    await requireDirectory(directory);
  }
  return filename;
}

/** 読取りでは通常ファイルのみを開き、リンクや特殊ファイルを拒否する。 */
export async function readBytes(path: string): Promise<Buffer | null> {
  const existing = await inspectPath(path);
  if (!existing) return null;
  if (!existing.isFile()) throw new Error(`通常ファイルではありません: ${path}`);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`通常ファイルではありません: ${path}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** UTF-8 を厳密に復号し、先頭の BOM も全文に含める。 */
export function decodeText(bytes: Buffer): string {
  return decoder.decode(bytes);
}

/** 必須ファイルが消えた場合を破損として呼出元に伝える。 */
export async function requireBytes(path: string): Promise<Buffer> {
  const bytes = await readBytes(path);
  if (bytes === null) throw new Error(`ファイルがありません: ${path}`);
  return bytes;
}

/** 圧縮前のバイト列または書込み前後の内容を同定する。 */
export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** ファイルなしと空ファイルを区別して操作記録と比較する。 */
export async function fileHash(path: string): Promise<string | null> {
  const bytes = await readBytes(path);
  return bytes === null ? null : sha256(bytes);
}

/** JSON データを新旧内容の検証に使えるバイト列にする。 */
export function jsonBytes(value: object): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

/** 不変データや一時ファイルを排他的に作成する。 */
export async function writeNew(path: string, bytes: Buffer, mode = 0o600): Promise<void> {
  const handle = await open(path, "wx", mode);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

/** 未完了の一時ファイルは status から見つけられる名前で残す。 */
export function isWriteTemporary(name: string): boolean {
  return /^\.docfolio-(?:write|format)-[0-9a-f-]{36}\.tmp$/.test(name);
}

/** 同じディレクトリで先に全文を書き、既存ファイルを切り詰めずに公開する。 */
export async function replaceFile(
  directory: string, name: string, bytes: Buffer, expected: string | null, check?: () => Promise<void>,
): Promise<void> {
  await requireDirectory(directory);
  const path = join(directory, name);
  if (await fileHash(path) !== expected) throw new Error(`書込み前にファイルが変更されました: ${path}`);
  const mode = (await inspectPath(path))?.mode;
  const temporary = join(directory, `.docfolio-write-${randomUUID()}.tmp`);
  if (check) await check();
  await writeNew(temporary, bytes, mode === undefined ? undefined : mode & 0o777);
  if (expected === null) {
    if (check) await check();
    await link(temporary, path);
    await unlink(temporary);
  } else {
    if (await fileHash(path) !== expected) throw new Error(`書込み中にファイルが変更されました: ${path}`);
    if (check) await check();
    await rename(temporary, path);
  }
}
