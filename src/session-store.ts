import { randomUUID } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  isHash, isVersion, readJson, readProjectState, readRevisionIndex, record, waitingState,
  type EditingState, type ProjectState, type RevisionSummary,
} from "./revision-data.js";
import { inspectPublishedRevision } from "./revision-store.js";
import { isSessionLock } from "./session-lock.js";
import {
  documentPath, fileHash, inspectPath, isWriteTemporary, jsonBytes, readBytes,
  relativeSegments, replaceFile, requireBytes, requireDirectory, sha256,
} from "./store-files.js";

const indexName = "index.json";
const stateName = "state.json";
const operationName = "operation.json";
export const draftName = "revision.md";

export interface SessionPaths {
  readonly root: string;
  readonly history: string;
  readonly edit: string;
  readonly draft: string;
  readonly html: string;
}

interface Hashed<T> {
  readonly value: T;
  readonly hash: string;
}

export interface StoreControl {
  readonly index: Hashed<RevisionSummary[]>;
  readonly management: Hashed<ProjectState>;
}

interface Transition {
  readonly before: string | null;
  readonly after: string;
}

export interface PublicationOperation {
  readonly kind: "commit";
  readonly version: string;
  readonly state: Transition;
  readonly draft: Transition;
}

export interface RenameOperation {
  readonly kind: "rename";
  readonly state: Transition;
  readonly files: readonly (Transition & { readonly path: string })[];
}

type Operation = PublicationOperation | RenameOperation;

export type Interruption =
  | { readonly kind: "unpublished-revision"; readonly version: string }
  | { readonly kind: "residue"; readonly paths: readonly string[] }
  | { readonly kind: "post-publication"; readonly version: string; readonly statePending: boolean; readonly draftPending: boolean }
  | {
    readonly kind: "rename";
    readonly files: readonly { readonly path: string; readonly status: "written" | "not-written" | "unknown" }[];
    readonly registration: "registered" | "not-registered" | "unknown";
  }
  | { readonly kind: "indeterminate"; readonly reason: string };

export interface StoreInspection {
  readonly initialized: boolean;
  readonly management: StoreControl["management"] | null;
  readonly index: StoreControl["index"] | null;
  readonly interruptions: readonly Interruption[];
}

/** 設定探索は行わず、Documents 内の固定配置を使う。 */
export function sessionPaths(root: string): SessionPaths {
  return { root, history: join(root, "History"), edit: join(root, "Edit"), draft: join(root, "Draft"), html: join(root, "Html") };
}

/** 旧データだけの History と、破損・中断情報を出すべき docfolio の History を区別する。 */
export async function hasStoreEvidence(paths: SessionPaths): Promise<boolean> {
  if (!(await inspectPath(paths.history))?.isDirectory()) return false;
  const entries = await readdir(paths.history, { withFileTypes: true });
  if (entries.some(({ name }) => name === stateName || name === operationName || isSessionLock(name))) return true;
  if (entries.some(({ name }) => name === indexName) && !(await isLegacyIndex(paths.history))) return true;
  for (const entry of entries) {
    if (isVersion(entry.name) && entry.isDirectory() && !(await isLegacyRevision(join(paths.history, entry.name)))) return true;
  }
  return false;
}

/** 同名の index は、旧ツールが出力する包みを確認できたときだけ診断対象から除く。 */
async function isLegacyIndex(history: string): Promise<boolean> {
  try {
    const index = readJson(await requireBytes(join(history, indexName)), indexName);
    return record(index) && (index.version === 1 || index.version === 2) && Array.isArray(index.revisions);
  } catch {
    // 読めない index は旧形式とみなさず、既存の中断診断に委ねる。
    return false;
  }
}

/** 三成分の版名は両形式で使う。旧版固有の配置を確認し、形式不明の残存物は診断対象に残す。 */
async function isLegacyRevision(directory: string): Promise<boolean> {
  try {
    await requireDirectory(directory);
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some(({ name }) => name === "ids.json" || name === "renames.json" || /^\d+\.md\.gz$/.test(name))) {
      return false;
    }
    if (entries.some(({ name }) => name === "manifest.json")) {
      const manifest = readJson(await requireBytes(join(directory, "manifest.json")), "manifest.json");
      return record(manifest) && Array.isArray(manifest.files);
    }
    return entries.length === 1 && entries[0].name === "files" && entries[0].isDirectory();
  } catch {
    return false;
  }
}

/** 管理ファイルの欠落は、書込み順の登録前にも判定できる。 */
export function lacksStoreMetadata(names: readonly string[]): boolean {
  return !names.includes(indexName) || !names.includes(stateName);
}

/** 途中で失敗した読取りを「入力なし」と混同しない。 */
export async function readDraft(paths: SessionPaths): Promise<Buffer | null> {
  await requireDirectory(paths.draft);
  return readBytes(join(paths.draft, draftName));
}

/** Journal の各ハッシュは、空欄の前状態と書込み後を区別して保持する。 */
function isTransition(value: unknown): value is Transition {
  return record(value) && (value.before === null || isHash(value.before)) && isHash(value.after);
}

/** 操作記録を推測で補わず、壊れていれば判定不能にする。 */
function readOperation(bytes: Buffer): Operation {
  const value = readJson(bytes, operationName);
  if (!record(value) || !isTransition(value.state) || value.state.before === null || value.state.before === value.state.after) {
    throw new Error("操作記録の管理状態が不正です。");
  }
  if (value.kind === "commit" && isTransition(value.draft) && isVersion(value.version)) {
    return { kind: "commit", version: value.version, state: value.state, draft: value.draft };
  }
  if (value.kind === "rename" && Array.isArray(value.files) && value.files.length) {
    const seen = new Set<string>();
    const files: RenameOperation["files"][number][] = [];
    for (const file of value.files as unknown[]) {
      if (!record(file) || typeof file.path !== "string" || seen.has(file.path) ||
          !isTransition(file) || file.before === null || file.before === file.after) {
        throw new Error("操作記録の改名対象が不正です。");
      }
      const leaf = relativeSegments(file.path).at(-1)!;
      if (!leaf.endsWith(".md") || leaf === "README.md") throw new Error("操作記録の改名対象が管理対象外です。");
      seen.add(file.path);
      files.push({ path: file.path, before: file.before, after: file.after });
    }
    return { kind: "rename", state: value.state, files };
  }
  throw new Error("操作記録の種類または進行が不正です。");
}

/** 破損していない index だけを復元と版一覧に公開する。 */
export async function loadIndex(paths: SessionPaths): Promise<StoreControl["index"]> {
  await requireDirectory(paths.history);
  const bytes = await requireBytes(join(paths.history, indexName));
  return { value: readRevisionIndex(bytes), hash: sha256(bytes) };
}

/** プロジェクト ID はパスに依存せず、管理状態の更新時にも保持する。 */
export async function loadManagement(paths: SessionPaths): Promise<StoreControl["management"]> {
  await requireDirectory(paths.history);
  const bytes = await requireBytes(join(paths.history, stateName));
  return { value: readProjectState(bytes), hash: sha256(bytes) };
}

/** 管理状態だけを更新する操作と、journal に記録する内容で同じ表現を使う。 */
export function managementBytes(projectId: string, state: EditingState): Buffer {
  return jsonBytes({ projectId, state } satisfies ProjectState);
}

/** init から呼ぶ。すでにある管理データや未知の History を上書きしない。 */
export async function seedStore(paths: SessionPaths): Promise<{ projectId: string; created: boolean }> {
  await requireDirectory(paths.history);
  if ((await readdir(paths.history)).some((name) => !isSessionLock(name))) {
    const { management, index, interruptions } = await inspectStore(paths);
    if (management && index && interruptions.length === 0) return { projectId: management.value.projectId, created: false };
    throw new Error("History に既存のデータまたは中断状態があります。status で確認してください。");
  }
  const projectId = randomUUID();
  await replaceFile(paths.history, stateName, managementBytes(projectId, waitingState(null)), null);
  await replaceFile(paths.history, indexName, jsonBytes([]), null);
  return { projectId, created: true };
}

/** 書込みの前後いずれかと一致しなければ、手編集等を推測で書込み済みにしない。 */
function progress(hash: string | null, transition: Transition): "after" | "before" | "unknown" {
  return hash === transition.after ? "after" : hash === transition.before ? "before" : "unknown";
}

/** 改名の進行は、ファイルごとと仮登録を独立に調べる。 */
async function inspectRename(
  paths: SessionPaths, operation: RenameOperation, management: StoreInspection["management"],
): Promise<Interruption[]> {
  const unknown: string[] = [];
  const files: Extract<Interruption, { kind: "rename" }>["files"][number][] = [];
  for (const file of operation.files) {
    let status: typeof files[number]["status"] = "unknown";
    try {
      const actual = progress(await fileHash(await documentPath(paths.edit, file.path)), file);
      if (actual === "unknown") throw new Error("書込み前後いずれの内容にも一致しません。");
      status = actual === "after" ? "written" : "not-written";
    } catch (error) {
      unknown.push(`${file.path}: ${reason(error)}`);
    }
    files.push({ path: file.path, status });
  }
  const actual = management ? progress(management.hash, operation.state) : "unknown";
  const registration = actual === "after" ? "registered" : actual === "before" ? "not-registered" : "unknown";
  if (actual === "unknown") unknown.push("仮登録の管理状態が書込み前後いずれにも一致しません。");
  if (actual === "after" && files.some(({ status }) => status !== "written")) {
    unknown.push("仮登録済みですが、書込み済みと確認できないファイルがあります。");
  }
  const result: Interruption[] = [{ kind: "rename", files, registration }];
  if (unknown.length) result.push({ kind: "indeterminate", reason: unknown.join(" ") });
  return result;
}

/** index が公開済みを示す場合だけ、管理状態と Draft の未完了を判定する。 */
async function inspectPublication(
  paths: SessionPaths, operation: PublicationOperation, management: StoreInspection["management"],
  index: StoreInspection["index"], unpublished: ReadonlySet<string>,
): Promise<Interruption | null> {
  if (!management || !index) throw new Error("公開前後の管理状態または index を確認できません。");
  const latest = index.value.at(-1)?.version ?? null;
  const state = progress(management.hash, operation.state);
  const draft = await readDraft(paths);
  const hash = draft === null ? null : sha256(draft);
  if (latest !== operation.version) {
    if (!unpublished.has(operation.version) || state !== "before" || management.value.state.latestRevision !== latest ||
        management.value.state.editingVersion !== operation.version || hash !== operation.draft.before) {
      throw new Error(`公開前の ${operation.version} と操作記録が整合しません。`);
    }
    return null; // 保存版ディレクトリの走査で報告する。
  }
  const draftProgress = progress(hash, operation.draft);
  const previous = index.value.at(-2)?.version ?? null;
  if (state === "unknown" || draftProgress === "unknown" ||
      (state === "before" && (management.value.state.latestRevision !== previous ||
        management.value.state.editingVersion !== latest || hash !== operation.draft.before)) ||
      (state === "after" && (management.value.state.latestRevision !== latest || management.value.state.editingVersion !== null))) {
    throw new Error(`公開後の ${operation.version} の管理状態または Draft が操作記録と整合しません。`);
  }
  if (state === "after" && draftProgress === "after") return { kind: "residue", paths: [`History/${operationName}`] };
  return { kind: "post-publication", version: operation.version, statePending: state === "before", draftPending: draftProgress === "before" };
}

/** Error 以外の I/O 例外も個別の判定理由として表示する。 */
export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Edit 内の既存の整形用一時ファイルと、Draft 直下の一時ファイルも調べる。 */
async function scanTemporaries(root: string, prefix: string, recursive: boolean, residue: string[]): Promise<void> {
  if (!(await inspectPath(root))) return;
  await requireDirectory(root);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = `${prefix}/${entry.name}`;
    if (isWriteTemporary(entry.name)) residue.push(path);
    else if (recursive && entry.isDirectory()) await scanTemporaries(join(root, entry.name), path, true, residue);
  }
}

/** 状態が壊れていても、取得できた中断情報は保持する。ファイルは作成しない。 */
export async function inspectStore(paths: SessionPaths): Promise<StoreInspection> {
  const interruptions: Interruption[] = [];
  const residue: string[] = [];
  let management: StoreInspection["management"] = null;
  let index: StoreInspection["index"] = null;
  let initialized = false;
  let names: string[];
  /** 取得できなかった理由を残し、ほかの読取りは継続する。 */
  function indeterminate(error: unknown): void {
    interruptions.push({ kind: "indeterminate", reason: reason(error) });
  }
  try {
    const history = await inspectPath(paths.history);
    if (history && !history.isDirectory()) throw new Error("History は実ディレクトリではありません。");
    names = history ? (await readdir(paths.history)).sort() : [];
  } catch (error) {
    indeterminate(error);
    return { initialized, index, management, interruptions };
  }
  if (!names.length) return { initialized, index, management, interruptions };
  names = names.filter((name) => !isSessionLock(name));
  try { management = await loadManagement(paths); } catch (error) { indeterminate(error); }
  try { index = await loadIndex(paths); } catch (error) { indeterminate(error); }
  initialized = management !== null && index !== null;
  const published = new Set(index?.value.map(({ version }) => version));
  const unpublished = new Set<string>();
  for (const name of names) {
    if (name === stateName || name === indexName || name === operationName) continue;
    if (isVersion(name)) {
      try {
        if (!(await inspectPath(join(paths.history, name)))?.isDirectory()) {
          throw new Error(`版の名前を持つ実ディレクトリでない項目があります: History/${name}`);
        }
        if (index && !published.has(name)) {
          unpublished.add(name);
          interruptions.push({ kind: "unpublished-revision", version: name });
        }
      } catch (error) {
        indeterminate(error);
      }
    } else {
      residue.push(`History/${name}`);
    }
  }
  for (const version of published) {
    try { residue.push(...await inspectPublishedRevision(paths.history, version)); } catch (error) { indeterminate(error); }
  }
  let publicationRecorded = false;
  if (names.includes(operationName)) {
    try {
      const operation = readOperation(await requireBytes(join(paths.history, operationName)));
      if (operation.kind === "rename") {
        interruptions.push(...await inspectRename(paths, operation, management));
        if (management && management.value.state.editingVersion === null) throw new Error("改名の操作記録がありますが編集中ではありません。");
      } else {
        const interrupted = await inspectPublication(paths, operation, management, index, unpublished);
        if (interrupted) interruptions.push(interrupted);
        publicationRecorded = true;
      }
    } catch (error) {
      indeterminate(error);
    }
  }
  if (!publicationRecorded && index && management &&
      management.value.state.latestRevision !== (index.value.at(-1)?.version ?? null)) {
    indeterminate(new Error("履歴 index の最新公開版と管理状態が一致しません。"));
  }
  try { await scanTemporaries(paths.edit, "Edit", true, residue); } catch (error) { indeterminate(error); }
  try { await scanTemporaries(paths.draft, "Draft", false, residue); } catch (error) { indeterminate(error); }
  if (residue.length) interruptions.push({ kind: "residue", paths: residue.sort() });
  return { initialized, index, management, interruptions };
}

/** 管理状態を読取り時点から変わっていない場合にだけ置き換える。 */
export async function saveManagement(paths: SessionPaths, bytes: Buffer, expected: string, check: () => Promise<void>): Promise<void> {
  await replaceFile(paths.history, stateName, bytes, expected, check);
}

/** 読戻し済みの版を公開する唯一の書込み。 */
export async function publishIndex(
  paths: SessionPaths, index: StoreControl["index"], revision: RevisionSummary, check: () => Promise<void>,
): Promise<void> {
  await replaceFile(paths.history, indexName, jsonBytes([...index.value, revision]), index.hash, check);
}

/** 複数ファイルを更新する前に、判定に必要な情報を排他的に確定する。 */
export async function recordOperation(paths: SessionPaths, operation: Operation, check: () => Promise<void>): Promise<void> {
  await replaceFile(paths.history, operationName, jsonBytes(operation), null, check);
}

/** 全更新終了後にだけ操作記録を消す。 */
export async function finishOperation(paths: SessionPaths, check: () => Promise<void>): Promise<void> {
  await requireDirectory(paths.history);
  await check();
  await unlink(join(paths.history, operationName));
}
