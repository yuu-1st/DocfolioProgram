import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { checkDocuments, type DocumentIndex, type RenamePair } from "./check.js";
import { isFormalId } from "./document.js";
import { isHash, isRenamePairs, isVersion, readJson, record, type RevisionId, type RevisionSummary } from "./revision-data.js";
import {
  decodeText, inspectPath, jsonBytes, relativeSegments, requireBytes, requireDirectory, sha256, writeNew,
} from "./store-files.js";
import type { DocumentSource } from "./source.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const metadataNames = ["manifest.json", "ids.json", "renames.json"] as const;

interface ManifestEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface RestoredRevision extends RevisionSummary {
  readonly documents: readonly DocumentSource[];
  readonly ids: readonly RevisionId[];
  readonly renames: readonly RenamePair[];
}

type RevisionContent = Omit<RestoredRevision, keyof RevisionSummary>;

/** 外部入力が版ディレクトリの名前になり得る箇所を集約する。 */
function versionDirectory(history: string, version: string): string {
  if (!isVersion(version)) throw new Error(`不正な版番号です: ${version}`);
  return join(history, version);
}

/** スナップショットは元の文書パスではなく、manifest 内の順序で参照する。 */
function snapshotName(index: number): string {
  return `${index}.md.gz`;
}

/** manifest の配置は復元結果にのみ使い、ファイル名の生成には使わない。 */
async function readManifest(directory: string): Promise<ManifestEntry[]> {
  const value = readJson(await requireBytes(join(directory, "manifest.json")), "manifest.json");
  if (!Array.isArray(value)) throw new Error("manifest.json の配置一覧が不正です。");
  const paths = new Set<string>();
  const manifest: ManifestEntry[] = [];
  for (const entry of value) {
    if (!record(entry) || typeof entry.path !== "string" || paths.has(entry.path) || !isHash(entry.sha256)) {
      throw new Error("manifest.json の配置または SHA-256 が不正です。");
    }
    const leaf = relativeSegments(entry.path).at(-1)!;
    if (!leaf.endsWith(".md") || leaf === "README.md") throw new Error(`管理対象外の配置です: ${entry.path}`);
    paths.add(entry.path);
    manifest.push({ path: entry.path, sha256: entry.sha256 });
  }
  return manifest;
}

/** 3 桁の範囲のゼロ埋めと、1000 以上の正規表現を検査する。 */
function isShortId(value: unknown): value is string {
  return typeof value === "string" && /^S-(?!000$)(?:[0-9]{3}|[1-9][0-9]{3,})$/.test(value);
}

/** 版内で正式 ID、短縮 ID がそれぞれ一意であることを検証する。 */
async function readIds(directory: string): Promise<RevisionId[]> {
  const value = readJson(await requireBytes(join(directory, "ids.json")), "ids.json");
  if (!Array.isArray(value)) throw new Error("ids.json の ID 索引が不正です。");
  const formal = new Set<string>();
  const short = new Set<string>();
  const ids: RevisionId[] = [];
  for (const entry of value) {
    if (!record(entry) || typeof entry.id !== "string" || !isFormalId(entry.id) || formal.has(entry.id) ||
        !isShortId(entry.shortId) || short.has(entry.shortId) || (entry.type !== "main" && entry.type !== "item") ||
        typeof entry.path !== "string" || typeof entry.line !== "number" || !Number.isSafeInteger(entry.line) || entry.line < 1) {
      throw new Error("ids.json の ID、短縮IDまたは定義位置が不正です。");
    }
    formal.add(entry.id);
    short.add(entry.shortId);
    ids.push({ id: entry.id, shortId: entry.shortId, type: entry.type, path: entry.path, line: entry.line });
  }
  return ids;
}

/** 廃止済みの ID にも使った番号は再利用しない。 */
export async function allocateRevisionIds(
  history: string, revisions: readonly RevisionSummary[], index: DocumentIndex,
  base: RestoredRevision | null, renames: readonly RenamePair[],
): Promise<RevisionId[]> {
  await requireDirectory(history);
  let max = 0n;
  for (const revision of revisions) {
    const directory = versionDirectory(history, revision.version);
    await requireDirectory(directory);
    for (const { shortId } of revision.version === base?.version ? base.ids : await readIds(directory)) {
      const number = BigInt(shortId.slice(2));
      if (number > max) max = number;
    }
  }
  const previous = new Map(base?.ids.map(({ id, shortId }) => [id, shortId]));
  const oldNames = new Map(renames.map(({ oldId, newId }) => [newId, oldId]));
  return [...index].map(([id, [definition]]) => {
    const oldId = oldNames.get(id);
    const shortId = previous.get(oldId ?? id) ?? `S-${(++max).toString().padStart(3, "0")}`;
    return { id, shortId, type: definition.type, path: definition.path, line: definition.idRange!.line };
  });
}

/** 書込みと復元が同じ検証を使い、チェック済みのバイト列からだけ結果を作る。 */
async function readRevisionContent(
  history: string, version: string, previousVersion?: string,
): Promise<RevisionContent> {
  await requireDirectory(history);
  const directory = versionDirectory(history, version);
  await requireDirectory(directory);
  const manifest = await readManifest(directory);
  const ids = await readIds(directory);
  const renames = readJson(await requireBytes(join(directory, "renames.json")), "renames.json");
  if (!isRenamePairs(renames)) throw new Error("renames.json の改名対応が不正です。");
  const documents: DocumentSource[] = [];
  for (const [index, { path, sha256: expected }] of manifest.entries()) {
    const bytes = await decompress(await requireBytes(join(directory, snapshotName(index))));
    if (sha256(bytes) !== expected) throw new Error(`${version} の SHA-256 が一致しません: ${path}`);
    documents.push({ path, text: decodeText(bytes) });
  }
  const previous = new Map<string, string>();
  if (renames.length && previousVersion) {
    const directory = versionDirectory(history, previousVersion);
    await requireDirectory(directory);
    for (const entry of await readIds(directory)) previous.set(entry.id, entry.shortId);
  }
  const result = checkDocuments(documents, { baseIds: new Set(previous.keys()), pairs: renames });
  if (!result.ok || result.index.size !== ids.length) {
    throw new Error(`${version} の本文、ID 索引または改名対応が不整合です。`);
  }
  const confirmedNames = new Map(renames.map(({ oldId, newId }) => [newId, oldId]));
  for (const { id, path, line, type, shortId } of ids) {
    const definition = result.index.get(id)?.[0];
    const oldId = confirmedNames.get(id);
    if (!definition || definition.path !== path || definition.type !== type || definition.idRange?.line !== line ||
        (oldId !== undefined && previous.get(oldId) !== shortId)) {
      throw new Error(`${version} の ID 索引が本文または改名対応と一致しません: ${id}`);
    }
  }
  return { documents, ids, renames };
}

/** index から得た公開情報と、検証済みの保存内容を返す。 */
export async function readRevision(
  history: string, summary: RevisionSummary, previousVersion?: string,
): Promise<RestoredRevision> {
  return { ...summary, ...await readRevisionContent(history, summary.version, previousVersion) };
}

/** 不変データを排他的に作成し、読戻しを完了するまで index は変更しない。 */
export async function stageRevision(
  history: string, version: string, documents: readonly DocumentSource[],
  ids: readonly RevisionId[], renames: readonly RenamePair[], previousVersion: string | undefined, check: () => Promise<void>,
): Promise<void> {
  await requireDirectory(history);
  const directory = versionDirectory(history, version);
  const manifest = documents.map(({ path, text }) => ({ path, sha256: sha256(text) }));
  await check();
  await mkdir(directory, { mode: 0o700 });
  for (const [index, { text }] of documents.entries()) {
    await writeNew(join(directory, snapshotName(index)), await compress(Buffer.from(text)));
  }
  await writeNew(join(directory, "manifest.json"), jsonBytes(manifest));
  await writeNew(join(directory, "ids.json"), jsonBytes(ids));
  await writeNew(join(directory, "renames.json"), jsonBytes(renames));
  const restored = await readRevisionContent(history, version, previousVersion);
  if (!jsonBytes(restored.documents).equals(jsonBytes(documents)) ||
      !jsonBytes(restored.ids).equals(jsonBytes(ids)) || !jsonBytes(restored.renames).equals(jsonBytes(renames))) {
    throw new Error(`${version} を読み戻した結果が書込み前の値と一致しません。`);
  }
}

/** 公開済みのディレクトリで、既知の要素の欠落とその版に属さない要素を区別する。 */
export async function inspectPublishedRevision(history: string, version: string): Promise<string[]> {
  const directory = versionDirectory(history, version);
  await requireDirectory(directory);
  const manifest = await readManifest(directory);
  const expected = new Set<string>([...metadataNames, ...manifest.map((_, index) => snapshotName(index))]);
  const residue: string[] = [];
  for (const name of await readdir(directory)) {
    if (!expected.delete(name)) residue.push(`History/${version}/${name}`);
    else if (!(await inspectPath(join(directory, name)))?.isFile()) {
      throw new Error(`公開済みの版に通常ファイルでない要素があります: History/${version}/${name}`);
    }
  }
  if (expected.size) throw new Error(`公開済みの ${version} に不足する要素があります: ${[...expected].join(", ")}`);
  return residue;
}
