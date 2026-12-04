import { mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { initialDraft } from "./draft.js";
import { initializeRevisionStore } from "./editing.js";
import { defaultDocumentsPath, readProjectConfig } from "./project-config.js";
import { draftName, loadIndex, loadManagement, sessionPaths } from "./session-store.js";
import { inspectPath, jsonBytes, requireDirectory, writeNew } from "./store-files.js";

export interface InitResult {
  readonly documentsRoot: string;
  readonly projectId: string;
  readonly created: readonly string[];
  readonly unchanged: readonly string[];
}

export class InitWriteError extends Error {
  /** 事前確認後の I/O 失敗では、適用済みの変更と確認が必要な箇所を区別する。 */
  constructor(
    readonly created: readonly string[], readonly failed: string, readonly retry: "init" | "status", cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "InitWriteError";
  }
}

/** 解決済みの既存ディレクトリは、親の別名を経由しても照合できるようにする。 */
async function sameDirectory(first: string, second: string): Promise<boolean> {
  if (first === second) return true;
  if (!(await inspectPath(first))?.isDirectory() || !(await inspectPath(second))?.isDirectory()) return false;
  return await realpath(first) === await realpath(second);
}

/** 欠落した末尾を保ったまま実在する親を解決し、親の別名を経由した衝突も検出する。 */
async function prospectivePath(path: string): Promise<string> {
  if (await inspectPath(path)) return realpath(path);
  return join(await prospectivePath(dirname(path)), basename(path));
}

/** 設定ファイルを対象ディレクトリまたはその親として作らない。 */
async function requireDistinctConfig(configPath: string, documentsRoot: string): Promise<void> {
  const config = await prospectivePath(configPath);
  const fromConfig = relative(config, await prospectivePath(documentsRoot));
  if (fromConfig === "" || (!isAbsolute(fromConfig) && fromConfig !== ".." && !fromConfig.startsWith(`..${sep}`))) {
    throw new Error(`初期化先が設定ファイルと衝突します: ${documentsRoot} / ${configPath}`);
  }
}

/** 既存データは取り込まず、版管理の初期状態と不足する配置だけを作る。 */
export async function initializeProject(
  projectRoot: string, documentsPath?: string, askDocumentsPath?: () => Promise<string>,
): Promise<InitResult> {
  const config = await readProjectConfig(projectRoot);
  const requested = documentsPath === undefined ? undefined : resolve(projectRoot, documentsPath);
  if (config && requested && !(await sameDirectory(config.documentsRoot, requested))) {
    throw new Error(`--documents-path が docfolio.json の対象と一致しません: ${requested} / ${config.documentsRoot}`);
  }
  if (!config && !requested && !askDocumentsPath) {
    throw new Error("docfolio.json がありません。対話実行で init を実行するか、--documents-path を指定してください。");
  }
  const documentsRoot = config?.documentsRoot ?? requested ??
    resolve(projectRoot, (await askDocumentsPath!()).trim() || defaultDocumentsPath);
  const paths = sessionPaths(documentsRoot);
  const directories = [paths.edit, paths.history, paths.draft, paths.html];
  const draft = join(paths.draft, draftName);
  const configPath = join(projectRoot, "docfolio.json");
  if (!config) await requireDistinctConfig(configPath, documentsRoot);
  const existing = new Set<string>();
  for (const path of [documentsRoot, ...directories]) {
    if (await inspectPath(path)) {
      await requireDirectory(path);
      existing.add(path);
    }
  }
  const historyNames = existing.has(paths.history) ? await readdir(paths.history) : [];
  let projectId: string | undefined;
  if (historyNames.length) {
    try {
      const { value } = await loadManagement(paths);
      await loadIndex(paths);
      projectId = value.projectId;
    } catch (error) {
      throw new Error(`初期化済みとは判定できないデータがあります: ${paths.history}`, { cause: error });
    }
  }
  if (!projectId && existing.has(documentsRoot)) {
    for (const entry of await readdir(documentsRoot)) {
      if (!directories.includes(join(documentsRoot, entry))) {
        throw new Error(`初期化できない既存項目があります: ${join(documentsRoot, entry)}`);
      }
    }
    for (const path of directories) {
      if (existing.has(path) && (await readdir(path)).length) {
        throw new Error(`既存のディレクトリが空ではありません: ${path}`);
      }
    }
  }
  const existingDraft = await inspectPath(draft);
  if (existingDraft && !existingDraft.isFile()) throw new Error(`Draft が通常ファイルではありません: ${draft}`);

  const created: string[] = [];
  const unchanged: string[] = [];
  let writing = configPath;
  let retry: "init" | "status" = "init";
  try {
    if (config) unchanged.push(configPath);
    else {
      await writeNew(configPath, jsonBytes({ documentsPath: documentsRoot }));
      created.push(configPath);
    }
    for (const path of [documentsRoot, ...directories]) {
      if (existing.has(path)) unchanged.push(path);
      else {
        writing = path;
        await mkdir(path, { recursive: path === documentsRoot });
        created.push(path);
      }
    }
    if (projectId) unchanged.push(...historyNames.sort().map((name) => join(paths.history, name)));
    else {
      writing = paths.history;
      retry = "status";
      ({ projectId } = await initializeRevisionStore(documentsRoot));
      created.push(...(await readdir(paths.history)).sort().map((name) => join(paths.history, name)));
    }
    if (existingDraft) unchanged.push(draft);
    else {
      writing = draft;
      retry = "init";
      await writeNew(draft, Buffer.from(initialDraft));
      created.push(draft);
    }
  } catch (error) {
    throw new InitWriteError(created, writing, retry, error);
  }
  return { documentsRoot, projectId, created, unchanged };
}
