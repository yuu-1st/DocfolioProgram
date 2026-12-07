import { randomUUID } from "node:crypto";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inspectPath, requireDirectory, writeNew } from "./store-files.js";

const arrivalsName = ".docfolio-writers";
const writerName = ".docfolio-writer.sqlite";
const arrivalsMode = 0o700;
const pendingPattern = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.pending$/;

export class SessionLockError extends Error {}

export type SessionSyncMode = "require-existing" | "create-if-missing";

/** 同期用の領域を版データの中断判定から分離する。 */
export function isSessionLock(name: string): boolean {
  return name === arrivalsName || name === writerName;
}

/** 初期化だけが書込み用 SQLite を用意する。並行した初期化は同じファイルを使う。 */
export async function initializeSessionLocks(history: string): Promise<void> {
  await requireDirectory(history);
  try {
    await mkdir(join(history, arrivalsName), { mode: arrivalsMode });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  try {
    await writeNew(join(history, writerName), Buffer.alloc(0));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}

/** 同じ同期領域の異常を、通常操作と明示修復で報告する。 */
function invalidArrivals(): SessionLockError {
  return new SessionLockError(`書込みの同期領域が不正または不足しています: History/${arrivalsName}`);
}

/** 書込み停止とストア検査を済ませた History で、欠落した同期ディレクトリだけを作る。 */
export async function repairSessionSync(history: string): Promise<{ path: string; outcome: "created" | "unchanged" }> {
  await requireDirectory(history);
  const path = join(history, arrivalsName);
  const existing = await inspectPath(path);
  if (existing && !existing.isDirectory()) throw invalidArrivals();
  await requireLockFile(join(history, writerName));
  if (!existing) {
    try {
      await mkdir(path, { mode: arrivalsMode });
      return { path, outcome: "created" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // 別の修復が先に作った場合も、同期領域を確認してから成功を返す。
      await lockPaths(history);
    }
  }
  // 残留した健全な通知は許容し、生存確認のために SQLite を開いたり削除したりしない。
  for (const name of await readdir(path)) {
    const id = pendingPattern.exec(name)?.[1];
    if (id) await requireLockFile(join(path, `${id}.sqlite`));
  }
  return { path, outcome: "unchanged" };
}

/** 実行中の再確認では、欠落や別のディレクトリへの置き換えを修復しない。 */
async function requireArrivals(path: string) {
  const info = await inspectPath(path);
  if (!info?.isDirectory()) throw invalidArrivals();
  return info;
}

/** 初回の確認だけが作成を許可できる。以後は同じ同期ディレクトリを検証するだけ。 */
async function lockPaths(history: string, mode: SessionSyncMode = "require-existing") {
  const arrivals = join(history, arrivalsName);
  const writer = join(history, writerName);
  let directory = await inspectPath(arrivals);
  if (directory ? !directory.isDirectory() : mode === "require-existing") throw invalidArrivals();
  await requireLockFile(writer);
  if (!directory) {
    try {
      await mkdir(arrivals, { mode: arrivalsMode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // 別の実行が先に作成しても、同名のファイルやリンクは受け入れない。
    }
    directory = await requireArrivals(arrivals);
    await requireLockFile(writer);
  }
  const { dev, ino } = directory;
  /** 待機中やロック取得後にも、最初に確認した同期領域を使い続ける。 */
  const checkArrivals = async (): Promise<void> => {
    const current = await requireArrivals(arrivals);
    if (current.dev !== dev || current.ino !== ino) throw invalidArrivals();
  };
  return { arrivals, writer, checkArrivals };
}

/** リンクやSQLiteのデータを含むファイルを同期用として開かない。 */
async function requireLockFile(path: string): Promise<void> {
  const info = await inspectPath(path);
  if (!info?.isFile() || info.nlink !== 1 || info.size !== 0) {
    throw new SessionLockError(`書込みの同期に必要なファイルが不正または不足しています: ${path}`);
  }
}

/** 競合時だけ null。共有通知と status は既存ファイル以外を開かない。 */
function tryAcquire(path: string, begin: "BEGIN" | "BEGIN IMMEDIATE" | "BEGIN EXCLUSIVE"): DatabaseSync | null {
  const url = pathToFileURL(path);
  const shared = begin === "BEGIN";
  url.searchParams.set("mode", shared ? "ro" : "rw");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(url, { readOnly: shared });
    if (!shared) db.exec("PRAGMA journal_mode = MEMORY");
    db.exec(begin);
    // 遅延トランザクションを実際の読取りに進め、OS の共有ロックを保持する。
    if (shared) db.exec("SELECT name FROM sqlite_schema");
    return db;
  } catch (error) {
    db?.close();
    // SQLITE_BUSY は下位 8 ビットが 5。ロックはプロセス終了時に OS が解放する。
    if (error instanceof Error && "errcode" in error && typeof error.errcode === "number" &&
        (error.errcode & 0xff) === 5) return null;
    throw new SessionLockError(`書込みの同期ファイルを開けません: ${path}`, { cause: error });
  }
}

/** status が読取り中でも待ち合わせに登録できる。通知より先に生存確認用のロックを取る。 */
async function withArrival<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const id = randomUUID();
  const path = join(directory, `${id}.sqlite`);
  const pending = join(directory, `${id}.pending`);
  await writeNew(path, Buffer.alloc(0));
  try {
    const arriving = tryAcquire(path, "BEGIN IMMEDIATE");
    if (!arriving) throw new SessionLockError("書込みの待機を登録できません。");
    try {
      await writeNew(pending, Buffer.alloc(0));
      try {
        return await run();
      } finally {
        await unlink(pending);
      }
    } finally {
      arriving.close();
    }
  } finally {
    await unlink(path);
  }
}

type CheckArrivals = () => Promise<void>;

/** ロック保持中の処理を同期ディレクトリの確認で挟む。 */
async function runChecked<T>(checkArrivals: CheckArrivals, run: (check: CheckArrivals) => Promise<T>): Promise<T> {
  await checkArrivals();
  const result = await run(checkArrivals);
  await checkArrivals();
  return result;
}

/** 同じ予約ロックで、最新状態の確認と書込みを直列化する。 */
async function runWriter<T>(writer: string, checkArrivals: CheckArrivals,
  run: (check: CheckArrivals) => Promise<T>): Promise<T> {
  for (;;) {
    await checkArrivals();
    const lock = tryAcquire(writer, "BEGIN IMMEDIATE");
    if (lock) {
      try {
        return await runChecked(checkArrivals, run);
      } finally {
        lock.close();
      }
    }
    await delay(25);
  }
}

/** 単独htmlは通知ファイルを作らず、予約ロックと共存する共有ロックで待機を知らせる。 */
export async function withSessionWriter<T>(history: string, run: (check: CheckArrivals) => Promise<T>,
  notification: "file" | "shared-lock" = "file", mode?: SessionSyncMode): Promise<T> {
  const { arrivals, writer, checkArrivals } = await lockPaths(history, mode);
  if (notification === "file") {
    await checkArrivals();
    try {
      return await withArrival(arrivals, () => runWriter(writer, checkArrivals, run));
    } catch (error) {
      // 通知の作成・片付け中に親が消えた場合も、同期領域の異常として報告する。
      if ((error as NodeJS.ErrnoException).code === "ENOENT") await checkArrivals();
      throw error;
    }
  }
  for (;;) {
    await checkArrivals();
    const notice = tryAcquire(writer, "BEGIN");
    if (notice) {
      try {
        return await runWriter(writer, checkArrivals, run);
      } finally {
        notice.close();
      }
    }
    await delay(25);
  }
}

/** 異常終了したプロセスの通知は、OS がロックを解放するので実行待ちに含めない。 */
async function hasWaitingWriters(arrivals: string): Promise<boolean> {
  for (const name of await readdir(arrivals)) {
    const id = pendingPattern.exec(name)?.[1];
    if (!id) continue;
    const path = join(arrivals, `${id}.sqlite`);
    try {
      await requireLockFile(path);
      const probe = tryAcquire(path, "BEGIN EXCLUSIVE");
      if (!probe) return true;
      probe.close();
    } catch (error) {
      // 書込みの終了と競合した場合は、通知が消えていれば既に待機対象ではない。
      if (!(error instanceof SessionLockError) || await inspectPath(join(arrivals, name))) throw error;
    }
  }
  return false;
}

/** 先に登録された全書込みが終わった時点を、書込みを止めたまま読み取る。 */
export async function withSessionStatus<T>(history: string, run: () => Promise<T>, mode?: SessionSyncMode): Promise<T> {
  const { arrivals, writer, checkArrivals } = await lockPaths(history, mode);
  for (;;) {
    await checkArrivals();
    // 排他プローブ中に両方式の通知がないことを確認する。読取り本体は予約ロックで
    // 保護し、その間に到着した単独htmlも後続statusに待機を通知できるようにする。
    const probe = tryAcquire(writer, "BEGIN EXCLUSIVE");
    if (probe) {
      let hasPending: boolean;
      try {
        hasPending = await hasWaitingWriters(arrivals);
      } catch (error) {
        // ディレクトリ確認と通知の走査の間で消えた場合も、再作成せずに止める。
        await checkArrivals();
        throw error;
      } finally {
        probe.close();
      }
      if (!hasPending) {
        const lock = tryAcquire(writer, "BEGIN IMMEDIATE");
        if (lock) {
          try {
            return await runChecked(checkArrivals, run);
          } finally {
            lock.close();
          }
        }
      }
    }
    await delay(25);
  }
}
