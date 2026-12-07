import { constants } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import timers from "node:timers/promises";
import { EditingSession } from "../../dist/index.js";

const [root, ...args] = process.argv.slice(2);
const syncMode = args[0] === "--auto-sync" ? (args.shift(), "create-if-missing") : undefined;
const [action, oldId, newId] = args;
const history = join(root, "History");
const watchHtml = action === "html-hold" || action === "html-probe";
const historyWrites = [];
const session = new EditingSession(root, watchHtml ? async () => {
  process.send({ phase: "generating" });
  if (action === "html-hold") await new Promise((resolve) => process.once("message", resolve));
  return { ok: false, reason: "テスト: 生成失敗" };
} : undefined, syncMode);
const exec = DatabaseSync.prototype.exec;
let reportedWait = false;
let reportedPending = false;
DatabaseSync.prototype.exec = function (sql) {
  try {
    return exec.call(this, sql);
  } catch (error) {
    if (action === "status-watch" && !reportedPending && error.errcode === 5 &&
        sql === "BEGIN EXCLUSIVE" && this.location()?.includes(".docfolio-writers/")) {
      reportedPending = true;
      process.send({ phase: "pending" });
    }
    if (!reportedWait && error.errcode === 5 && (sql === "BEGIN IMMEDIATE" || sql === "BEGIN EXCLUSIVE")) {
      reportedWait = true;
      process.send({ phase: "waiting" });
    }
    throw error;
  }
};

if (action === "commit-hold" || action === "status-hold") {
  const open = fs.open;
  const heldPath = action === "commit-hold" ? ["v1.0.0", "0.md.gz"] : ["state.json"];
  let held = false;
  fs.open = async (path, flags, mode) => {
    if (!held && path === join(root, "History", ...heldPath) && typeof flags === "number") {
      held = true;
      process.send({ phase: action === "commit-hold" ? "staged" : "reading" });
      await new Promise((resolve) => process.once("message", resolve));
    }
    return open(path, flags, mode);
  };
}

if (action === "start-hold" || action === "html-hold" || action === "status-wait-hold") {
  const delay = timers.setTimeout;
  let held = false;
  timers.setTimeout = (...args) => {
    if (reportedWait && !held) {
      held = true;
      return new Promise((resolve) => process.once("message", resolve));
    }
    return delay(...args);
  };
}
if (watchHtml) {
  // すぐに片付く通知やファイルも捉える。書込みを変更・拒否せず、本来のFSへ委譲する。
  const record = (operation, path) => {
    if (typeof path !== "string") return;
    const name = relative(history, path);
    if (name !== ".." && !name.startsWith(`..${sep}`)) historyWrites.push({ operation, name });
  };
  const open = fs.open;
  fs.open = (path, flags, mode) => {
    const writes = typeof flags === "number"
      ? flags & (constants.O_RDWR | constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_APPEND)
      : typeof flags === "string" && /[wa+]/.test(flags);
    if (writes) record("open", path);
    return open(path, flags, mode);
  };
  for (const operation of ["mkdir", "rm", "unlink", "writeFile", "rename"]) {
    const original = fs[operation];
    fs[operation] = (...args) => {
      record(operation, args[0]);
      if (operation === "rename") record(operation, args[1]);
      return original(...args);
    };
  }
}
syncBuiltinESMExports();

const observation = watchHtml ? { historyWrites } : {};
try {
  const result = await (watchHtml ? session.html() : action === "id-map" ? session.idMap({ oldId, newId })
    : action.startsWith("status") ? session.status()
      : action.startsWith("start") ? session.start() : session.commit({ summary: "停止する保存" }));
  process.send({ phase: "result", result, ...observation }, () => process.disconnect());
} catch (error) {
  process.send({ phase: "error", code: error.code, message: error.message, ...observation }, () => process.disconnect());
}
