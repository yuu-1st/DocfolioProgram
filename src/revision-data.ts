import { isFormalId } from "./document.js";
import type { RenamePair } from "./check.js";
import { decodeText } from "./store-files.js";

export type Boundary = "A" | "B" | null;

export interface RevisionSummary {
  readonly version: string;
  readonly createdAt: string;
  readonly summary: string;
}

export interface WaitingState {
  readonly latestRevision: string | null;
  readonly editingVersion: null;
  readonly nextBoundary: Boundary;
  readonly pendingRenames: readonly [];
}

export interface ActiveState {
  readonly latestRevision: string | null;
  readonly editingVersion: string;
  readonly nextBoundary: null;
  readonly pendingRenames: readonly RenamePair[];
  readonly beforeStart: WaitingState;
}

export type EditingState = WaitingState | ActiveState;

export interface ProjectState {
  readonly projectId: string;
  readonly state: EditingState;
}

export interface RevisionId {
  readonly id: string;
  readonly shortId: string;
  readonly type: "main" | "item";
  readonly path: string;
  readonly line: number;
}

const versionPattern = /^v([1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** 3 成分の正規形だけを版番号として使う。 */
export function isVersion(value: unknown): value is string {
  return typeof value === "string" && versionPattern.test(value);
}

/** 桁数を丸めず、版番号の各成分を比較する。 */
export function compareVersions(a: string, b: string): number {
  const left = versionPattern.exec(a)!.slice(1).map(BigInt);
  const right = versionPattern.exec(b)!.slice(1).map(BigInt);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/** 次の start で使う版番号を返す。 */
export function nextVersion(latest: string | null, boundary: Boundary): string {
  if (latest === null) return "v1.0.0";
  const [a, b, c] = versionPattern.exec(latest)!.slice(1).map(BigInt);
  if (boundary === "A") return `v${a + 1n}.0.0`;
  if (boundary === "B") return `v${a}.${b + 1n}.0`;
  return `v${a}.${b}.${c + 1n}`;
}

/** 版を保持し、編集中の情報を持たない待機状態を作る。 */
export function waitingState(latestRevision: string | null, nextBoundary: Boundary = null): WaitingState {
  return { latestRevision, editingVersion: null, nextBoundary, pendingRenames: [] };
}

/** 永続データをオブジェクトとして検証する。 */
export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 異常終了の識別にも使う正規形の SHA-256。 */
export function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** 破損した JSON と意味上の不整合を区別できるよう、ファイル名を付ける。 */
export function readJson(bytes: Buffer, name: string): unknown {
  try {
    return JSON.parse(decodeText(bytes));
  } catch (cause) {
    throw new Error(`${name} を JSON として読めません。`, { cause });
  }
}

/** 旧・新の集合はそれぞれ一意で互いに交わらない。 */
export function isRenamePairs(value: unknown): value is RenamePair[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const pair of value) {
    if (!record(pair) || typeof pair.oldId !== "string" || !isFormalId(pair.oldId) ||
        typeof pair.newId !== "string" || !isFormalId(pair.newId) ||
        pair.oldId === pair.newId || ids.has(pair.oldId) || ids.has(pair.newId)) return false;
    ids.add(pair.oldId);
    ids.add(pair.newId);
  }
  return true;
}

/** 版のない状態で区切りが設定されている等の不整合も拒否する。 */
function isWaitingState(value: unknown): value is WaitingState {
  return record(value) && (value.latestRevision === null || isVersion(value.latestRevision)) &&
    value.editingVersion === null && Array.isArray(value.pendingRenames) && value.pendingRenames.length === 0 &&
    (value.nextBoundary === null || (value.latestRevision !== null &&
      (value.nextBoundary === "A" || value.nextBoundary === "B"))) && !("beforeStart" in value);
}

/** 管理状態を中途半端な編集中状態として受け入れない。 */
export function readProjectState(bytes: Buffer): ProjectState {
  const value = readJson(bytes, "state.json");
  if (!record(value) || typeof value.projectId !== "string" || !value.projectId.trim() || !record(value.state)) {
    throw new Error("state.json のプロジェクト情報が不正です。");
  }
  const state = value.state;
  if (isWaitingState(state)) return { projectId: value.projectId, state };
  if (!isWaitingState(state.beforeStart) || state.latestRevision !== state.beforeStart.latestRevision ||
      state.nextBoundary !== null || state.editingVersion !== nextVersion(state.beforeStart.latestRevision, state.beforeStart.nextBoundary) ||
      !isRenamePairs(state.pendingRenames) || (state.latestRevision === null && state.pendingRenames.length !== 0)) {
    throw new Error("state.json の編集状態が不正です。");
  }
  return { projectId: value.projectId, state: state as unknown as ActiveState };
}

/** 公開順を唯一の版一覧として使い、壊れた index は推測で補わない。 */
export function readRevisionIndex(bytes: Buffer): RevisionSummary[] {
  const value = readJson(bytes, "index.json");
  if (!Array.isArray(value)) throw new Error("index.json の版一覧が不正です。");
  const revisions: RevisionSummary[] = [];
  for (const entry of value) {
    const previous = revisions.at(-1);
    if (!record(entry) || !isVersion(entry.version) ||
        typeof entry.createdAt !== "string" || !Number.isFinite(Date.parse(entry.createdAt)) ||
        typeof entry.summary !== "string" || !entry.summary.trim() ||
        (previous && compareVersions(previous.version, entry.version) >= 0)) {
      throw new Error("index.json の版情報が不正、または公開順が昇順ではありません。");
    }
    revisions.push({ version: entry.version, createdAt: entry.createdAt, summary: entry.summary });
  }
  return revisions;
}
