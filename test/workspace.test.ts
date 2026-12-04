import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  checkWorkspace, checkWorkspaceFormat, collectDocuments, formatWorkspace, WorkspaceError, type DocumentWorkspace,
} from "../dist/index.js";

async function fixture(t: TestContext, files: Record<string, string | Buffer>) {
  const root = await mkdtemp(join(tmpdir(), "docfolio-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    const filename = join(root, path);
    await mkdir(dirname(filename), { recursive: true });
    await writeFile(filename, content);
    // 同じ内容で書き直しても、mtimeの変化で検出できるようにする。
    await utimes(filename, 1_000_000_000, 1_000_000_000);
  }
  const workspace: DocumentWorkspace = {
    documentRoot: join(root, "Documents", "Edit"), initialized: true, editing: true, interruption: null,
  };
  return { root, workspace };
}

async function snapshot(root: string) {
  const entries = [];
  for (const path of (await readdir(root, { recursive: true })).sort()) {
    const filename = join(root, path);
    const stat = await lstat(filename, { bigint: true });
    const { mode, ino, mtimeNs, ctimeNs } = stat;
    entries.push({ path, mode, ino, mtimeNs, ctimeNs, content: stat.isFile() ? await readFile(filename) : null });
  }
  return entries;
}

function exceptWrittenFile(entries: Awaited<ReturnType<typeof snapshot>>, path: string) {
  return entries.filter((entry) => entry.path !== path).map((entry) => {
    // ファイルの置換で親ディレクトリの時刻は変わるが、パス・権限と他の項目は維持する。
    return entry.path === dirname(path) ? { ...entry, mtimeNs: null, ctimeNs: null } : entry;
  });
}

const doc = (id: string, heading: string) => `---\nid: ${id}\nkind: feature\n---\n# 題名\n\n${heading}\n`;

test("全階層のREADME.mdを除外し、読取り専用の検証後も管理領域に変更がない", async (t) => {
  const guide = doc("guide", "##   [part] 項目");
  const readmeGuide = doc("readme-guide", "## [detail] 詳細");
  const { root, workspace } = await fixture(t, {
    "Documents/Edit/guide.md": guide,
    "Documents/Edit/nested/deep/README-guide.md": readmeGuide,
    "Documents/Edit/README.md": "無効なREADME\r",
    "Documents/Edit/nested/README.md": "無効なREADME\r",
    "Documents/Edit/nested/deep/README.md": "無効なREADME\r",
    "Documents/Edit/nested/raw.bin": Buffer.from([0xff, 0x0d, 0x00]),
    "Documents/Store/saved.md": "そのまま\r",
    "Documents/Draft/draft.md": "そのまま\r",
    "Documents/HTML/page.html": "そのまま\r",
  });
  const before = await snapshot(root);
  const readOnly: DocumentWorkspace = {
    ...workspace, editing: false, interruption: { kind: "residue" },
  };
  const sources = await collectDocuments(readOnly.documentRoot);
  assert.deepEqual(sources.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: "guide.md", text: guide },
    { path: "nested/deep/README-guide.md", text: readmeGuide },
  ]);
  const result = await checkWorkspace(readOnly);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual([...result.index.keys()].sort(), ["detail", "guide", "part", "readme-guide"]);
  const pair = { oldId: "old-part", newId: "part" };
  const inconsistent = await checkWorkspace(readOnly, { baseIds: new Set(), pairs: [pair] });
  assert.equal(inconsistent.ok, false);
  assert.deepEqual(inconsistent.diagnostics.map(({ message: _message, ...diagnostic }) => diagnostic), [{
    category: "rename", code: "old-id-not-in-base", pairIndex: 0, pair, id: "old-part", path: "guide.md", line: 7,
  }]);
  assert.deepEqual(await checkWorkspaceFormat(readOnly), {
    ok: false, files: [{ path: "guide.md", lines: [7] }],
  });
  assert.deepEqual(await snapshot(root), before);

  assert.deepEqual(await formatWorkspace(workspace), { ok: true, written: ["guide.md"] });
  assert.equal(await readFile(join(workspace.documentRoot, "guide.md"), "utf8"), doc("guide", "## [part] 項目"));
  const after = await snapshot(root);
  const writtenPath = join("Documents", "Edit", "guide.md");
  assert.deepEqual(exceptWrittenFile(after, writtenPath), exceptWrittenFile(before, writtenPath));
  assert.deepEqual(await checkWorkspaceFormat(workspace), { ok: true, files: [] });
  assert.deepEqual(await formatWorkspace(workspace), { ok: true, written: [] });
  assert.deepEqual(await snapshot(root), after);
});

test("非編集中・中断中・未初期化の書込みを拒否してファイルを変えない", async (t) => {
  const { root, workspace } = await fixture(t, { "Documents/Edit/guide.md": doc("guide", "##  [part] 項目") });
  const before = await snapshot(root);
  await assert.rejects(formatWorkspace({ ...workspace, editing: false }), {
    name: "WorkspaceError", code: "not-editing",
  });
  await assert.rejects(formatWorkspace({ ...workspace, interruption: { kind: "rename" } }), {
    name: "WorkspaceError", code: "interrupted",
  });
  const uninitialized = { ...workspace, initialized: false };
  await assert.rejects(formatWorkspace(uninitialized), { name: "WorkspaceError", code: "uninitialized" });
  await assert.rejects(checkWorkspace(uninitialized), { name: "WorkspaceError", code: "uninitialized" });
  await assert.rejects(checkWorkspaceFormat(uninitialized), { name: "WorkspaceError", code: "uninitialized" });
  assert.deepEqual(await snapshot(root), before);
});

test("解決済みパスの指定ミスと文書ルートの読取り失敗を、文書診断ではなくエラーにする", async (t) => {
  const { root, workspace } = await fixture(t, {});
  await assert.rejects(collectDocuments("relative/Edit"), (error: unknown) => {
    assert.ok(error instanceof WorkspaceError);
    assert.equal(error.code, "invalid-root");
    return true;
  });
  const before = await snapshot(root);
  await assert.rejects(checkWorkspace(workspace), { name: "WorkspaceError", code: "read-failed", path: "." });
  await assert.rejects(checkWorkspaceFormat(workspace), { name: "WorkspaceError", code: "read-failed", path: "." });
  assert.deepEqual(await snapshot(root), before);
});

test("書込み途中で拒否された場合は、書込み済みと失敗した相対パスを区別して返す", async (t) => {
  if (process.platform === "win32") return t.skip("POSIXのファイル権限が必要");
  const first = doc("first", "##   [first-part] 項目");
  const blocked = doc("blocked", "##   [blocked-part] 項目");
  const later = doc("later", "##   [later-part] 項目");
  const { root, workspace } = await fixture(t, {
    "Documents/Edit/a.md": first,
    "Documents/Edit/nested/b.md": blocked,
    "Documents/Edit/nested/c.md": later,
  });
  const blockedPath = join(workspace.documentRoot, "nested", "b.md");
  await chmod(blockedPath, 0o444);
  try {
    await access(blockedPath, constants.W_OK);
    return t.skip("実行ユーザーが権限を無視して書き込めるため、書込み拒否を再現できない");
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "EACCES", "書込み権限だけを拒否する前提");
  }

  const before = await snapshot(root);
  const result = await formatWorkspace(workspace);
  assert.ok(!result.ok, "書込み拒否を成功扱いにしてはいけない");
  assert.deepEqual(result.written, ["a.md"]);
  assert.equal(result.failed.path, "nested/b.md");
  assert.equal((result.failed.cause as NodeJS.ErrnoException).code, "EACCES");
  assert.equal(await readFile(join(workspace.documentRoot, "a.md"), "utf8"), doc("first", "## [first-part] 項目"));
  const writtenPath = join("Documents", "Edit", "a.md");
  assert.deepEqual(exceptWrittenFile(await snapshot(root), writtenPath), exceptWrittenFile(before, writtenPath));
});

test("保存領域とハードリンクを共有する場合も、Edit内のパスだけを整形する", async (t) => {
  const original = doc("guide", "##   [part] 項目");
  const { root, workspace } = await fixture(t, { "Documents/History/guide.md": original });
  const saved = join(root, "Documents", "History", "guide.md");
  const editable = join(workspace.documentRoot, "guide.md");
  await mkdir(workspace.documentRoot, { recursive: true });
  await link(saved, editable);

  assert.deepEqual(await formatWorkspace(workspace), { ok: true, written: ["guide.md"] });
  assert.equal(await readFile(editable, "utf8"), doc("guide", "## [part] 項目"));
  assert.equal(await readFile(saved, "utf8"), original);
  assert.deepEqual(await readdir(workspace.documentRoot), ["guide.md"]);
});
