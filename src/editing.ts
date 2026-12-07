import { basename, dirname, isAbsolute, resolve } from "node:path";
import { readdir } from "node:fs/promises";
import {
  buildDocumentIndex, checkDocuments, checkRenameMappings,
  type CheckDiagnostic, type CheckResult, type RenamePair,
} from "./check.js";
import { parseDocument } from "./document.js";
import { draftSummary, nextDraft } from "./draft.js";
import { generateHtml as defaultHtmlGenerator } from "./html-generation.js";
import { planRename } from "./rename-plan.js";
import { renderComparison, viewRevisions, type ComparisonSelection, type RevisionComparison } from "./revision-compare.js";
import {
  compareVersions, nextVersion, waitingState,
  type ActiveState, type Boundary, type EditingState, type RevisionSummary, type WaitingState,
} from "./revision-data.js";
import { allocateRevisionIds, readRevision, stageRevision, type RestoredRevision } from "./revision-store.js";
import {
  initializeSessionLocks, isSessionLock, SessionLockError, withSessionStatus, withSessionWriter, type SessionSyncMode,
} from "./session-lock.js";
import {
  draftName, finishOperation, inspectStore, lacksStoreMetadata, loadIndex, loadManagement, managementBytes, publishIndex, readDraft,
  reason, recordOperation, saveManagement, seedStore, sessionPaths,
  type Interruption, type SessionPaths, type StoreControl,
} from "./session-store.js";
import { decodeText, documentPath, fileHash, inspectPath, replaceFile, requireDirectory, resolveDocumentsRoot, sha256 } from "./store-files.js";
import { indexSpecs, SpecQueryError, type SpecIndex } from "./spec-content.js";
import { readQuestions, readSpec, renderQuestions, renderSpecRead, type QueryFormat, type SpecQuestion, type SpecReadResult, type SpecSelection } from "./spec-query.js";
import type { DocumentSource } from "./source.js";
import { checkWorkspaceFormat, collectDocuments, formatWorkspace, type FormatCheckResult, type FormatWriteResult } from "./workspace.js";

type EditingErrorCode =
  | "uninitialized" | "interrupted" | "not-editing" | "already-editing" | "no-revision" | "boundary-conflict"
  | "validation" | "missing-summary" | "invalid-next" | "invalid-mapping" | "revision-not-found"
  | "io" | "html-failed";

export class EditingError extends Error {
  /** 事前条件・検証・中断・I/O を区別し、文書診断は構造化したまま伝える。 */
  constructor(
    readonly code: EditingErrorCode, message: string,
    readonly details: {
      readonly diagnostics?: readonly CheckDiagnostic[];
      readonly interruptions?: readonly Interruption[];
      readonly written?: readonly string[];
    } = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "EditingError";
  }
}

export interface DocumentChanges {
  readonly added: readonly string[];
  readonly modified: readonly string[];
  readonly deleted: readonly string[];
}

export interface EditingStatus {
  /** 管理状態を確認できなかった場合は null。確定版は管理状態ではなく index を参照する。 */
  readonly state: EditingState | null;
  readonly latestRevision: string | null;
  readonly projectId: string | null;
  readonly nextVersion: string | null;
  readonly changes: DocumentChanges | null;
  readonly hasDraftSummary: boolean | null;
  /** 編集内容の読取りなど、中断に当たらない取得エラー。 */
  readonly readErrors: readonly { readonly target: "Edit" | "Draft"; readonly reason: string }[];
  readonly interruptions: readonly Interruption[];
}

export interface CommitInput {
  readonly summary?: string;
  readonly next?: string;
}

export interface SpecQueryInput extends SpecSelection {
  readonly revision: string;
  readonly format?: QueryFormat;
}

export interface RevisionViewInput extends ComparisonSelection {
  readonly from: string;
  readonly to: string;
  readonly format?: QueryFormat;
}

export type CommitResult =
  | { readonly ok: true; readonly kind: "unchanged"; readonly state: WaitingState }
  | { readonly ok: true; readonly kind: "published"; readonly revision: RevisionSummary }
  | { readonly ok: false; readonly kind: "published"; readonly revision: RevisionSummary; readonly failed: "html";
      readonly reason: string; readonly retry: "html" }
  | { readonly ok: false; readonly kind: "published"; readonly revision: RevisionSummary; readonly failed: "post-publication";
      readonly reason: string; readonly retry: "status" };

export interface HtmlGenerationInput {
  readonly documentsRoot: string;
  readonly documentRoot: string;
  readonly htmlRoot: string;
  readonly projectId: string;
  readonly revisions: readonly RevisionSummary[];
  readonly pendingRenames: readonly RenamePair[];
  readonly restoreRevision: (version: string) => Promise<RestoredRevision>;
  /** 渡された場合は出力公開の直前に呼ぶ。出力の準備前にも呼び出せ、失敗時は公開しない。 */
  readonly beforePublish?: () => Promise<void>;
}

export type HtmlGenerationResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };
/** 生成器は既存 HTML の保持と生成失敗の通知を担当し、同じ Documents の書込みや status を再入呼出ししない。 */
export type HtmlGenerator = (input: HtmlGenerationInput) => HtmlGenerationResult | Promise<HtmlGenerationResult>;

interface WriteContext extends StoreControl {
  readonly paths: SessionPaths;
  readonly base: RestoredRevision | null;
  readonly checkArrivals: () => Promise<void>;
}

/** 状態や同期領域の異常を、status で確認すべき中断として返す。 */
function interrupted(interruptions: readonly Interruption[], options?: ErrorOptions): EditingError {
  return new EditingError("interrupted", "status で中断状態を確認し、手作業で復旧してください。", { interruptions }, options);
}

/** 状態が壊れている場合は、書込みを試みる前に停止する。 */
function requireHealthy(interruptions: readonly Interruption[]): void {
  if (interruptions.length) throw interrupted(interruptions);
}

/** 版管理データがまだないときに、暗黙の初期化は行わない。 */
function uninitialized(): EditingError {
  return new EditingError("uninitialized", "Documents が未初期化です。init を実行してください。");
}

/** 読取りで必要なファイルだけを後続処理に委ねつつ、未初期化と破損を区別する。 */
async function requireStore(paths: SessionPaths): Promise<void> {
  if (!(await inspectPath(paths.history))) throw uninitialized();
  await requireDirectory(paths.history);
  if (!(await readdir(paths.history)).some((name) => !isSessionLock(name))) throw uninitialized();
}

/** 編集の成立条件を先に確認し、扱う状態を絞り込む。 */
function requireEditing(state: EditingState): ActiveState {
  if (state.editingVersion === null) throw new EditingError("not-editing", "編集中ではありません。");
  return state;
}

/** CLI・MCPが形式の既定値を決め、ライブラリでは省略時に構造化データを返す。 */
function queryFormat(format: QueryFormat | undefined): QueryFormat {
  if (format === undefined) return "json";
  if (format !== "json" && format !== "md") throw new SpecQueryError("format", "json または md を指定してください。");
  return format;
}

/** 同じ履歴indexを使い、未公開版の指定は引数名付きで報告する。 */
async function queryIndex(
  paths: SessionPaths, revisions: readonly RevisionSummary[], version: string, argument: "revision" | "from" | "to",
): Promise<SpecIndex> {
  if (typeof version !== "string" || !version) throw new SpecQueryError(argument, "版番号を指定してください。");
  if (!revisions.some((revision) => revision.version === version)) throw new SpecQueryError(argument, "指定した版は公開されていません。");
  return indexSpecs(await restore(paths, revisions, version));
}

/** 公開済みの版だけを選び、読み出し時に直前の版も特定する。 */
async function restore(paths: SessionPaths, revisions: readonly RevisionSummary[], version: string): Promise<RestoredRevision> {
  const index = revisions.findIndex((revision) => revision.version === version);
  if (index < 0) throw new EditingError("revision-not-found", `公開済みの版ではありません: ${version}`);
  return readRevision(paths.history, revisions[index], revisions[index - 1]?.version);
}

/** 初回の作業ツリーは、直前の保存版に記録されたファイルがない状態と比較する。 */
function documentChanges(current: readonly DocumentSource[], previous: readonly DocumentSource[]): DocumentChanges {
  const before = new Map(previous.map(({ path, text }) => [path, text]));
  const after = new Set(current.map(({ path }) => path));
  return {
    added: current.filter(({ path }) => !before.has(path)).map(({ path }) => path).sort(),
    modified: current.filter(({ path, text }) => before.has(path) && before.get(path) !== text).map(({ path }) => path).sort(),
    deleted: previous.filter(({ path }) => !after.has(path)).map(({ path }) => path).sort(),
  };
}

/** 呼出元の入力を待機中に差し替えられないようコピーし、型外の値も拒否する。 */
function copyMappings(changes: readonly RenamePair[]): RenamePair[] {
  if (!Array.isArray(changes) || !changes.length) throw new EditingError("invalid-mapping", "改名対応を 1 組以上指定してください。");
  return Array.from(changes, (pair, index) => {
    if (typeof pair?.oldId !== "string" || typeof pair?.newId !== "string") {
      throw new EditingError("invalid-mapping", `改名対応の ${index + 1} 組目には旧ID・新IDの文字列が必要です。`);
    }
    return { oldId: pair.oldId, newId: pair.newId };
  });
}

/** 実行中の書込みを待ってから、操作側の中断確認と更新を一続きで行う。 */
async function withWriter<T>(paths: SessionPaths, run: (check: () => Promise<void>) => Promise<T>,
  notification?: "file" | "shared-lock", mode?: SessionSyncMode,
  afterCompletionFailure?: (result: T, error: EditingError) => T): Promise<T> {
  let completed: { result: T } | undefined;
  try {
    return await withSessionWriter(paths.history, async (check) => {
      const result = await run(check);
      completed = { result };
      return result;
    }, notification, mode);
  } catch (error) {
    const failure = error instanceof EditingError ? error : error instanceof SessionLockError
      ? interrupted([{ kind: "indeterminate", reason: error.message }], { cause: error })
      : new EditingError("io", `${reason(error)} 書込みに失敗しました。status で状態を確認してください。`, {}, { cause: error });
    // 終了時の再検査や通知削除は、それまでの公開や部分成功を取り消さない。
    if (completed && afterCompletionFailure) return afterCompletionFailure(completed.result, failure);
    throw failure;
  }
}

/** 部分成功の理由欄でも、終了時に判明した同期領域の診断を失わない。 */
function completionFailureReason(error: EditingError, previous?: string): string {
  const current = error.cause instanceof SessionLockError ? error.cause.message : error.message;
  return previous && previous !== current ? `${previous}（終了時: ${current}）` : current;
}

/** パス解決済みの Documents で、init が History を用意した後にだけ呼ぶ。 */
export async function initializeRevisionStore(documentsRoot: string): Promise<{ projectId: string; created: boolean }> {
  const paths = sessionPaths(await resolveDocumentsRoot(documentsRoot));
  await requireDirectory(paths.history);
  if (!(await readdir(paths.history)).some((name) => !isSessionLock(name))) {
    await initializeSessionLocks(paths.history);
  }
  return withWriter(paths, () => seedStore(paths));
}

/** 解決済みの Documents を操作する。HTML 生成器は必要に応じて呼出元から差し替えられる。 */
export class EditingSession {
  constructor(readonly documentsRoot: string, private readonly generateHtml: HtmlGenerator = defaultHtmlGenerator,
    private readonly syncMode: SessionSyncMode = "require-existing") {}

  /** 対象の Documents を操作開始時に確認する。パス探索は行わない。 */
  private async paths(): Promise<SessionPaths> {
    if (isAbsolute(this.documentsRoot) && !(await inspectPath(resolve(this.documentsRoot)))) throw uninitialized();
    return sessionPaths(await resolveDocumentsRoot(this.documentsRoot));
  }

  /** 毎回ディスクから中断状態を再判定し、検査済みの最新公開版だけを書込み側へ渡す。 */
  private async mutate<T>(run: (context: WriteContext) => Promise<T>, notification?: "file" | "shared-lock",
    afterCompletionFailure?: (result: T, error: EditingError) => T): Promise<T> {
    const paths = await this.paths();
    if (!(await inspectPath(paths.history))?.isDirectory()) {
      requireHealthy((await inspectStore(paths)).interruptions);
      throw uninitialized();
    }
    const names = await readdir(paths.history);
    if (!names.length) throw uninitialized();
    if (lacksStoreMetadata(names)) requireHealthy((await inspectStore(paths)).interruptions);
    return withWriter(paths, async (checkArrivals) => {
      const { interruptions, index, management } = await inspectStore(paths);
      requireHealthy(interruptions);
      if (!index || !management) throw uninitialized();
      const latest = index.value.at(-1);
      let base: RestoredRevision | null = null;
      if (latest) {
        try {
          base = await restore(paths, index.value, latest.version);
        } catch (error) {
          requireHealthy([{ kind: "indeterminate", reason: reason(error) }]);
        }
      }
      await checkArrivals();
      return run({ paths, index, management, base, checkArrivals });
    }, notification, this.syncMode, afterCompletionFailure);
  }

  /** 同じ Documents の書込み待ちがなくなってから、途中ではない状態を返す。 */
  async status(): Promise<EditingStatus> {
    const paths = await this.paths();
    const history = await inspectPath(paths.history);
    if (!history?.isDirectory()) return this.readStatus(paths);
    const names = await readdir(paths.history);
    if (!names.length) throw uninitialized();
    try {
      return await withSessionStatus(paths.history, () => this.readStatus(paths), this.syncMode);
    } catch (error) {
      if (!(error instanceof SessionLockError)) throw error;
      if (lacksStoreMetadata(names)) {
        const status = await this.readStatus(paths);
        return { ...status, interruptions: [...status.interruptions, { kind: "indeterminate", reason: error.message }] };
      }
      return {
        state: null, latestRevision: null, projectId: null, nextVersion: null, changes: null, hasDraftSummary: null,
        readErrors: [], interruptions: [{ kind: "indeterminate", reason: error.message }],
      };
    }
  }

  /** 状態・差分・Draft を読む。判定できない値は null とし、その理由を返す。 */
  private async readStatus(paths: SessionPaths): Promise<EditingStatus> {
    const inspected = await inspectStore(paths);
    if (!inspected.initialized && !inspected.interruptions.length) throw uninitialized();
    const interruptions = [...inspected.interruptions];
    const readErrors: EditingStatus["readErrors"][number][] = [];
    const state = inspected.management?.value.state ?? null;
    const latestRevision = inspected.index?.value.at(-1)?.version ?? null;
    let changes: DocumentChanges | null = null;
    let hasDraftSummary: boolean | null = null;
    if (inspected.index) {
      let base: RestoredRevision | null = null;
      let baselineKnown = false;
      try {
        base = latestRevision === null ? null : await restore(paths, inspected.index.value, latestRevision);
        baselineKnown = true;
      } catch (error) {
        interruptions.push({ kind: "indeterminate", reason: reason(error) });
      }
      if (baselineKnown) {
        try {
          changes = documentChanges(await collectDocuments(paths.edit), base?.documents ?? []);
        } catch (error) {
          readErrors.push({ target: "Edit", reason: reason(error) });
        }
      }
    }
    try {
      const bytes = await readDraft(paths);
      hasDraftSummary = bytes !== null && draftSummary(decodeText(bytes)) !== null;
    } catch (error) {
      readErrors.push({ target: "Draft", reason: reason(error) });
    }
    return {
      state, latestRevision, projectId: inspected.management?.value.projectId ?? null,
      nextVersion: state && state.editingVersion === null ? nextVersion(state.latestRevision, state.nextBoundary) : null,
      changes, hasDraftSummary, readErrors, interruptions,
    };
  }

  /** 初期化済みのプロジェクトの、移動や保存をまたいで変わらない ID を返す。 */
  async getProjectId(): Promise<string> {
    const paths = await this.paths();
    await requireStore(paths);
    return (await loadManagement(paths)).value.projectId;
  }

  /** 中断状態でも、読める index の公開済み版を公開順で返す。 */
  async listRevisions(): Promise<readonly RevisionSummary[]> {
    const paths = await this.paths();
    await requireStore(paths);
    return (await loadIndex(paths)).value;
  }

  /** 公開版を検証して復元する。Edit へは書き戻さない。 */
  async restoreRevision(version: string): Promise<RestoredRevision> {
    const paths = await this.paths();
    await requireStore(paths);
    return restore(paths, (await loadIndex(paths)).value, version);
  }

  /** 公開済みの版に限り、指定した仕様を下位項目まで取得する。 */
  async read(input: SpecQueryInput & { readonly format: "md" }): Promise<string>;
  async read(input: SpecQueryInput & { readonly format?: "json" }): Promise<SpecReadResult>;
  async read(input: SpecQueryInput): Promise<SpecReadResult | string>;
  async read({ revision, format, ...selection }: SpecQueryInput): Promise<SpecReadResult | string> {
    const output = queryFormat(format);
    const paths = await this.paths();
    await requireStore(paths);
    const index = await queryIndex(paths, (await loadIndex(paths)).value, revision, "revision");
    const result = readSpec(index, selection);
    return output === "md" ? renderSpecRead(result) : result;
  }

  /** 公開済みの版・指定範囲の未決定事項を取得する。 */
  async questions(input: SpecQueryInput & { readonly format: "md" }): Promise<string>;
  async questions(input: SpecQueryInput & { readonly format?: "json" }): Promise<readonly SpecQuestion[]>;
  async questions(input: SpecQueryInput): Promise<readonly SpecQuestion[] | string>;
  async questions({ revision, format, ...selection }: SpecQueryInput): Promise<readonly SpecQuestion[] | string> {
    const output = queryFormat(format);
    const paths = await this.paths();
    await requireStore(paths);
    const index = await queryIndex(paths, (await loadIndex(paths)).value, revision, "revision");
    const result = readQuestions(index, selection);
    return output === "md" ? renderQuestions(result) : result;
  }

  /** 公開済みの2版を比較し、下位の変更とレビュー候補を区別して返す。 */
  async view(input: RevisionViewInput & { readonly format: "md" }): Promise<string>;
  async view(input: RevisionViewInput & { readonly format?: "json" }): Promise<RevisionComparison>;
  async view(input: RevisionViewInput): Promise<RevisionComparison | string>;
  async view({ from, to, format, ...selection }: RevisionViewInput): Promise<RevisionComparison | string> {
    const output = queryFormat(format);
    const paths = await this.paths();
    await requireStore(paths);
    const revisions = (await loadIndex(paths)).value;
    const [before, after] = await Promise.all([
      queryIndex(paths, revisions, from, "from"), queryIndex(paths, revisions, to, "to"),
    ]);
    const result = viewRevisions(before, after, selection);
    return output === "md" ? renderComparison(result) : result;
  }

  /** 待機状態から開始し、開始済みなら保存済みの編集中状態を返す。 */
  async start(): Promise<ActiveState> {
    return this.mutate(async ({ paths, management, checkArrivals }) => {
      const { state, projectId } = management.value;
      if (state.editingVersion !== null) return state;
      const started: ActiveState = {
        latestRevision: state.latestRevision, editingVersion: nextVersion(state.latestRevision, state.nextBoundary),
        nextBoundary: null, pendingRenames: [], beforeStart: state,
      };
      await saveManagement(paths, managementBytes(projectId, started), management.hash, checkArrivals);
      return started;
    });
  }

  /** 待機中の区切りだけを変更する。A は B に置き換えられない。 */
  async advance(boundary: Exclude<Boundary, null>): Promise<{ state: WaitingState; nextVersion: string }> {
    if (boundary !== "A" && boundary !== "B") throw new EditingError("boundary-conflict", "区切りは A または B を指定してください。");
    return this.mutate(async ({ paths, management, checkArrivals }) => {
      const { state, projectId } = management.value;
      if (state.latestRevision === null) throw new EditingError("no-revision", "最初の確定前に区切りを設定できません。");
      if (state.editingVersion !== null) throw new EditingError("already-editing", "編集中に区切りを設定できません。");
      if (state.nextBoundary === "A" && boundary === "B") throw new EditingError("boundary-conflict", "設定済みの区切り A を B に変更できません。");
      const advanced = state.nextBoundary === boundary ? state : waitingState(state.latestRevision, boundary);
      if (advanced !== state) await saveManagement(paths, managementBytes(projectId, advanced), management.hash, checkArrivals);
      return { state: advanced, nextVersion: nextVersion(state.latestRevision, boundary) };
    });
  }

  /** 文書・仮登録を検証し、変更ありのときだけ保存版を公開して後処理に進む。 */
  async commit(input: CommitInput = {}): Promise<CommitResult> {
    const { summary, next } = input;
    return this.mutate<CommitResult>(async ({ paths, management, index, base, checkArrivals }) => {
      const { projectId } = management.value;
      const state = requireEditing(management.value.state);
      const documents = await collectDocuments(paths.edit);
      const baseIds = new Set(base?.ids.map(({ id }) => id));
      const check = checkDocuments(documents, { baseIds, pairs: state.pendingRenames });
      if (!check.ok) throw new EditingError("validation", "文書の検証に失敗しました。", { diagnostics: check.diagnostics });
      const changes = documentChanges(documents, base?.documents ?? []);
      if (!changes.added.length && !changes.modified.length && !changes.deleted.length && !state.pendingRenames.length) {
        await saveManagement(paths, managementBytes(projectId, state.beforeStart), management.hash, checkArrivals);
        return { ok: true, kind: "unchanged", state: state.beforeStart };
      }
      const draftBefore = await readDraft(paths);
      const description = summary === undefined ? (draftBefore === null ? null : draftSummary(decodeText(draftBefore))) : summary.trim();
      if (!description) throw new EditingError("missing-summary", "変更概要を指定するか、Draft に入力してください。");
      let draftAfter: Buffer;
      try {
        draftAfter = nextDraft(next);
      } catch (error) {
        throw new EditingError("invalid-next", reason(error), {}, { cause: error });
      }
      if (base && compareVersions(base.version, state.editingVersion) >= 0) {
        throw new EditingError("interrupted", "編集中の版が公開済みの版より新しくありません。status で状態を確認してください。");
      }
      const version = state.editingVersion;
      const ids = await allocateRevisionIds(paths.history, index.value, check.index, base, state.pendingRenames);
      const managementAfter = managementBytes(projectId, waitingState(version));
      const draftHash = draftBefore === null ? null : sha256(draftBefore);
      await stageRevision(paths.history, version, documents, ids, state.pendingRenames, base?.version, checkArrivals);
      await recordOperation(paths, {
        kind: "commit", version, state: { before: management.hash, after: sha256(managementAfter) },
        draft: { before: draftHash, after: sha256(draftAfter) },
      }, checkArrivals);
      const revision = { version, createdAt: new Date().toISOString(), summary: description };
      await publishIndex(paths, index, revision, checkArrivals);
      try {
        await saveManagement(paths, managementAfter, management.hash, checkArrivals);
        await replaceFile(paths.draft, draftName, draftAfter, draftHash, checkArrivals);
        await finishOperation(paths, checkArrivals);
      } catch (error) {
        return { ok: false, kind: "published", revision, failed: "post-publication", reason: reason(error), retry: "status" };
      }
      try {
        await this.generate(paths, projectId, [...index.value, revision], [], checkArrivals);
      } catch (error) {
        return { ok: false, kind: "published", revision, failed: "html", reason: reason(error), retry: "html" };
      }
      return { ok: true, kind: "published", revision };
    }, undefined, (result, error) => {
      if (result.kind !== "published") throw error;
      if (!result.ok) return { ...result, reason: completionFailureReason(error, result.reason) };
      return { ok: false, kind: "published", revision: result.revision, failed: "post-publication",
        reason: `HTML は公開済みです。${completionFailureReason(error)}`, retry: "status" };
    });
  }

  /** 手編集済みの対応だけを検証して登録する。文書や Draft は変更しない。 */
  async idMap(change: RenamePair): Promise<{ registered: RenamePair }> {
    const [pair] = copyMappings([change]);
    return this.mutate(async ({ paths, management, base, checkArrivals }) => {
      const state = requireEditing(management.value.state);
      const documents = (await collectDocuments(paths.edit)).map(parseDocument);
      const pendingRenames = [...state.pendingRenames, pair];
      const diagnostics = checkRenameMappings(buildDocumentIndex(documents), {
        baseIds: new Set(base?.ids.map(({ id }) => id)), pairs: pendingRenames,
      });
      if (diagnostics.length) throw new EditingError("validation", "改名対応を登録できません。", { diagnostics });
      await saveManagement(paths, managementBytes(management.value.projectId, { ...state, pendingRenames }), management.hash, checkArrivals);
      return { registered: pair };
    });
  }

  /** 一括適用結果を検証してから、操作記録・ファイル・仮登録の順で書く。 */
  async idRename(changes: readonly RenamePair[]): Promise<{ written: readonly string[]; registered: readonly RenamePair[] }> {
    const pairs = copyMappings(changes);
    return this.mutate(async ({ paths, management, base, checkArrivals }) => {
      const state = requireEditing(management.value.state);
      const baseIds = new Set(base?.ids.map(({ id }) => id));
      const plan = planRename(await collectDocuments(paths.edit), baseIds, state.pendingRenames, pairs);
      if (!plan.ok) throw new EditingError("validation", "一括改名を適用できません。", { diagnostics: plan.diagnostics });
      const updated = managementBytes(management.value.projectId, { ...state, pendingRenames: [...state.pendingRenames, ...pairs] });
      const files = plan.files.map(({ path, before, after }) => ({ path, before: sha256(before), after: sha256(after) }));
      // 書込み先と事前像を操作記録の作成前にも確認する。
      for (const file of files) {
        if (await fileHash(await documentPath(paths.edit, file.path)) !== file.before) throw new Error(`文書が変更されました: ${file.path}`);
      }
      await recordOperation(paths, { kind: "rename", files, state: { before: management.hash, after: sha256(updated) } }, checkArrivals);
      for (const [index, file] of files.entries()) {
        const filename = await documentPath(paths.edit, file.path);
        await replaceFile(dirname(filename), basename(filename), Buffer.from(plan.files[index].after), file.before, checkArrivals);
      }
      await saveManagement(paths, updated, management.hash, checkArrivals);
      await finishOperation(paths, checkArrivals);
      return { written: files.map(({ path }) => path), registered: pairs };
    });
  }

  /** 現在の文書を、読める管理状態にある仮登録も含めて検証する。書込みは行わない。 */
  async check(): Promise<CheckResult> {
    const paths = await this.paths();
    await requireStore(paths);
    const { value: { state } } = await loadManagement(paths);
    const documents = await collectDocuments(paths.edit);
    if (!state.pendingRenames.length) return checkDocuments(documents);
    const base = await restore(paths, (await loadIndex(paths)).value, state.latestRevision!);
    return checkDocuments(documents, { baseIds: new Set(base.ids.map(({ id }) => id)), pairs: state.pendingRenames });
  }

  /** 書式の読取り専用検査は、編集中・中断中に依存しない。 */
  async checkFormat(): Promise<FormatCheckResult> {
    const paths = await this.paths();
    await requireStore(paths);
    await loadManagement(paths);
    return checkWorkspaceFormat({ documentRoot: paths.edit, initialized: true, editing: false, interruption: null });
  }

  /** 既存の整形処理へ、ディスクで確かめた管理状態を渡す。 */
  async format(): Promise<FormatWriteResult> {
    return this.mutate(({ paths, management, checkArrivals }) => {
      requireEditing(management.value.state);
      return formatWorkspace({ documentRoot: paths.edit, initialized: true, editing: true, interruption: null }, checkArrivals);
    }, undefined, (result, error) => {
      if (!result.ok) {
        return { ...result, failed: { ...result.failed,
          cause: new Error(completionFailureReason(error, reason(result.failed.cause)), { cause: result.failed.cause }) } };
      }
      throw new EditingError(error.code, error.message, { ...error.details, written: result.written }, { cause: error });
    });
  }

  /** HTML 生成の再実行用。版管理・Draft は更新せず、書込み禁止中は生成器を呼ばない。 */
  async html(): Promise<void> {
    return this.mutate(({ paths, management, index, checkArrivals }) =>
      this.generate(paths, management.value.projectId, index.value, management.value.state.pendingRenames, checkArrivals),
      "shared-lock", (_result, error) => {
        throw new EditingError(error.code, `HTML は公開済みです。${error.message}`, error.details, { cause: error });
      });
  }

  /** 成功を明示した生成器だけを成功として扱う。 */
  private async generate(
    paths: SessionPaths, projectId: string, revisions: readonly RevisionSummary[], pendingRenames: readonly RenamePair[],
    checkArrivals: () => Promise<void>,
  ): Promise<void> {
    try {
      if (await inspectPath(paths.html)) await requireDirectory(paths.html);
      await checkArrivals();
      const result = await this.generateHtml({
        documentsRoot: paths.root, documentRoot: paths.edit, htmlRoot: paths.html, projectId,
        revisions: revisions.map((revision) => ({ ...revision })), pendingRenames: pendingRenames.map((pair) => ({ ...pair })),
        restoreRevision: (version) => restore(paths, revisions, version),
        beforePublish: checkArrivals,
      });
      if (result?.ok !== true) throw new Error(result?.reason ?? "HTML 生成器が成功を返しませんでした。");
    } catch (error) {
      if (error instanceof SessionLockError) throw error;
      await checkArrivals();
      throw new EditingError("html-failed", reason(error), {}, { cause: error });
    }
  }
}
