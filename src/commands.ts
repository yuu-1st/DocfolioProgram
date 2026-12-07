import { z } from "zod/v4";
import { buildDocumentIndex, checkRenameMappings } from "./check.js";
import { commandCatalog, type CommandName } from "./command-catalog.js";
import { parseDocument } from "./document.js";
import { EditingError, EditingSession } from "./editing.js";
import { initializeProject, InitWriteError } from "./init.js";
import { readRevision, type RestoredRevision } from "./revision-store.js";
import { repairSessionSync } from "./session-lock.js";
import { hasStoreEvidence, inspectStore, reason, sessionPaths } from "./session-store.js";
import { exportSkill } from "./skill-export.js";
import { SpecQueryError } from "./spec-content.js";
import { inspectPath, resolveDocumentsRoot } from "./store-files.js";
import { collectDocuments, WorkspaceError } from "./workspace.js";

type OutputFormat = "text" | "json" | "md";

export interface CommandContext {
  readonly projectRoot: string;
  readonly documentsRoot: () => Promise<string>;
  readonly ask?: (prompt: string) => Promise<string>;
}

interface CommandResult {
  readonly ok: boolean;
  readonly value: unknown;
}

/** CLI と MCP の双方で同じ成功・失敗のデータを使う。 */
function success(value: unknown): CommandResult {
  return { ok: true, value };
}

/** 失敗理由を診断や部分成功の情報と一緒に返す。 */
function failure(reason: string, details: object = {}): CommandResult {
  return { ok: false, value: { ok: false, reason, ...details } };
}

/** 例外に付随する公開向けの診断を、文字列化する前に保持する。 */
export function commandFailure(error: unknown, input?: unknown): CommandResult {
  if (error instanceof InitWriteError) {
    return failure(error.message, { created: error.created, failed: { path: error.failed }, retry: error.retry });
  }
  if (error instanceof EditingError) return failure(error.message, { code: error.code, ...error.details });
  if (error instanceof WorkspaceError) return failure(error.message, { code: error.code, path: error.path });
  if (error instanceof SpecQueryError) {
    const args = input as Record<string, unknown> | undefined;
    return failure(error.message, { argument: error.argument,
      revision: args?.revision ?? (/^(from|to)$/.test(error.argument) ? args?.[error.argument] : undefined),
      from: args?.from, to: args?.to });
  }
  if (error instanceof z.ZodError) {
    return failure("引数が不正です。", { issues: error.issues.map(({ path, message }) => ({ path, message })) });
  }
  return failure(reason(error));
}

/** 未初期化の旧 History を既存の編集セッションに渡さない。 */
async function openSession(context: CommandContext): Promise<EditingSession> {
  const root = await context.documentsRoot();
  if (!(await inspectPath(root))?.isDirectory() || !(await hasStoreEvidence(sessionPaths(root)))) {
    throw new EditingError("uninitialized", "Documents が未初期化です。init を実行してください。");
  }
  return new EditingSession(root, undefined, "create-if-missing");
}

/** 引数をすべて検査してから、操作に必要な入出力だけを開始する。 */
function define<S extends z.ZodType>(
  input: S, run: (args: z.output<S>, context: CommandContext) => Promise<CommandResult>,
) {
  return (raw: unknown, context: CommandContext) => run(input.parse(raw), context);
}

/** CLI 専用の対話は初期化の前後にだけ行い、Skill の失敗で初期化をやり直さない。 */
async function runInit({ documentsPath }: { documentsPath?: string }, { projectRoot, ask }: CommandContext) {
  const initialized = await initializeProject(projectRoot, documentsPath,
    ask && (() => ask("Documents のパス [notes/Documents/]: ")));
  if (!ask) return success(initialized);
  try {
    for (;;) {
      const answer = (await ask("Skillを作成しますか？ [yes/no]: ")).trim().toLowerCase();
      if (answer === "no") return success(initialized);
      if (answer === "yes") break;
    }
    const skill = await exportSkill(projectRoot, await ask("Skill の出力先ディレクトリ: "));
    return success({ ...initialized, skill, created: [...initialized.created, skill.path] });
  } catch (error) {
    return failure(reason(error), { completed: "init", initialization: initialized, failed: "export-skill", retry: "export-skill" });
  }
}

/** 通常の書込みロックを取らずに History を検査し、同期ディレクトリの修復だけを許可する。 */
async function runRepairSync(_: unknown, context: CommandContext): Promise<CommandResult> {
  const root = await context.documentsRoot();
  if (!(await inspectPath(root))) throw new EditingError("uninitialized", "Documents が未初期化です。");
  const paths = sessionPaths(await resolveDocumentsRoot(root));
  const { initialized, index, management, interruptions } = await inspectStore(paths);
  if (interruptions.length) {
    throw new EditingError("interrupted", "管理データに異常または中断状態があるため、同期領域を修復できません。", { interruptions });
  }
  if (!initialized || !index || !management) throw new EditingError("uninitialized", "Documents の History が未初期化です。");

  // 配置だけでなく、公開された保存版の内容も既存の読取り検証で確認する。
  let latest: RestoredRevision | undefined;
  const usedShortIds = new Set<string>();
  for (const revision of index.value) {
    try {
      const restored = await readRevision(paths.history, revision, latest?.version);
      checkRepairShortIds(restored, latest, usedShortIds);
      for (const { shortId } of restored.ids) usedShortIds.add(shortId);
      latest = restored;
    } catch (error) {
      throw new EditingError("interrupted", `公開済みの ${revision.version} を確認できません: ${reason(error)}`, {}, { cause: error });
    }
  }

  // inspectStore が管理状態と最新公開版の一致を確認済み。本文全体の検証は公開時に行う。
  const { pendingRenames } = management.value.state;
  if (pendingRenames.length) {
    const documents = (await collectDocuments(paths.edit)).map(parseDocument);
    const diagnostics = checkRenameMappings(buildDocumentIndex(documents), {
      baseIds: new Set(latest?.ids.map(({ id }) => id)), pairs: pendingRenames,
    });
    if (diagnostics.length) {
      throw new EditingError("interrupted", "改名の仮登録が基準版または編集中のIDと整合しません。", { diagnostics });
    }
  }
  return success(await repairSessionSync(paths.history));
}

/** 修復時だけ、直前版からの短縮 ID の継承と過去番号の再利用禁止を検証する。 */
function checkRepairShortIds(
  revision: RestoredRevision, previous: RestoredRevision | undefined, usedShortIds: ReadonlySet<string>,
): void {
  const previousIds = new Map(previous?.ids.map(({ id, shortId }) => [id, shortId]));
  const oldNames = new Map(revision.renames.map(({ oldId, newId }) => [newId, oldId]));
  for (const { id, shortId } of revision.ids) {
    const inherited = previousIds.get(oldNames.get(id) ?? id);
    if (inherited !== undefined && shortId !== inherited) {
      throw new Error(`継続するIDの短縮IDが変わっています: ${id} (${inherited} → ${shortId})`);
    }
    if (inherited === undefined && usedShortIds.has(shortId)) {
      throw new Error(`継承できない短縮IDが再利用されています: ${id} (${shortId})`);
    }
  }
}

const execute = {
  init: define(commandCatalog.init.input, runInit),
  status: define(commandCatalog.status.input, async (_, context) => success(await (await openSession(context)).status())),
  "repair-sync": define(commandCatalog["repair-sync"].input, runRepairSync),
  "advance-a": define(commandCatalog["advance-a"].input, async (_, context) => success(await (await openSession(context)).advance("A"))),
  "advance-b": define(commandCatalog["advance-b"].input, async (_, context) => success(await (await openSession(context)).advance("B"))),
  start: define(commandCatalog.start.input, async (_, context) => success(await (await openSession(context)).start())),
  commit: define(commandCatalog.commit.input, async (input, context) => {
    const result = await (await openSession(context)).commit(input);
    return result.ok ? success(result) : { ok: false, value: { ...result, completed: "publication" } };
  }),
  check: define(commandCatalog.check.input, async (_, context) => {
    const { ok, diagnostics } = await (await openSession(context)).check();
    return ok ? success({ ok, diagnostics }) : failure("文書の検証に失敗しました。", { diagnostics });
  }),
  format: define(commandCatalog.format.input, async ({ check }, context) => {
    const session = await openSession(context);
    if (check) {
      const result = await session.checkFormat();
      return result.ok ? success(result) : failure("書式に適合しないファイルがあります。", { files: result.files });
    }
    const result = await session.format();
    return result.ok ? success(result) : failure(reason(result.failed.cause),
      { written: result.written, failed: { path: result.failed.path }, retry: "format" });
  }),
  "id-rename": define(commandCatalog["id-rename"].input, async ({ changes }, context) =>
    success(await (await openSession(context)).idRename(changes.map(({ from, to }) => ({ oldId: from, newId: to }))))),
  "id-map": define(commandCatalog["id-map"].input, async ({ from, to }, context) =>
    success(await (await openSession(context)).idMap({ oldId: from, newId: to }))),
  read: define(commandCatalog.read.input, async (input, context) => success(await (await openSession(context)).read(input))),
  questions: define(commandCatalog.questions.input, async (input, context) =>
    success(await (await openSession(context)).questions(input))),
  view: define(commandCatalog.view.input, async (input, context) => success(await (await openSession(context)).view(input))),
  html: define(commandCatalog.html.input, async (_, context) => {
    await (await openSession(context)).html();
    return success({ ok: true });
  }),
  "export-skill": define(commandCatalog["export-skill"].input, async ({ output }, { projectRoot }) =>
    success(await exportSkill(projectRoot, output))),
} satisfies Record<CommandName, (input: unknown, context: CommandContext) => Promise<CommandResult>>;

/** 公開エラーの形式を呼び出し方法から分離する。 */
export async function runCommand(command: CommandName, input: unknown, context: CommandContext): Promise<CommandResult> {
  try {
    return await execute[command](input, context);
  } catch (error) {
    return commandFailure(error, input);
  }
}

/** テキストでは最上位の項目を分け、診断などの入れ子データを省略しない。 */
export function renderResult({ ok, value }: CommandResult, format: OutputFormat): string {
  if (ok && format === "md" && typeof value === "string") return value;
  if (format === "json") return JSON.stringify(value);
  if (typeof value !== "object" || value === null) return String(value);
  return Object.entries(value).filter(([, item]) => item !== undefined)
    .map(([key, item]) => `${key}: ${typeof item === "string" ? item : JSON.stringify(item, null, 2)}`).join("\n");
}
