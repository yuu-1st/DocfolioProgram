import { randomUUID } from "node:crypto";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inspectPath, requireDirectory, writeNew } from "./store-files.js";

const arrivalsName = ".docfolio-writers";
const writerName = ".docfolio-writer.sqlite";
const pendingPattern = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.pending$/;

export class SessionLockError extends Error {}

/** 同期用の領域を版データの中断判定から分離する。 */
export function isSessionLock(name: string): boolean {
  return name === arrivalsName || name === writerName;
}

/** 初期化だけが同期ファイルを用意する。並行した初期化は同じファイルを使う。 */
export async function initializeSessionLocks(history: string): Promise<void> {
  await requireDirectory(history);
  try {
    await mkdir(join(history, arrivalsName), { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  try {
    await writeNew(join(history, writerName), Buffer.alloc(0));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}

/** 同期が壊れていれば測定や書込みを始めない。 */
async function lockPaths(history: string): Promise<{ arrivals: string; writer: string }> {
  const arrivals = join(history, arrivalsName);
  const writer = join(history, writerName);
  if (!(await inspectPath(arrivals))?.isDirectory()) {
    throw new SessionLockError(`書込みの同期領域が不正または不足しています: History/${arrivalsName}`);
  }
  await requireLockFile(writer);
  return { arrivals, writer };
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

/** 同じ予約ロックで、最新状態の確認と書込みを直列化する。 */
async function runWriter<T>(writer: string, run: () => Promise<T>): Promise<T> {
  for (;;) {
    const lock = tryAcquire(writer, "BEGIN IMMEDIATE");
    if (lock) {
      try {
        return await run();
      } finally {
        lock.close();
      }
    }
    await delay(25);
  }
}

/** 単独htmlは通知ファイルを作らず、予約ロックと共存する共有ロックで待機を知らせる。 */
export async function withSessionWriter<T>(history: string, run: () => Promise<T>,
  notification: "file" | "shared-lock" = "file"): Promise<T> {
  const { arrivals, writer } = await lockPaths(history);
  if (notification === "file") return withArrival(arrivals, () => runWriter(writer, run));
  for (;;) {
    const notice = tryAcquire(writer, "BEGIN");
    if (notice) {
      try {
        return await runWriter(writer, run);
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
export async function withSessionStatus<T>(history: string, run: () => Promise<T>): Promise<T> {
  const { arrivals, writer } = await lockPaths(history);
  for (;;) {
    // 排他プローブ中に両方式の通知がないことを確認する。読取り本体は予約ロックで
    // 保護し、その間に到着した単独htmlも後続statusに待機を通知できるようにする。
    const probe = tryAcquire(writer, "BEGIN EXCLUSIVE");
    if (probe) {
      let hasPending: boolean;
      try {
        hasPending = await hasWaitingWriters(arrivals);
      } finally {
        probe.close();
      }
      if (!hasPending) {
        const lock = tryAcquire(writer, "BEGIN IMMEDIATE");
        if (lock) {
          try {
            return await run();
          } finally {
            lock.close();
          }
        }
      }
    }
    await delay(25);
  }
}
