import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { lstat, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { runCommand } from "../dist/commands.js";
import type { HtmlContent } from "../dist/html-content.js";
import { document, files, publish, scratch, workspace } from "./fixtures/html-workspace.ts";

const sourceDirs = ["Edit", "History", "Draft"];

function data(page: string) {
  const embedded = /<script type="application\/json" id="docfolio-data">([^<]+)<\/script>/.exec(page);
  assert.ok(embedded, "文書データは独立して解析できるJSONであること");
  return JSON.parse(embedded[1]) as HtmlContent;
}

function side(page: string, version: string) {
  const result = data(page).sides.find((item) => item.version === version);
  assert.ok(result, `${version} の本文がない`);
  return result;
}

test("未公開でも生成し、数式とコードを区別して、描画資材と安全な本文表現を同梱する", async (t) => {
  const root = await scratch(t);
  const { projectId, session, edit, html } = await workspace(root);
  await writeFile(join(edit, "guide.md"), document("guide", "手引き", [
    "インライン $x+1$、コード `$code$`。",
    "", "$$", "x^2", "$$",
    "", "```text", "$$literal$$", "```",
    "", "```mermaid", "graph TD", "  A[開始] --> B[終了]", "```",
    "", "<mark>無害なHTML見本</mark>",
    "", "[欠落](spec:missing)",
    "", "## [notes] 備考：設計判断", "### [decision] 判断", "設計記録本文",
  ].join("\n")));
  const before = await files(root, sourceDirs);
  await session.html();
  const page = await readFile(html, "utf8");
  assert.deepEqual(await files(root, sourceDirs), before);
  assert.deepEqual(data(page).revisions, []);
  assert.equal(data(page).latest, undefined);
  assert.equal(data(page).projectId, projectId);
  const [doc] = side(page, "current").documents;
  assert.ok(doc.sections.length > 0 && doc.sections.every(({ shortId }) => shortId === undefined));
  assert.equal([...doc.html.matchAll(/class="katex"/g)].length, 2);
  assert.match(doc.html, /class="katex-display"/);
  assert.match(doc.html, /<code>\$code\$<\/code>/);
  assert.match(doc.html, /<code[^>]*>\$\$literal\$\$\n<\/code>/);
  assert.match(doc.html, /data-mermaid[\s\S]*A\[開始\] --&gt; B\[終了\]/);
  assert.match(doc.html, /&lt;mark&gt;無害なHTML見本&lt;\/mark&gt;/);
  assert.doesNotMatch(doc.html, /<mark>/);
  assert.match(doc.html, /data-ref="missing"[^>]+class="broken"/);
  assert.match(doc.html, /設計記録本文/);
  assert.match(page, /@font-face\s*{[^}]*data:font\//);
  assert.match(page, /Content-Security-Policy[^>]*script-src 'sha256-/);
  assert.doesNotMatch(page, /<(?:script|link)\b[^>]*(?:src|href)="https?:/i);
});

test("公開後に全版を出力し、現編集の移動・仮改名・未採番・廃止を過去版と区別する", async (t) => {
  const root = await scratch(t);
  const { session, edit, html } = await workspace(root);
  const guide = join(edit, "guide.md");
  const retired = join(edit, "retired.md");
  await session.start();
  await writeFile(guide, document("guide", "版一", "## [item] 項目\n\n最初の本文"));
  await writeFile(retired, document("retired", "廃止する文書"));
  const first = await publish(session, "初版");
  assert.equal(data(await readFile(html, "utf8")).latest, first, "commitの公開後に生成される");
  await session.start();
  await rm(retired);
  await writeFile(guide, document("guide", "版二", "## [item] 項目\n\n二番目の本文"));
  const second = await publish(session, "廃止");
  const stored = await session.restoreRevision(second);
  await session.start();
  await session.idRename([{ oldId: "item", newId: "renamed" }]);
  const moved = join(edit, "moved.md");
  await rename(guide, moved);
  await writeFile(moved, document("guide", "編集中", "## [renamed] 新しい名前\n\n## [fresh] 未採番"));
  await writeFile(retired, document("retired", "同名の新しい文書"));
  const before = await files(root, sourceDirs);
  await session.html();
  assert.deepEqual(await files(root, sourceDirs), before);
  const page = await readFile(html, "utf8");
  assert.deepEqual(data(page).revisions, [first, second]);
  assert.equal(data(page).latest, second);
  for (const [version, title, body] of [[first, "版一", "最初の本文"], [second, "版二", "二番目の本文"]]) {
    const docs = side(page, version).documents;
    assert.equal(docs.some(({ path }) => path === "retired.md"), version === first);
    const saved = docs.find(({ path }) => path === "guide.md");
    assert.equal(saved?.title, title);
    assert.ok(saved.html.includes(body));
    for (const { id, shortId } of (await session.restoreRevision(version)).ids) {
      assert.equal(docs.flatMap(({ sections }) => sections).find((section) => section.id === id)?.shortId, shortId);
    }
  }
  const current = side(page, "current").documents;
  const shortId = (id: string) => current.flatMap((doc) => doc.sections).find((s) => s.id === id)?.shortId;
  assert.ok(current.some(({ path, title }) => path === "moved.md" && title === "編集中"));
  assert.equal(shortId("renamed"), stored.ids.find(({ id }) => id === "item")?.shortId);
  assert.deepEqual(current.flatMap((doc) => doc.sections).filter((s) => !s.shortId).map((s) => s.id).sort(), ["fresh", "retired"]);
  const comparison = data(page).comparisons.find(({ from, to }) => from === second && to === "current");
  assert.ok(comparison?.changes.some(({ before, after, renamed, pathChanged }) =>
    before === "item" && after === "renamed" && renamed && pathChanged));
});

test("重複診断とHTML置換の失敗では従来のHTML・資材を保ち、公開済み版はhtmlだけで再試行できる", async (t) => {
  const root = await scratch(t);
  const { session, edit, html } = await workspace(root);
  await session.start();
  const guide = join(edit, "guide.md");
  await writeFile(guide, document("guide", "初版", "$x^2$"));
  const first = await publish(session, "初版");
  await writeFile(join(root, "Html", "existing-asset.txt"), "既存の別資材");
  const output = await files(root, ["Html"]);
  const htmlEntries = await readdir(join(root, "Html"));
  const assertOutputUnchanged = async () => {
    assert.deepEqual(await readdir(join(root, "Html")), htmlEntries);
    assert.deepEqual(await files(root, ["Html"]), output);
  };
  await session.start();
  const duplicate = join(edit, "duplicate.md");
  await writeFile(duplicate, document("guide", "重複"));
  const invalid = await files(root, sourceDirs);
  await assert.rejects(session.html(), { code: "html-failed", message: /現在の編集内容.*guide/ });
  assert.deepEqual(await files(root, sourceDirs), invalid);
  await assertOutputUnchanged();

  await rm(duplicate);
  await writeFile(guide, document("guide", "次の版", "$y^2$"));
  const before = await files(root, sourceDirs);
  // 権限や実行ユーザーに依存せず、最終公開先への書込みだけを失敗させる。
  let attempts = 0;
  const originalRename = fs.rename;
  const mock = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (args[1] === html) {
      attempts++;
      throw new Error("テスト: HTMLの置換失敗");
    }
    return originalRename(...args);
  });
  syncBuiltinESMExports();
  let second: string;
  try {
    await assert.rejects(session.html(), { code: "html-failed", message: /HTMLの置換失敗/ });
    assert.deepEqual(await files(root, sourceDirs), before);
    await assertOutputUnchanged();
    const result = await session.commit({ summary: "HTMLだけ失敗する公開" });
    assert.ok(!result.ok && result.kind === "published");
    assert.deepEqual([result.failed, result.retry], ["html", "html"]);
    assert.match(result.reason, /HTMLの置換失敗/);
    second = result.revision.version;
    assert.equal(attempts, 2);
    assert.deepEqual((await session.listRevisions()).map(({ version }) => version), [first, second]);
    await assertOutputUnchanged();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  const published = await files(root, sourceDirs);
  await session.html();
  assert.equal(data(await readFile(html, "utf8")).latest, second);
  assert.deepEqual(await files(root, sourceDirs), published);
});

async function loseSyncDuringPublication(t: TestContext, root: string, command: "commit" | "html",
  entry: string, boundary: "before" | "after" | "read-failure") {
  const arrivals = join(root, "History", ".docfolio-writers");
  // CLI・MCP共通のコマンド経路で初回だけ補完させる。競合相手や待機時間は使わない。
  await rm(arrivals, { recursive: true });
  let removed = false;
  const removeArrivals = async () => {
    await rm(arrivals, { recursive: true });
    removed = true;
  };
  const open = fs.open;
  const openMock = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    // ロック取得後、一時ファイルを書き終えてから既存の公開先を再読取りする地点。
    if (boundary !== "after" && !removed && args[0] === entry &&
        (await readdir(dirname(entry))).some((name) => name.endsWith(".tmp"))) {
      await removeArrivals();
      if (boundary === "read-failure") throw new Error("テスト: 既存HTMLの読取り失敗");
    }
    return open(...args);
  });
  const originalRename = fs.rename;
  const renameMock = t.mock.method(fs, "rename", async (...args: Parameters<typeof originalRename>) => {
    await originalRename(...args);
    if (boundary === "after" && args[1] === entry) await removeArrivals();
  });
  syncBuiltinESMExports();
  let result: Awaited<ReturnType<typeof runCommand>>;
  try {
    result = await runCommand(command, command === "commit" ? { summary: "次版", next: "次回メモ" } : {},
      { projectRoot: root, documentsRoot: async () => root });
  } finally {
    openMock.mock.restore();
    renameMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(removed, "ロック取得後の指定境界で補完済みの同期領域を消失させる");
  await assert.rejects(lstat(arrivals), { code: "ENOENT" }, "同じ実行中に同期領域を再作成しない");
  assert.equal(result.ok, false, JSON.stringify(result.value));
  return result.value as {
    reason: string; code?: string; interruptions?: readonly { kind: string; reason: string }[];
    completed?: string; revision?: { version: string; summary: string };
  };
}

test("commit: ロック取得後に同期領域を失ったとき、履歴indexの公開前後を区別する", async (t) => {
  for (const boundary of ["before", "after"] as const) {
    await t.test(boundary === "before" ? "index公開直前" : "index公開直後", async (t) => {
      const root = await scratch(t);
      const { session, edit } = await workspace(root);
      const guide = join(edit, "guide.md");
      const original = document("guide", "初版");
      const updated = document("guide", "次版");
      await session.start();
      await writeFile(guide, original);
      const first = await publish(session, "初版");
      const { editingVersion } = await session.start();
      await writeFile(guide, updated);
      const index = join(root, "History", "index.json");
      const beforeIndex = await readFile(index);
      const unchangedDirs = ["Edit", "Draft", "Html", join("History", first)];
      const before = await files(root, unchangedDirs);
      const state = join(root, "History", "state.json");
      const beforeState = await readFile(state);

      const failure = await loseSyncDuringPublication(t, root, "commit", index, boundary);
      if (boundary === "before") {
        assert.equal(failure.code, "interrupted");
        assert.equal(failure.completed, undefined);
        assert.match(failure.interruptions?.find(({ kind }) => kind === "indeterminate")?.reason ?? "",
          /History\/\.docfolio-writers\b/);
        assert.deepEqual(await readFile(index), beforeIndex);
        assert.deepEqual((await session.listRevisions()).map(({ version }) => version), [first]);
      } else {
        assert.partialDeepStrictEqual(failure, {
          completed: "publication", kind: "published", failed: "post-publication", retry: "status",
          revision: { version: editingVersion, summary: "次版" },
        });
        assert.match(failure.reason, /History\/\.docfolio-writers\b/);
        const revisions = await session.listRevisions();
        assert.deepEqual(revisions.map(({ version }) => version), [first, editingVersion]);
        assert.deepEqual(revisions.at(-1), failure.revision);
        assert.deepEqual((await session.restoreRevision(editingVersion)).documents, [{ path: "guide.md", text: updated }]);
      }
      assert.deepEqual(await readFile(state), beforeState, "消失後に管理状態を書き換えない");
      assert.deepEqual(await files(root, unchangedDirs), before, "既存保存版・編集内容・Draft・HTMLを保持する");
    });
  }
});

test("html: ロック取得後に同期領域を失ったとき、既存HTMLの保持と公開済みの報告を区別する", async (t) => {
  for (const [boundary, label] of [
    ["before", "HTML公開直前"], ["read-failure", "公開前の読取り失敗と同時"], ["after", "HTML公開直後"],
  ] as const) {
    await t.test(label, async (t) => {
      const root = await scratch(t);
      const { session, edit, html } = await workspace(root);
      const guide = join(edit, "guide.md");
      await writeFile(guide, document("guide", "既存の題名"));
      await session.html();
      const asset = join(root, "Html", "existing-asset.txt");
      await writeFile(asset, "既存の別資材");
      const originalAsset = await readFile(asset);
      const originalPage = await readFile(html);
      await writeFile(guide, document("guide", "今回生成する題名"));
      const before = await files(root, sourceDirs);

      const failure = await loseSyncDuringPublication(t, root, "html", html, boundary);
      assert.equal(failure.code, "interrupted");
      assert.match(failure.interruptions?.find(({ kind }) => kind === "indeterminate")?.reason ?? "",
        /History\/\.docfolio-writers\b/);
      if (boundary === "after") {
        assert.match(failure.reason, /HTML\s*は公開済み/);
        assert.equal(side(await readFile(html, "utf8"), "current").documents[0].title, "今回生成する題名");
      } else {
        assert.doesNotMatch(failure.reason, /HTML\s*は公開済み/);
        assert.deepEqual(await readFile(html), originalPage);
      }
      assert.deepEqual(await readFile(asset), originalAsset);
      assert.deepEqual((await readdir(dirname(html))).sort(), ["existing-asset.txt", "index.html"]);
      assert.deepEqual(await files(root, sourceDirs), before);
    });
  }
});
