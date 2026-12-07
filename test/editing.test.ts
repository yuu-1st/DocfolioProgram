import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { on, once } from "node:events";
import fs from "node:fs/promises";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  compareRevisions, EditingError, EditingSession, initialDraft, initializeRevisionStore, SpecQueryError, type HtmlGenerator,
} from "../dist/index.js";

const successfulHtml: HtmlGenerator = () => ({ ok: true });

async function fixture(t: TestContext, html: HtmlGenerator = successfulHtml) {
  const root = await mkdtemp(join(tmpdir(), "docfolio-editing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const history = join(root, "History");
  const edit = join(root, "Edit");
  const draft = join(root, "Draft", "revision.md");
  await Promise.all(["History", "Edit", "Draft", "Html"].map((name) => mkdir(join(root, name))));
  const { projectId } = await initializeRevisionStore(root);
  await writeFile(draft, initialDraft);
  return { root, history, edit, draft, projectId, session: new EditingSession(root, html) };
}

function document(id: string, body = "", parent?: string, kind = "feature") {
  return `---\nid: ${id}\nkind: ${kind}\n${parent ? `parent_id: ${parent}\n` : ""}---\n# 題名\n\n${body}\n`;
}

function hash(bytes: string | Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function signal() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}

function childOperation(t: TestContext, root: string, ...args: string[]) {
  const child = fork(new URL("fixtures/session-child.mjs", import.meta.url), [root, ...args], { execArgv: [] });
  const exited = once(child, "exit");
  const messages = on(child, "message", { close: ["exit"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  return {
    child, exited,
    async next() {
      const { done, value } = await messages.next();
      assert.equal(done, false, "子プロセスが結果を返す前に終了した");
      return value[0];
    },
  };
}

async function snapshot(root: string) {
  const paths = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
  return Promise.all(paths.map(async (path) => [path, hash(await readFile(path))]));
}

test("初回と通常の採番・区切り・編集開始を永続化し、変更なしでは開始前へ戻る", async (t) => {
  const { root, session, draft, edit, projectId } = await fixture(t);
  await assert.rejects(session.advance("A"), { code: "no-revision" });
  await assert.rejects(session.advance("B"), { code: "no-revision" });
  await assert.rejects(session.commit(), { code: "not-editing" });
  await writeFile(join(edit, "spec.md"), document("guide"));
  const first = await session.start();
  assert.equal(first.editingVersion, "v1.0.0");
  assert.deepEqual(await new EditingSession(root).start(), first);
  await assert.rejects(session.advance("B"), { code: "no-revision" });
  await assert.rejects(session.commit(), { code: "missing-summary" });
  assert.deepEqual(await session.listRevisions(), []);
  await writeFile(draft, "# 変更概要\n\n初回記録\n\n# 備考\n\n記録に含めない\n");
  const result = await session.commit({ next: "次の変更" });
  assert.ok(result.ok && result.kind === "published");
  assert.equal(result.revision.summary, "初回記録");
  assert.equal((await session.status()).nextVersion, "v1.0.1");
  assert.match(await readFile(draft, "utf8"), /# 変更概要\n\n次の変更\n/);
  assert.equal((await session.advance("B")).nextVersion, "v1.1.0");
  const before = await snapshot(root);
  assert.equal((await session.advance("B")).nextVersion, "v1.1.0");
  assert.deepEqual(await snapshot(root), before);
  assert.equal((await session.start()).editingVersion, "v1.1.0");
  await assert.rejects(session.advance("A"), { code: "already-editing" });
  const unchanged = await session.commit({ next: "# 保存しない" });
  assert.ok(unchanged.ok && unchanged.kind === "unchanged");
  assert.equal(unchanged.state.nextBoundary, "B");
  assert.deepEqual(await snapshot(root), before);
  assert.equal((await session.advance("A")).nextVersion, "v2.0.0");
  await assert.rejects(session.advance("B"), { code: "boundary-conflict" });
  assert.equal((await session.start()).editingVersion, "v2.0.0");
  await writeFile(join(edit, "spec.md"), document("guide", "本文を追加"));
  const second = await session.commit();
  assert.ok(second.ok && second.kind === "published");
  assert.equal(second.revision.summary, "次の変更");
  assert.deepEqual(await initializeRevisionStore(root), { projectId, created: false });
});

test("初回から空なら保存せず、全削除では空の版を保存して復元する", async (t) => {
  const { session, edit } = await fixture(t);
  await session.start();
  const empty = await session.commit();
  assert.ok(empty.ok && empty.kind === "unchanged");
  assert.deepEqual(await session.listRevisions(), []);
  assert.equal((await session.start()).editingVersion, "v1.0.0");
  const path = join(edit, "spec.md");
  const original = document("guide");
  await writeFile(path, original);
  assert.equal((await session.commit({ summary: "作成" })).ok, true);
  await session.start();
  await rm(path);
  assert.deepEqual((await session.status()).changes, { added: [], modified: [], deleted: ["spec.md"] });
  const deleted = await session.commit({ summary: "全削除" });
  assert.ok(deleted.ok && deleted.kind === "published");
  assert.equal(deleted.revision.version, "v1.0.1");
  const latest = await session.restoreRevision("v1.0.1");
  assert.deepEqual([latest.documents, latest.ids, latest.renames], [[], [], []]);
  assert.deepEqual((await session.restoreRevision("v1.0.0")).documents, [{ path: "spec.md", text: original }]);
  assert.deepEqual(await readdir(edit), []);
});

test("節構造を壊す次回メモは公開前に拒否し、有効なメモは空白も保つ", async (t) => {
  const { root, session, edit, draft } = await fixture(t);
  await session.start();
  await writeFile(join(edit, "spec.md"), document("guide"));
  const before = await snapshot(root);
  for (const next of ["# 別の節", "別の節\n======", "```text\n閉じていない"]) {
    await assert.rejects(session.commit({ summary: "記録", next }), { code: "invalid-next" });
    assert.deepEqual(await snapshot(root), before);
  }
  const next = "    # インデントしたコード例\n\n```md\n# コード例\n```\n\n> # 引用の見出し  ";
  assert.equal((await session.commit({ summary: "記録", next })).ok, true);
  assert.equal(await readFile(draft, "utf8"), `# 変更概要\n\n${next}\n\n# 備考\n\n（任意）\n`);
});

test("一括改名と手編集登録は定義・所属・3種の参照を照合し、短縮IDと過去版を保つ", async (t) => {
  const { root, session, edit } = await fixture(t);
  const guide = document("guide", [
    "## [section] 本文",
    "[文書](spec:guide) [項目](spec:section) [記録](decisions:decision) [論点](questions:question)",
    "`[例](spec:section)`、guide、section",
    "## [notes] 備考：設計判断",
    "### [decision] 判断",
    "## [questions] 未決定事項",
    "### [question] 課題",
    "- **判断が必要な内容**: 内容",
    "- **影響範囲**: 範囲",
    "- **備考**: 備考",
  ].join("\n"));
  const side = document("side", "", "guide");
  await writeFile(join(edit, "guide.md"), guide);
  await writeFile(join(edit, "side.md"), side);
  await session.start();
  assert.equal((await session.commit({ summary: "記録" })).ok, true);
  const old = await session.restoreRevision("v1.0.0");
  const oldIds = new Map(old.ids.map(({ id, shortId }) => [id, shortId]));
  await session.start();
  const before = await snapshot(root);
  await assert.rejects(session.idRename([
    { oldId: "guide", newId: "manual" }, { oldId: "missing", newId: "target" },
  ]), { code: "validation" });
  assert.deepEqual(await snapshot(root), before);
  const pairs = [
    { oldId: "guide", newId: "manual" }, { oldId: "section", newId: "intro" },
    { oldId: "decision", newId: "choice" }, { oldId: "question", newId: "topic" },
  ];
  assert.deepEqual(await session.idRename(pairs), { written: ["guide.md", "side.md"], registered: pairs });
  const renamed = await readFile(join(edit, "guide.md"), "utf8");
  assert.match(renamed, /spec:manual.*spec:intro.*decisions:choice.*questions:topic/);
  assert.match(renamed, /`\[例\]\(spec:section\)`、guide、section/);
  assert.equal(await readFile(join(edit, "side.md"), "utf8"), document("side", "", "manual"));
  await rename(join(edit, "guide.md"), join(edit, "moved.md"));
  const handEdited = document("child", "", "manual");
  await writeFile(join(edit, "side.md"), handEdited);
  const handPair = { oldId: "side", newId: "child" };
  assert.deepEqual(await session.idMap(handPair), { registered: handPair });
  assert.equal(await readFile(join(edit, "side.md"), "utf8"), handEdited);
  await assert.rejects(session.idRename([{ oldId: "manual", newId: "again" }]), { code: "validation" });
  const reusedPath = join(edit, "reused.md");
  await writeFile(reusedPath, document("guide"));
  const conflicting = await snapshot(root);
  assert.ok((await session.check()).diagnostics.some(({ code }) => code === "old-id-in-current"));
  await assert.rejects(session.commit({ summary: "同じ保存で旧名を再利用" }), (error) =>
    error instanceof EditingError && error.code === "validation" &&
    error.details.diagnostics?.some(({ code }) => code === "old-id-in-current") === true);
  assert.deepEqual(await snapshot(root), conflicting);
  await rm(reusedPath);
  assert.equal((await session.commit({ summary: "改名" })).ok, true);
  const updated = await session.restoreRevision("v1.0.1");
  const updatedIds = new Map(updated.ids.map(({ id, shortId }) => [id, shortId]));
  for (const { oldId, newId } of [...pairs, handPair]) assert.equal(updatedIds.get(newId), oldIds.get(oldId));
  assert.deepEqual(updated.renames, [...pairs, handPair]);
  assert.equal(updated.ids.find(({ id }) => id === "manual")?.path, "moved.md");
  assert.deepEqual(await session.restoreRevision("v1.0.0"), old);
  await session.start();
  await writeFile(reusedPath, document("guide"));
  assert.equal((await session.commit({ summary: "旧名を再利用" })).ok, true);
  const reused = (await session.restoreRevision("v1.0.2")).ids.find(({ id }) => id === "guide");
  assert.ok(reused);
  assert.notEqual(reused.shortId, oldIds.get("guide"));
});

test("Front Matterのアンカーとエイリアスは解決せず、改名も保存も書き込まない", async (t) => {
  const { root, session, edit } = await fixture(t);
  const path = join(edit, "spec.md");
  await writeFile(path, document("feature", "* 本文中の &name"));
  await session.start();
  assert.equal((await session.commit({ summary: "記録" })).ok, true);
  await session.start();
  await writeFile(path, "---\nid: &name feature\nkind: *name\n---\n# 題名\n");
  const before = await snapshot(root);
  const check = await session.check();
  assert.deepEqual(check.diagnostics.map(({ code, path, line }) => [code, path, line]), [
    ["unsupported-yaml-reference", "spec.md", 2], ["unsupported-yaml-reference", "spec.md", 3],
  ]);
  assert.equal(check.documents[0].attributes.kind, undefined);
  await assert.rejects(session.idRename([{ oldId: "feature", newId: "guide" }]), { code: "validation" });
  await assert.rejects(session.commit({ summary: "記録しない" }), { code: "validation" });
  assert.deepEqual(await snapshot(root), before);
  await writeFile(path, "---\nid: feature\nkind: \"feature&*\"\n---\n# 題名\n");
  assert.deepEqual((await session.check()).diagnostics.map(({ code }) => code), ["invalid-kind"]);
});

test("公開後のHTML失敗は公開済みとして返し、htmlで再生成しても新しい版を作らない", async (t) => {
  let attempts = 0;
  const { root, session, edit } = await fixture(t, async ({ restoreRevision }) => {
    assert.equal((await restoreRevision("v1.0.0")).documents[0].path, "spec.md");
    return ++attempts === 1 ? { ok: false, reason: "生成先に書き込めない" } : { ok: true };
  });
  await writeFile(join(edit, "spec.md"), document("guide"));
  await session.start();
  const first = await session.commit({ summary: "公開する" });
  assert.ok(!first.ok && first.kind === "published" && first.failed === "html");
  assert.equal(first.retry, "html");
  assert.equal(first.revision.version, "v1.0.0");
  assert.deepEqual((await session.status()).interruptions, []);
  const before = await snapshot(root);
  await assert.rejects(session.commit(), { code: "not-editing" });
  await session.html();
  assert.equal(attempts, 2);
  assert.deepEqual(await snapshot(root), before);
});

test("重複ID・参照切れ・所属循環があれば診断を返し公開処理へ進まない", async (t) => {
  const { root, session, edit } = await fixture(t);
  await session.start();
  await writeFile(join(edit, "guide.md"), document("guide", "[参照](spec:missing)", "side"));
  await writeFile(join(edit, "side.md"), document("side", "", "guide"));
  await writeFile(join(edit, "third.md"), document("third", "## [repeat] 項目\n\n## [repeat] 重複"));
  const before = await snapshot(root);
  await assert.rejects(session.commit({ summary: "公開しない", next: "Draftも変えない" }), (error) => {
    assert.ok(error instanceof EditingError);
    assert.equal(error.code, "validation");
    const codes = new Set(error.details.diagnostics?.map(({ code }) => code));
    for (const code of ["duplicate-id", "missing-reference-target", "parent-cycle"]) assert.ok(codes.has(code), code);
    return true;
  });
  assert.deepEqual(await session.listRevisions(), []);
  assert.deepEqual(await snapshot(root), before);
});

test("公開前の残りと破損を区別し、読取りを許して書込みを停止する", async (t) => {
  const { root, history, session, edit } = await fixture(t);
  await session.start();
  await writeFile(join(edit, "spec.md"), document("guide"));
  await mkdir(join(history, "v1.0.0"));
  await writeFile(join(history, "partial.tmp"), "未完了");
  const before = await snapshot(root);
  const status = await session.status();
  assert.deepEqual(status.interruptions, [
    { kind: "unpublished-revision", version: "v1.0.0" },
    { kind: "residue", paths: ["History/partial.tmp"] },
  ]);
  assert.deepEqual(await session.listRevisions(), []);
  assert.equal((await session.check()).ok, true);
  await assert.rejects(session.restoreRevision("v1.0.0"), { code: "revision-not-found" });
  for (const write of [
    () => session.start(), () => session.commit(), () => session.advance("A"), () => session.advance("B"),
    () => session.format(), () => session.idRename([{ oldId: "guide", newId: "manual" }]), () => session.html(),
  ]) {
    await assert.rejects(write(), { code: "interrupted" });
  }
  assert.deepEqual(await snapshot(root), before);
  await writeFile(join(history, "operation.json"), "{");
  assert.ok((await session.status()).interruptions.some(({ kind }) => kind === "indeterminate"));
});

test("操作記録がある場合もindexを境に公開前・公開後・残留を区別する", async (t) => {
  const { root, history, session, edit, draft } = await fixture(t);
  const statePath = join(history, "state.json");
  const indexPath = join(history, "index.json");
  await session.start();
  await writeFile(join(edit, "spec.md"), document("guide"));
  assert.equal((await session.commit({ summary: "既存版" })).ok, true);
  const first = await session.restoreRevision("v1.0.0");
  await session.start();
  await writeFile(join(edit, "spec.md"), document("guide", "追加"));
  const before = await Promise.all([readFile(statePath), readFile(draft), readFile(indexPath)]);
  assert.equal((await session.commit({ summary: "公開", next: "次回" })).ok, true);
  const after = await Promise.all([readFile(statePath), readFile(draft), readFile(indexPath)]);
  await writeFile(join(history, "operation.json"), JSON.stringify({
    kind: "commit", version: "v1.0.1",
    state: { before: hash(before[0]), after: hash(after[0]) },
    draft: { before: hash(before[1]), after: hash(after[1]) },
  }));
  await writeFile(statePath, before[0]);
  await writeFile(draft, before[1]);
  await writeFile(indexPath, before[2]);
  assert.deepEqual((await session.status()).interruptions, [{ kind: "unpublished-revision", version: "v1.0.1" }]);
  assert.deepEqual((await session.listRevisions()).map(({ version }) => version), ["v1.0.0"]);
  await assert.rejects(session.restoreRevision("v1.0.1"), { code: "revision-not-found" });
  assert.deepEqual(await session.restoreRevision("v1.0.0"), first);
  await writeFile(indexPath, after[2]);
  const interrupted = await snapshot(root);
  assert.deepEqual((await session.status()).interruptions, [
    { kind: "post-publication", version: "v1.0.1", statePending: true, draftPending: true },
  ]);
  assert.equal((await session.restoreRevision("v1.0.1")).version, "v1.0.1");
  await assert.rejects(session.commit({ summary: "重複させない" }), { code: "interrupted" });
  assert.deepEqual(await snapshot(root), interrupted);
  await writeFile(statePath, after[0]);
  assert.deepEqual((await session.status()).interruptions, [
    { kind: "post-publication", version: "v1.0.1", statePending: false, draftPending: true },
  ]);
  await writeFile(draft, after[1]);
  assert.deepEqual((await session.status()).interruptions, [
    { kind: "residue", paths: ["History/operation.json"] },
  ]);
});

test("保存直後のスナップショットを読み戻せなければ公開indexを変更しない", async (t) => {
  let htmlCalls = 0;
  const { history, session, edit, draft } = await fixture(t, () => {
    htmlCalls++;
    return { ok: true };
  });
  const indexPath = join(history, "index.json");
  const statePath = join(history, "state.json");
  const stagedFile = join(history, "v1.0.0", "0.md.gz");
  await session.start();
  await writeFile(join(edit, "spec.md"), document("guide"));
  const before = await Promise.all([readFile(indexPath), readFile(statePath), readFile(draft)]);
  const open = fs.open;
  let attemptedReadback = false;
  const mock = t.mock.method(fs, "open", (path: Parameters<typeof open>[0], flags: Parameters<typeof open>[1], mode?: number) => {
    if (path === stagedFile && typeof flags === "number") {
      attemptedReadback = true;
      throw new Error("テスト: スナップショットの読戻し失敗");
    }
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(session.commit({ summary: "公開しない", next: "更新しない" }), /スナップショットの読戻し失敗/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(attemptedReadback);
  assert.equal(htmlCalls, 0);
  assert.deepEqual(await Promise.all([readFile(indexPath), readFile(statePath), readFile(draft)]), before);
  assert.deepEqual(await session.listRevisions(), []);
  assert.deepEqual((await session.status()).interruptions, [{ kind: "unpublished-revision", version: "v1.0.0" }]);
});

test("改名中断では各ファイルと仮登録の進み具合を別々に示す", async (t) => {
  const { root, history, session, edit } = await fixture(t);
  const original = document("guide");
  const revised = document("manual");
  const child = document("side", "", "guide");
  const revisedChild = document("side", "", "manual");
  await writeFile(join(edit, "guide.md"), original);
  await writeFile(join(edit, "side.md"), child);
  await session.start();
  assert.equal((await session.commit({ summary: "記録" })).ok, true);
  await session.start();
  const state = await readFile(join(history, "state.json"), "utf8");
  const registered = JSON.parse(state);
  registered.state.pendingRenames = [{ oldId: "guide", newId: "manual" }];
  await writeFile(join(history, "operation.json"), JSON.stringify({
    kind: "rename",
    files: [
      { path: "guide.md", before: hash(original), after: hash(revised) },
      { path: "side.md", before: hash(child), after: hash(revisedChild) },
    ],
    state: { before: hash(state), after: hash(`${JSON.stringify(registered, null, 2)}\n`) },
  }));
  await writeFile(join(edit, "guide.md"), revised);
  const before = await snapshot(root);
  assert.deepEqual((await session.status()).interruptions, [{
    kind: "rename",
    files: [{ path: "guide.md", status: "written" }, { path: "side.md", status: "not-written" }],
    registration: "not-registered",
  }]);
  await assert.rejects(session.idMap({ oldId: "guide", newId: "manual" }), { code: "interrupted" });
  assert.deepEqual(await snapshot(root), before);
});

test("短縮IDは999を超えると桁を広げ、同じ版内で重複しない", async (t) => {
  const { session, edit } = await fixture(t);
  const headings = Array.from({ length: 999 }, (_, i) => `## [item-${i + 1}] 項目`).join("\n\n");
  await writeFile(join(edit, "spec.md"), document("guide", headings));
  await session.start();
  assert.equal((await session.commit({ summary: "千件のIDを記録" })).ok, true);
  const { ids } = await session.restoreRevision("v1.0.0");
  assert.equal(ids.length, 1000);
  const shortIds = new Set(ids.map(({ shortId }) => shortId));
  assert.equal(shortIds.size, ids.length);
  for (const id of ["S-001", "S-999", "S-1000"]) assert.ok(shortIds.has(id));
});

test("公開済みの圧縮本文がmanifestのSHA-256に合わない場合、復元や後続書込みを止める", async (t) => {
  const { session, history, edit } = await fixture(t);
  await session.start();
  await writeFile(join(edit, "spec.md"), document("guide"));
  assert.equal((await session.commit({ summary: "保護対象" })).ok, true);
  const { gzipSync } = await import("node:zlib");
  await writeFile(join(history, "v1.0.0", "0.md.gz"), gzipSync(document("guide", "変えた本文")));
  await assert.rejects(session.restoreRevision("v1.0.0"), /SHA-256/);
  assert.ok((await session.status()).interruptions.some(({ kind }) => kind === "indeterminate"));
  await assert.rejects(session.start(), (error) => error instanceof EditingError && error.code === "interrupted");
});

test("別プロセスの改名登録を直列化し、statusは順番待ちの登録も終わってから返す", { timeout: 5000 }, async (t) => {
  const entered = signal();
  const finished = signal();
  let holdHtml = false;
  const { root, session, edit } = await fixture(t, async () => {
    if (holdHtml) {
      entered.release();
      await finished.ready;
    }
    return { ok: true };
  });
  await writeFile(join(edit, "guide.md"), document("guide"));
  await writeFile(join(edit, "side.md"), document("side"));
  await session.start();
  assert.equal((await session.commit({ summary: "基準版" })).ok, true);
  await session.start();
  await writeFile(join(edit, "guide.md"), document("manual"));
  await writeFile(join(edit, "side.md"), document("appendix"));
  holdHtml = true;
  const generating = session.html();
  t.after(() => finished.release());
  await entered.ready;
  try {
    const first = childOperation(t, root, "id-map", "guide", "manual");
    const second = childOperation(t, root, "id-map", "side", "appendix");
    assert.deepEqual(await Promise.all([first.next(), second.next()]), [{ phase: "waiting" }, { phase: "waiting" }]);
    const status = childOperation(t, root, "status");
    assert.deepEqual(await status.next(), { phase: "waiting" });
    assert.deepEqual((await session.listRevisions()).map(({ version }) => version), ["v1.0.0"]);
    finished.release();
    assert.deepEqual(await first.next(), { phase: "result", result: { registered: { oldId: "guide", newId: "manual" } } });
    assert.deepEqual(await second.next(), { phase: "result", result: { registered: { oldId: "side", newId: "appendix" } } });
    const response = await status.next();
    assert.equal(response.phase, "result");
    assert.deepEqual(response.result.interruptions, []);
    assert.deepEqual(response.result.state.pendingRenames.sort((a: { oldId: string }, b: { oldId: string }) =>
      a.oldId.localeCompare(b.oldId)), [{ oldId: "guide", newId: "manual" }, { oldId: "side", newId: "appendix" }]);
  } finally {
    finished.release();
    await generating;
  }
});

test("保存プロセスが途中で終了すると、待っていた書込みは停止しstatusは中断を返す", { timeout: 5000 }, async (t) => {
  const { root, history, session, edit } = await fixture(t);
  await writeFile(join(edit, "guide.md"), document("guide"));
  await session.start();
  const committing = childOperation(t, root, "commit-hold");
  assert.deepEqual(await committing.next(), { phase: "staged" });
  const waiting = childOperation(t, root, "start");
  const status = childOperation(t, root, "status");
  assert.deepEqual(await waiting.next(), { phase: "waiting" });
  assert.deepEqual(await status.next(), { phase: "waiting" });
  const data = async () => (await snapshot(root)).filter(([path]) => !path.startsWith(`${join(history, ".docfolio-writers")}/`));
  const before = await data();
  assert.equal(committing.child.kill("SIGKILL"), true);
  assert.deepEqual(await committing.exited, [null, "SIGKILL"]);
  const error = await waiting.next();
  assert.equal(error.phase, "error");
  assert.equal(error.code, "interrupted");
  assert.match(error.message, /status.*手作業/);
  const response = await status.next();
  assert.equal(response.phase, "result");
  assert.deepEqual(response.result.interruptions, [{ kind: "unpublished-revision", version: "v1.0.0" }]);
  assert.deepEqual(await session.listRevisions(), []);
  assert.deepEqual(await data(), before);
  assert.ok((await readdir(history)).includes("v1.0.0"));
});

test("先行statusの読取りに阻まれた書込みも、後続statusより先に反映される", { timeout: 5000 }, async (t) => {
  const { root, history, session } = await fixture(t);
  await rm(join(history, ".docfolio-writers"), { recursive: true });
  const first = childOperation(t, root, "--auto-sync", "status-hold");
  assert.deepEqual(await first.next(), { phase: "reading" });
  const writer = childOperation(t, root, "--auto-sync", "start-hold");
  assert.deepEqual(await writer.next(), { phase: "waiting" });
  const later = childOperation(t, root, "--auto-sync", "status-watch");
  assert.deepEqual(await later.next(), { phase: "waiting" });
  first.child.send("continue");
  const original = await first.next();
  assert.equal(original.phase, "result");
  assert.equal(original.result.state.editingVersion, null);
  assert.deepEqual(await later.next(), { phase: "pending" });
  writer.child.send("continue");
  assert.equal((await writer.next()).phase, "result");
  const updated = await later.next();
  assert.equal(updated.phase, "result");
  assert.equal(updated.result.state.editingVersion, "v1.0.0");
  const before = await snapshot(root);
  assert.deepEqual(await session.status(), updated.result);
  assert.deepEqual(await snapshot(root), before);
});

test("単独htmlは通知ファイルなしで実行待ちを知らせ、statusは生成失敗での解放まで待つ", { timeout: 10_000 }, async (t) => {
  const { root, history, session, edit } = await fixture(t);
  await writeFile(join(edit, "guide.md"), document("guide"));
  const before = await snapshot(root);
  const entries = async () => (await readdir(history, { recursive: true })).sort();
  const initialEntries = await entries();
  const unchanged = async () => {
    assert.deepEqual(await entries(), initialEntries, "Historyに一時エントリーを作らない");
    assert.deepEqual(await snapshot(root), before);
  };

  await rm(join(history, ".docfolio-writers"), { recursive: true });
  const first = childOperation(t, root, "--auto-sync", "status-hold");
  assert.deepEqual(await first.next(), { phase: "reading" });
  const rendering = childOperation(t, root, "--auto-sync", "html-hold");
  assert.deepEqual(await rendering.next(), { phase: "waiting" });
  await unchanged();
  first.child.send("continue");
  const original = await first.next();
  assert.equal(original.phase, "result");
  await first.exited;
  // 最初のstatusは終了済み、htmlは待機地点で停止中。後続statusはhtml自身の通知を待つ。
  const later = childOperation(t, root, "--auto-sync", "status");
  assert.deepEqual(await later.next(), { phase: "waiting" });
  await unchanged();

  rendering.child.send("continue");
  assert.deepEqual(await rendering.next(), { phase: "generating" });
  const during = childOperation(t, root, "--auto-sync", "status");
  assert.deepEqual(await during.next(), { phase: "waiting" });
  await unchanged();

  rendering.child.send("continue");
  assert.deepEqual(await rendering.next(), {
    phase: "error", code: "html-failed", message: "テスト: 生成失敗", historyWrites: [],
  });
  for (const checking of [later, during]) {
    assert.deepEqual(await checking.next(), original);
  }
  await unchanged();

  await writeFile(join(history, "partial.tmp"), "中断残留");
  const interrupted = await snapshot(root);
  const a = childOperation(t, root, "html-probe");
  const rejected = await a.next();
  assert.equal(rejected.phase, "error", "中断時は生成器を呼ばない");
  assert.equal(rejected.code, "interrupted");
  assert.deepEqual(rejected.historyWrites, [], "中断検査より前にもHistoryにファイルを作らない");
  assert.deepEqual(await snapshot(root), interrupted);
  assert.deepEqual((await session.status()).interruptions, [{ kind: "residue", paths: ["History/partial.tmp"] }]);
});

test("同期ディレクトリを初回確認後に失うと、待機中の書込み・statusと読取り中のstatusは再作成せず停止する", { timeout: 5000 }, async (t) => {
  const { root, history } = await fixture(t);
  const directory = join(history, ".docfolio-writers");
  await rm(directory, { recursive: true });
  const reader = childOperation(t, root, "--auto-sync", "status-hold");
  assert.deepEqual(await reader.next(), { phase: "reading" });
  const writer = childOperation(t, root, "--auto-sync", "start-hold");
  const status = childOperation(t, root, "--auto-sync", "status-wait-hold");
  assert.deepEqual(await writer.next(), { phase: "waiting" });
  assert.deepEqual(await status.next(), { phase: "waiting" });

  // IPC通知で初回確認を通過したことを確認してから、待機通知も含めて別名に退避する。
  await rename(directory, join(root, "detached-writers"));
  const before = await snapshot(root);
  const expectNoWrites = async () => {
    await assert.rejects(lstat(directory), { code: "ENOENT" });
    assert.deepEqual(await snapshot(root), before);
  };
  writer.child.send("continue");
  const failure = await writer.next();
  assert.equal(failure.phase, "error");
  assert.equal(failure.code, "interrupted");
  await expectNoWrites();

  for (const child of [status, reader]) {
    child.child.send("continue");
    const response = await child.next();
    assert.equal(response.phase, "result");
    assert.equal(response.result.state, null);
    assert.equal(response.result.interruptions.length, 1);
    const [interruption] = response.result.interruptions;
    assert.equal(interruption.kind, "indeterminate");
    assert.match(interruption.reason, /History\/\.docfolio-writers\b/);
    await expectNoWrites();
  }
});

test("同期領域・ファイルの欠落と不正をstatusで診断し、自動修復しない", async (t) => {
  for (const [name, directory] of [[".docfolio-writers", true], [".docfolio-writer.sqlite", false]] as const) {
    await t.test(name, async (t) => {
      const { root, history, session } = await fixture(t);
      const path = join(history, name);
      await rm(path, directory ? { recursive: true } : undefined);
      async function expectIndeterminate() {
        const before = await snapshot(root);
        const status = await session.status();
        assert.equal(status.state, null);
        assert.equal(status.latestRevision, null);
        assert.equal(status.interruptions.length, 1);
        const interruption = status.interruptions[0];
        assert.equal(interruption.kind, "indeterminate");
        assert.ok(interruption.reason.includes(name));
        await assert.rejects(session.start(), (error) =>
          error instanceof EditingError && error.code === "interrupted" && /status.*手作業/.test(error.message));
        assert.deepEqual(await snapshot(root), before);
      }
      await expectIndeterminate();
      await writeFile(path, "不正な同期データ");
      await expectIndeterminate();
    });
  }
});

test("保存版から仕様と論点を取得し、短縮ID・出典・参照を揃えて設計判断を除く", async (t) => {
  const { root, session, edit } = await fixture(t);
  const guide = [
    "## 1. [guide-input] 入力",
    "[下位](spec:guide-fields) / [論点](questions:guide-limit) / `[例](decisions:guide-reason)`",
    "",
    "| 項目 | 参照 |",
    "| --- | --- |",
    "| 例 | [入れ子 **表示**](<spec:guide-fields>) [判断](decisions:guide-reason) |",
    "",
    "> [複数行の",
    "> 判断](decisions:guide-reason)",
    "",
    "### 1.1 [guide-fields] 下位入力",
    "下位の説明。",
    "",
    "## 2. [guide-open] 未決定事項",
    "### 2.1 [guide-limit] 上限",
    "- **判断が必要な内容**: 件数",
    "- **影響範囲**: [下位入力](spec:guide-fields)",
    "- **備考**: 保留",
    "",
    "## [guide-notes] 備考：設計判断",
    "### [guide-reason] 理由",
    "ここだけの判断。 [別の判断](decisions:extra-reason) [関連仕様](spec:guide-fields)",
  ].join("\n");
  await writeFile(join(edit, "guide.md"), document("guide", guide));
  await writeFile(join(edit, "extra.md"), document("extra", "## [extra-reason] 別の判断\n\n展開しない本文", "guide", "decision"));
  await session.start();
  assert.equal((await session.commit({ summary: "取得対象" })).ok, true);
  await session.start();
  await writeFile(join(edit, "guide.md"), document("guide", "未公開の変更"));
  const revision = "v1.0.0";
  const saved = await session.restoreRevision(revision);
  const short = (id: string) => saved.ids.find((entry) => entry.id === id)!.shortId;
  const before = await snapshot(root);

  const main = await session.read({ revision, id: "guide" });
  assert.deepEqual(main, await session.read({ revision, shortId: short("guide") }));
  assert.deepEqual(main.source, { version: revision, shortId: short("guide") });
  assert.match(main.markdown, /## 1\. 入力/);
  assert.ok(main.markdown.includes(`### 1.1 [${short("guide-fields")}] 下位入力`));
  assert.ok(main.markdown.includes(`[入れ子 **表示**](<spec:${short("guide-fields")}>)`));
  assert.ok(main.markdown.includes("`[例](decisions:guide-reason)`"));
  assert.doesNotMatch(main.markdown, /未公開|備考：設計判断|ここだけの判断|展開しない本文|複数行の|\[判断\]/);
  assert.ok(main.references.some(({ kind, target }) =>
    kind === "questions" && target.version === revision && target.shortId === short("guide-limit")));
  const item = await session.read({ revision, id: "guide-input" });
  assert.match(item.markdown, /下位の説明/);
  assert.doesNotMatch(item.markdown, /未決定事項|題名/);
  assert.ok((await session.read({ revision, id: "guide-input", format: "md" })).includes(`出典: ${revision} / ${short("guide-input")}`));
  for (const id of ["guide-reason", "extra"]) {
    const reason = await session.read({ revision, id });
    assert.deepEqual(reason, await session.read({ revision, shortId: short(id) }));
    assert.match(reason.markdown, id === "guide-reason" ? /ここだけの判断/ : /展開しない本文/);
    assert.doesNotMatch(reason.markdown, /decisions:/);
  }
  const questions = await session.questions({ revision });
  assert.deepEqual(questions, await session.questions({ revision, id: "guide" }));
  assert.deepEqual(questions, await session.questions({ revision, shortId: short("guide-limit") }));
  assert.deepEqual(questions.map(({ source, items }) => [source, items.map(({ label }) => label)]), [
    [{ version: revision, shortId: short("guide-limit") }, ["判断が必要な内容", "影響範囲", "備考"]],
  ]);
  assert.ok((await session.questions({ revision, format: "md" })).includes(`[下位入力](spec:${short("guide-fields")})`));
  assert.deepEqual(await session.questions({ revision, id: "guide-input" }), []);
  await assert.rejects(session.read({ revision, id: "guide-notes" }), /個別の記録.*主ID/);
  await assert.rejects(session.read({ revision }), { name: "SpecQueryError", argument: "id/shortId" });
  await assert.rejects(session.read({ revision: "v1.0.1", id: "guide" }), { argument: "revision" });
  await assert.rejects(session.questions({ revision, id: "private-name" }), (error) =>
    error instanceof SpecQueryError && error.argument === "id" && !error.message.includes("private-name"));
  assert.deepEqual(await snapshot(root), before);
});

test("版比較は改名・配置・子項目の変更を区別し、設計判断は直接指定時だけ返す", async (t) => {
  const { root, session, edit } = await fixture(t);
  const plan = (text: string, rationale: string) => [
    "## [task-parent] 親",
    "親の本文。",
    "### [task-child] 子",
    text,
    "## [task-notes] 備考：設計判断",
    "### [task-choice] 記録",
    rationale,
  ].join("\n\n");
  const task = join(edit, "task.md");
  const moved = join(edit, "moved.md");
  const decision = join(edit, "record.md");
  await writeFile(task, document("task", plan("変更前", "理由A")));
  await writeFile(join(edit, "ref.md"), document("ref", "[参照](spec:task-child)"));
  await writeFile(decision, document("record", "## [record-body] 記録\n\n判断A", undefined, "decision"));
  await session.start();
  assert.equal((await session.commit({ summary: "変更前" })).ok, true);
  const from = "v1.0.0";
  const before = await session.restoreRevision(from);
  const short = (id: string) => before.ids.find((entry) => entry.id === id)!.shortId;
  await session.start();
  await writeFile(task, document("task", plan("変更後", "理由B")));
  await writeFile(decision, document("record", "## [record-body] 記録\n\n判断B", undefined, "decision"));
  await session.idRename([{ oldId: "task-child", newId: "task-step" }]);
  assert.equal((await session.commit({ summary: "変更後" })).ok, true);
  const to = "v1.0.1";
  const after = await session.restoreRevision(to);
  const snapshotBefore = await snapshot(root);
  const result = await session.view({ from, to });
  const [main, parent, child] = result.changes;
  assert.deepEqual(result.changes.map(({ after }) => after?.source.shortId),
    ["task", "task-parent", "task-child"].map(short));
  for (const context of [main, parent]) {
    assert.equal(context.kind, "context");
    assert.equal(context.childChanged, true);
    assert.equal(context.reviewCandidate, false);
    assert.equal(context.after?.markdown, undefined);
  }
  assert.equal(child.renamed, true);
  assert.equal(child.reviewCandidate, true);
  assert.match(child.before?.markdown ?? "", /変更前/);
  assert.match(child.after?.markdown ?? "", /変更後/);
  assert.doesNotMatch(JSON.stringify(result), /task-child|task-step|task-choice|理由[AB]/);
  const raw = compareRevisions(before, after);
  assert.ok(raw.changes.some((change) => change.before?.id === "task-child" && change.after?.id === "task-step"));
  assert.ok(raw.changes.some((change) => change.after?.id === "task-choice" && change.after.markdown?.includes("理由B")));
  const current = compareRevisions(after, {
    version: "編集中",
    ids: after.ids,
    documents: [...after.documents, { path: "new.md", text: document("new-doc", "## [new-item] 項目\n\n新規の本文") }],
  });
  assert.deepEqual(current.changes.map(({ kind, after }) => [kind, after?.id, after?.shortId]), [
    ["added", "new-doc", undefined], ["added", "new-item", undefined],
  ]);
  assert.throws(() => compareRevisions(after, {
    version: "編集中", ids: [], documents: [{ path: "bad.md", text: "---\nid: invalid\nkind: feature\n---\n見出しなし" }],
  }), /bad\.md:1/);
  for (const selection of [{ id: "task-child" }, { id: "task-step" },
    { fromShortId: short("task-child") }, { toShortId: short("task-child") }]) {
    assert.deepEqual((await session.view({ from, to, ...selection })).changes, [child]);
  }
  const direct = await session.view({ from, to, id: "task-choice", format: "md" });
  assert.match(direct, /理由A[\s\S]+理由B/);
  assert.ok(direct.includes(`出典: ${from} / ${short("task-choice")}`));
  const decisionRange = await session.view({ from, to, fromShortId: short("record") });
  assert.deepEqual(decisionRange.changes.map(({ kind }) => kind), ["context", "modified"]);
  assert.match(decisionRange.changes[1].after?.markdown ?? "", /判断B/);
  await assert.rejects(session.view({ from, to, toShortId: short("task-notes") }), /個別の記録.*主ID/);
  await assert.rejects(session.view({ from, to, id: "task", fromShortId: short("task") }), { name: "SpecQueryError" });
  await assert.rejects(session.view({ from, to: "v1.0.2" }), { argument: "to" });
  assert.deepEqual(await snapshot(root), snapshotBefore);

  await session.start();
  await rename(task, moved);
  assert.equal((await session.commit({ summary: "配置だけ変更" })).ok, true);
  const placement = await session.view({ from: to, to: "v1.0.2", id: "task-step" });
  assert.deepEqual(placement.changes.map(({ before, after, pathChanged, reviewCandidate }) =>
    [before?.path, after?.path, pathChanged, reviewCandidate]), [["task.md", "moved.md", true, false]]);
});

test("廃止後に再利用された正式IDは削除と追加になり、比較側の短縮IDを代用しない", async (t) => {
  const { session, edit } = await fixture(t);
  const path = join(edit, "reuse.md");
  const pointer = join(edit, "pointer.md");
  const link = document("pointer", "[参照](spec:reused)");
  await session.start();
  await writeFile(path, document("reused"));
  await writeFile(pointer, link);
  assert.equal((await session.commit({ summary: "初版" })).ok, true);
  await session.start();
  await rm(path);
  await writeFile(pointer, document("pointer"));
  assert.equal((await session.commit({ summary: "廃止" })).ok, true);
  await session.start();
  await writeFile(path, document("reused"));
  await writeFile(pointer, link);
  assert.equal((await session.commit({ summary: "再使用" })).ok, true);
  const range = { from: "v1.0.0", to: "v1.0.2" };
  const { changes } = await session.view({ ...range, id: "reused" });
  assert.deepEqual((await session.view(range)).changes, changes, "参照元は同じ本文なのでレビュー対象外");
  const [deleted, added] = changes;
  assert.deepEqual(changes.map(({ kind }) => kind), ["deleted", "added"]);
  const deletedId = deleted.before!.source.shortId;
  const addedId = added.after!.source.shortId;
  assert.notEqual(deletedId, addedId);
  assert.deepEqual((await session.view({ ...range, fromShortId: deletedId })).changes, [deleted]);
  assert.deepEqual((await session.view({ ...range, toShortId: addedId })).changes, [added]);
  await assert.rejects(session.view({ ...range, fromShortId: addedId }), { argument: "fromShortId" });
});

test("版比較は所属先の改名で表示本文が同じでも仕様自身の変更を残す", async (t) => {
  const { session, edit } = await fixture(t);
  const from = "v1.0.0";
  const to = "v1.0.1";
  const id = "member-spec";
  await session.start();
  await writeFile(join(edit, "group.md"), document("old-group"));
  await writeFile(join(edit, "member.md"), document(id, "所属する機能の本文。", "old-group"));
  assert.equal((await session.commit({ summary: "初版" })).ok, true);
  await session.start();
  await session.idRename([{ oldId: "old-group", newId: "new-group" }]);
  assert.equal((await session.commit({ summary: "所属先を改名" })).ok, true);

  const before = await session.restoreRevision(from);
  const after = await session.restoreRevision(to);
  assert.match(before.documents.find(({ path }) => path === "member.md")!.text, /^parent_id: old-group$/m);
  assert.match(after.documents.find(({ path }) => path === "member.md")!.text, /^parent_id: new-group$/m);
  assert.equal(before.ids.find(({ id }) => id === "old-group")!.shortId,
    after.ids.find(({ id }) => id === "new-group")!.shortId);
  const shortId = before.ids.find((entry) => entry.id === id)!.shortId;
  const result = await session.view({ from, to, id });
  assert.equal(result.changes.length, 1);
  const [change] = result.changes;
  assert.deepEqual([change.kind, change.reviewCandidate, change.renamed, change.pathChanged, change.childChanged],
    ["modified", true, false, false, false]);
  assert.deepEqual(change.before?.source, { version: from, shortId });
  assert.deepEqual(change.after?.source, { version: to, shortId });
  assert.match(change.before?.markdown ?? "", /所属する機能の本文。/);
  assert.equal(change.before?.markdown, change.after?.markdown);
  const md = await session.view({ from, to, id, format: "md" });
  assert.match(md, /^## 変更・レビュー候補$/m);
  for (const [label, part] of [["変更前", change.before!], ["変更後", change.after!]] as const) {
    assert.ok(md.includes(`${label}: 出典: ${part.source.version} / ${part.source.shortId}`));
  }
  assert.equal(md.match(/所属する機能の本文。/g)?.length, 2);
  for (const output of [JSON.stringify(result), md]) {
    assert.doesNotMatch(output, /old-group|new-group|member-spec/);
  }
});

test("版比較は再利用IDの設計判断の直接指定を比較側ごとに判定し、原文では両側の判断を保つ", async (t) => {
  const { session, edit } = await fixture(t);
  const path = join(edit, "shared.md");
  const id = "shared-spec";
  const decisionText = "独立文書の判断本文。";
  const featureText = "通常仕様の公開本文。";
  const noteText = "通常仕様の備考本文。";
  await session.start();
  await writeFile(path, document(id, `## [standalone-record] 独立した判断\n\n${decisionText}`, undefined, "decision"));
  assert.equal((await session.commit({ summary: "判断文書を保存" })).ok, true);
  await session.start();
  await rm(path);
  assert.equal((await session.commit({ summary: "判断文書を廃止" })).ok, true);
  await session.start();
  await writeFile(path, document(id, [
    featureText, "## [feature-notes] 備考：設計判断", "### [feature-record] 通常仕様内の判断", noteText,
  ].join("\n\n")));
  assert.equal((await session.commit({ summary: "別の仕様として正式IDを再利用" })).ok, true);

  const decision = await session.restoreRevision("v1.0.0");
  const feature = await session.restoreRevision("v1.0.2");
  const decisionId = decision.ids.find((entry) => entry.id === id)!.shortId;
  const featureId = feature.ids.find((entry) => entry.id === id)!.shortId;
  const recordId = decision.ids.find(({ id }) => id === "standalone-record")!.shortId;
  assert.notEqual(decisionId, featureId);
  const raw = compareRevisions(decision, feature, { id });
  assert.ok(raw.changes.some(({ before }) => before?.id === "standalone-record" && before.markdown?.includes(decisionText)));
  assert.ok(raw.changes.some(({ after }) => after?.id === "feature-notes"));
  assert.ok(raw.changes.some(({ after }) => after?.id === "feature-record" && after.markdown?.includes(noteText)));

  for (const forward of [true, false]) {
    const [from, to] = forward ? [decision.version, feature.version] : [feature.version, decision.version];
    const selection = { from, to, id };
    const result = await session.view(selection);
    const expected = [
      [forward ? "deleted" : "added", decision.version, decisionId, undefined],
      [forward ? "deleted" : "added", decision.version, recordId, decisionText],
      [forward ? "added" : "deleted", feature.version, featureId, featureText],
    ] as const;
    const md = await session.view({ ...selection, format: "md" });
    const rows = md.split(/^## (?=(?:追加|削除)・)/m).slice(1);
    assert.equal(result.changes.length, expected.length);
    assert.equal(rows.length, expected.length);
    for (const [kind, version, shortId, text] of expected) {
      const deleted = kind === "deleted";
      const change = result.changes.find(({ before, after }) =>
        (deleted ? before : after)?.source.shortId === shortId);
      assert.ok(change, `${version} / ${shortId} の差分`);
      const part = deleted ? change.before : change.after;
      assert.deepEqual(part?.source, { version, shortId });
      assert.equal(deleted ? change.after : change.before, undefined);
      assert.equal(change.kind, kind);
      assert.equal(change.reviewCandidate, true);
      assert.equal(change.childChanged, shortId === decisionId);
      const source = `${deleted ? "変更前" : "変更後"}: 出典: ${version} / ${shortId}`;
      const row = rows.find((row) => row.includes(`${source}\n`));
      assert.ok(row, source);
      assert.equal(row.split("\n")[0],
        `${deleted ? "削除" : "追加"}${shortId === decisionId ? "・子項目に変更あり" : ""}・レビュー候補`);
      if (text) {
        assert.ok(part?.markdown?.includes(text));
        assert.ok(row.includes(text));
      }
    }
    for (const output of [JSON.stringify(result), md]) {
      assert.doesNotMatch(output, /shared-spec|standalone-record|feature-notes|feature-record|備考：設計判断|通常仕様内の判断|通常仕様の備考本文/);
    }
  }
});

test("版比較は同一短縮IDでも通常文書の指定から判断領域を開かず、判断の明示指定は照合する", async (t) => {
  const { session, edit } = await fixture(t);
  const path = join(edit, "scope.md");
  const mainId = "scope-doc";
  const itemId = "scope-item";
  const decisionHeading = "移行後の判断記録";
  const decisionText = "移行後の判断本文。";
  const updatedText = "更新した判断本文。";
  const decisionBody = (text: string) => `判断文書の本文。\n\n## [${itemId}] ${decisionHeading}\n\n${text}`;
  await session.start();
  await writeFile(path, document(mainId, `通常文書の本文。\n\n## [${itemId}] 備考：設計判断`));
  assert.equal((await session.commit({ summary: "通常文書を保存" })).ok, true);
  await session.start();
  await writeFile(path, document(mainId, decisionBody(decisionText), undefined, "decision"));
  assert.equal((await session.commit({ summary: "同じIDで判断文書に移行" })).ok, true);
  await session.start();
  await writeFile(path, document(mainId, decisionBody(updatedText), undefined, "decision"));
  assert.equal((await session.commit({ summary: "判断を更新" })).ok, true);

  const feature = await session.restoreRevision("v1.0.0");
  const decision = await session.restoreRevision("v1.0.1");
  const updated = await session.restoreRevision("v1.0.2");
  const short = (revision: typeof feature, id: string) => revision.ids.find((entry) => entry.id === id)!.shortId;
  const main = short(feature, mainId);
  const item = short(feature, itemId);
  for (const revision of [decision, updated]) {
    assert.equal(short(revision, mainId), main);
    assert.equal(short(revision, itemId), item);
  }

  for (const forward of [true, false]) {
    const [from, to] = forward ? [feature.version, decision.version] : [decision.version, feature.version];
    const normal = { from, to, ...(forward ? { fromShortId: main } : { toShortId: main }) };
    const direct = { from, to, ...(forward ? { toShortId: main } : { fromShortId: main }) };
    const json = await session.view({ ...normal, format: "json" });
    assert.equal(json.changes.length, 1);
    assert.deepEqual(json.changes[0].before?.source, { version: from, shortId: main });
    assert.deepEqual(json.changes[0].after?.source, { version: to, shortId: main });
    const md = await session.view({ ...normal, format: "md" });
    for (const output of [JSON.stringify(json), md]) {
      assert.match(output, /通常文書の本文。/);
      assert.match(output, /判断文書の本文。/);
      assert.doesNotMatch(output, /備考：設計判断|移行後の判断記録|移行後の判断本文/);
    }

    const kind = forward ? "added" : "deleted";
    const decisionPart = forward ? "after" : "before";
    const result = await session.view(direct);
    const record = result.changes.find((row) => row[decisionPart]?.source.shortId === item);
    assert.equal(record?.kind, kind);
    assert.deepEqual(record[decisionPart]?.source, { version: decision.version, shortId: item });
    assert.match(record[decisionPart]?.heading ?? "", /移行後の判断記録/);
    assert.match(record[decisionPart]?.markdown ?? "", /移行後の判断本文。/);
    const directMd = await session.view({ ...direct, format: "md" });
    assert.match(directMd, /移行後の判断記録[\s\S]*移行後の判断本文。/);
    assert.ok(directMd.includes(`出典: ${decision.version} / ${item}`));
    assert.doesNotMatch(directMd, /備考：設計判断/);

    // 同じ項目を個別に指定したとき、照合で補った備考節はエラーにせず除外する。
    const recordOnly = { from, to, ...(forward ? { toShortId: item } : { fromShortId: item }) };
    assert.deepEqual((await session.view(recordOnly)).changes, [record]);
    const remarks = { from, to, ...(forward ? { fromShortId: item } : { toShortId: item }) };
    await assert.rejects(session.view(remarks), { name: "SpecQueryError", message: /備考の節は対象外/ });
  }

  const update = { from: decision.version, to: updated.version, fromShortId: main };
  const result = await session.view(update);
  const recordChanges = result.changes.filter(({ before, after }) =>
    before?.source.shortId === item || after?.source.shortId === item);
  assert.deepEqual(recordChanges.map(({ kind, before, after }) => [kind, before?.source, after?.source]), [
    ["modified", { version: decision.version, shortId: item }, { version: updated.version, shortId: item }],
  ]);
  assert.match(recordChanges[0].before?.markdown ?? "", /移行後の判断本文。/);
  assert.match(recordChanges[0].after?.markdown ?? "", /更新した判断本文。/);
  const md = await session.view({ ...update, format: "md" });
  assert.match(md, /^## 変更・レビュー候補$/m);
  assert.doesNotMatch(md, /^## (?:追加|削除)(?:・|$)/m);
  assert.match(md, /移行後の判断本文。[\s\S]*更新した判断本文。/);
});
