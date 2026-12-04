import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { cli, cliJson, connectMcp, scratch, sharedCommands, snapshot, toolName } from "./fixtures/entrypoints.ts";

const queryCommands = ["read", "questions", "view"];
const revision = "v1.0.0";
const fromTo = ["--from", revision, "--to", revision];
const doc = (id: string, title: string) => `---\nid: ${id}\nkind: feature\n---\n# ${title}\n`;

test("CLI 15コマンド: 不明・欠落・排他・改名ペア・形式違反を処理前に拒否する", { timeout: 90_000 }, async (t) => {
  const root = await scratch(t);
  cliJson(root, ["init", "--documents-path", "Docs"]);
  cliJson(root, ["start"]);
  await writeFile(join(root, "Docs/Edit/guide.md"), doc("guide", "手引き"));
  cliJson(root, ["commit", "--summary", "検証用の公開版"]);
  cliJson(root, ["start"]);
  await writeFile(join(root, "Docs/Edit/guide.md"), doc("guide", "編集中の手引き"));
  const before = await snapshot(root);

  for (const command of ["init", ...sharedCommands, "export-skill"]) {
    assert.match(cliJson(root, [command, "--unexpected"], 1).reason, /未知の引数.*--unexpected/);
    if (!queryCommands.includes(command)) {
      const required: Record<string, string[]> = {
        "id-rename": ["--from", "guide", "--to", "guide-new"],
        "id-map": ["--from", "guide", "--to", "guide-new"],
        "export-skill": ["--output", "skill"],
      };
      assert.match(cli(root, [command, ...(required[command] ?? []), "--format", "md"], 1).stderr, /--format.*json/);
    }
  }
  const invalid = [
    ["no-such-command"], ["init", "--documents-path"], ["commit", "--summary"], ["commit", "--next"],
    ["format", "--check", "false"], ["export-skill"], ["export-skill", "--output"],
    ["id-rename"], ["id-rename", "--to", "new", "--from", "guide"],
    ["id-rename", "--from", "guide", "--from", "other", "--to", "new"],
    ["id-rename", "--from", "guide", "--to", "new", "--from", "other", "--to"],
    ["id-map", "--from", "guide"], ["id-map", "--to", "new"],
    ["id-map", "--from", "guide", "--to", "new", "--from", "other", "--to", "another"],
    ["read", "--id", "guide"], ["read", "--revision", revision],
    ["read", "--revision", revision, "--id", "guide", "--short-id", "S-001"],
    ["questions"], ["questions", "--revision", revision, "--id", "guide", "--short-id", "S-001"],
    ["view", "--from", revision], ["view", "--to", revision],
    ["view", ...fromTo, "--id", "guide", "--from-short-id", "S-001"],
    ["view", ...fromTo, "--id", "guide", "--to-short-id", "S-001"],
    ["view", ...fromTo, "--from-short-id", "S-001", "--to-short-id", "S-001"],
  ];
  for (const args of invalid) cliJson(root, args, 1);
  // 次のオプションを本文として飲み込まず、未知のオプションも処理前に拒否する。
  assert.match(cliJson(root, ["commit", "--next", "--summary", "検証用"], 1).reason, /--next.*値/);
  assert.match(cliJson(root, ["commit", "--summary", "検証用", "--next", "-- 注記", "--unexpected"], 1).reason, /未知の引数.*--unexpected/);
  for (const [command, args] of [
    ["read", ["--revision", revision, "--id", "guide"]],
    ["questions", ["--revision", revision]],
    ["view", fromTo],
  ] as const) {
    assert.match(cli(root, [command, ...args, "--format", "yaml"], 1).stderr, /--format.*json.*md/);
  }
  assert.deepEqual(await snapshot(root), before);
});

test("stdio MCP: 公開13ツールを列挙し、未知フィールド・型・必須・排他の違反を状態変更なしで拒否する", async (t) => {
  const root = await scratch(t);
  cliJson(root, ["init", "--documents-path", "Docs"]);
  cliJson(root, ["start"]);
  await writeFile(join(root, "Docs/Edit/guide.md"), doc("guide", "手引き"));
  const before = await snapshot(root);
  const mcp = await connectMcp(t, root);
  const { tools } = await mcp.list();
  assert.deepEqual(tools.map(({ name }) => name).sort(), sharedCommands.map(toolName).sort());
  assert.deepEqual(await snapshot(root), before, "起動・列挙は書き込まない");

  const normal = {
    "id-rename": { changes: [{ from: "guide", to: "new" }] },
    "id-map": { from: "guide", to: "new" },
    read: { revision, id: "guide" },
    questions: { revision },
    view: { from: revision, to: revision },
  };
  const invalid: [string, object][] = sharedCommands.map((command) =>
    [command, { ...normal[command as keyof typeof normal], documentsPath: "elsewhere" }]);
  invalid.push(
    ["commit", { summary: 7 }], ["commit", { next: false }], ["format", { check: "true" }],
    ["id-rename", {}], ["id-rename", { changes: {} }], ["id-rename", { changes: [] }],
    ["id-rename", { changes: [{ from: "guide", to: "new" }, { from: "other" }] }],
    ["id-rename", { changes: [{ from: "guide", to: "new", extra: true }] }],
    ["id-map", { from: "guide" }], ["id-map", { to: "new" }], ["id-map", { from: "guide", to: 7 }],
    ["read", { id: "guide" }], ["read", { revision }], ["read", { ...normal.read, shortId: "S-001" }],
    ["questions", {}], ["questions", { revision: 1 }], ["questions", { revision, id: "guide", shortId: "S-001" }],
    ["view", { from: revision }], ["view", { to: revision }],
    ["view", { ...normal.view, id: "guide", fromShortId: "S-001" }],
    ["view", { ...normal.view, id: "guide", toShortId: "S-001" }],
    ["view", { ...normal.view, fromShortId: "S-001", toShortId: "S-001" }],
  );
  for (const command of queryCommands) invalid.push([command, { ...normal[command as keyof typeof normal], format: "yaml" }]);
  for (const [command, args] of invalid) {
    const failure = JSON.parse(await mcp.call(toolName(command), args, true));
    assert.ok(failure.reason, command);
    assert.ok(failure.issues?.length, `${command}: 処理エラーではなく引数エラーを返す`);
  }
  assert.deepEqual(await snapshot(root), before);
});

test("CLIとMCPの読取り結果・既定形式・明示形式が契約どおりで、対象とデータを変えない", async (t) => {
  const root = await scratch(t);
  const original = cliJson(root, ["init", "--documents-path", "Docs"]);
  cliJson(root, ["start"]);
  const guide = join(root, "Docs/Edit/guide.md");
  const content = `${doc("guide", "手引き")}
## [open] 未決定事項
### [limit] 上限
- **判断が必要な内容**: 件数
- **影響範囲**: 一覧
- **備考**: 保留
`;
  await writeFile(guide, content);
  cliJson(root, ["commit", "--summary", "最初の版"]);
  const next = "v1.0.1";
  cliJson(root, ["start"]);
  await writeFile(guide, content.replace("手引き", "更新した手引き"));
  cliJson(root, ["commit", "--summary", "題名を更新"]);
  const mcp = await connectMcp(t, root);
  await mkdir(join(root, "other"));
  const changed = cliJson(join(root, "other"), ["init", "--documents-path", "Docs"]);
  const config = join(root, "docfolio.json");
  const configBefore = await readFile(config);
  // JSONキーは設計が固定していないため、CLIが作成した別プロジェクトの設定を使う。
  await writeFile(config, await readFile(join(root, "other/docfolio.json")));
  const whileChanged = await snapshot(root);
  assert.equal(cliJson(root, ["status"]).projectId, changed.projectId);
  assert.equal(JSON.parse(await mcp.call("doc_status")).projectId, original.projectId);
  assert.deepEqual(await snapshot(root), whileChanged);
  await writeFile(config, configBefore);

  const before = await snapshot(root);
  assert.throws(() => JSON.parse(cli(root, ["status"]).stdout), SyntaxError, "非照会の既定はテキスト");
  const readArgs = ["--revision", revision, "--id", "guide"];
  const read = { revision, id: "guide" };
  const range = ["--from", revision, "--to", next];
  const views: [string, string[], object][] = [
    ["read", readArgs, read],
    ["read", ["--revision", revision, "--short-id", "S-001"], { revision, shortId: "S-001" }],
    ["questions", ["--revision", revision], { revision }],
    ["questions", readArgs, read],
    ["questions", ["--revision", revision, "--short-id", "S-001"], { revision, shortId: "S-001" }],
    ["view", range, { from: revision, to: next }],
    ["view", [...range, "--id", "guide"], { from: revision, to: next, id: "guide" }],
    ["view", [...range, "--from-short-id", "S-001"], { from: revision, to: next, fromShortId: "S-001" }],
    ["view", [...range, "--to-short-id", "S-001"], { from: revision, to: next, toShortId: "S-001" }],
  ];
  for (const [command, flags, input] of views) {
    const json = cliJson(root, [command, ...flags]);
    assert.deepEqual(JSON.parse(await mcp.call(toolName(command), input)), json, command);
    const md = cli(root, [command, ...flags]).stdout.trimEnd();
    assert.match(md, /^#.+/m, command);
    assert.equal(cli(root, [command, ...flags, "--format", "md"]).stdout.trimEnd(), md);
    assert.equal((await mcp.call(toolName(command), { ...input, format: "md" })).trimEnd(), md);
  }
  const readJson = cliJson(root, ["read", ...readArgs]);
  assert.match(JSON.stringify(readJson), /手引き/);
  assert.deepEqual(cliJson(root, ["read", "--revision", revision, "--short-id", "S-001"]), readJson);
  for (const [command, args, input] of [
    ["status", [], {}], ["check", [], {}], ["format", ["--check"], { check: true }],
  ] as const) {
    assert.deepEqual(JSON.parse(await mcp.call(toolName(command), input)), cliJson(root, [command, ...args]));
  }
  const missing = { revision: "v9.9.9", id: "guide" };
  const failure = cliJson(root, ["read", "--revision", missing.revision, "--id", missing.id], 1);
  assert.equal(failure.revision, missing.revision);
  assert.deepEqual(JSON.parse(await mcp.call("doc_read", missing, true)), failure);
  assert.deepEqual(await snapshot(root), before);
});

for (const surface of ["CLI", "MCP"]) {
  test(`${surface}: 書式の不適合は読取り失敗、公開後のHTML失敗は公開済みとして再生成できる`, async (t) => {
    const root = await scratch(t);
    cliJson(root, ["init", "--documents-path", "Docs"]);
    const mcp = await connectMcp(t, root);
    const invoke = async (command: string, flags: string[] = [], args = {}, error = false) => surface === "CLI"
      ? cliJson(root, [command, ...flags], error ? 1 : 0)
      : JSON.parse(await mcp.call(toolName(command), args, error));
    const docs = join(root, "Docs");
    const guide = join(docs, "Edit", "guide.md");
    await invoke("start");
    const body = `${doc("guide", "手引き")}\n`;
    await writeFile(guide, `${body}##  [section] 節\n`);
    const before = await snapshot(root);
    const failure = await invoke("format", ["--check"], { check: true }, true);
    assert.deepEqual(failure.files, [{ path: "guide.md", lines: [body.split("\n").length] }]);
    assert.deepEqual(failure, cliJson(root, ["format", "--check"], 1));
    assert.deepEqual(failure, JSON.parse(await mcp.call("doc_format", { check: true }, true)));
    assert.deepEqual(await snapshot(root), before);
    await invoke("format");
    assert.match(await readFile(guide, "utf8"), /^## \[section\] 節$/m);

    // 出力ルートに通常ファイルを置き、権限やモックに依存せずHTML生成だけを失敗させる。
    const html = join(docs, "Html");
    await rm(html, { recursive: true });
    await writeFile(html, "既存ファイル");
    const next = "-- 注記\n次回の概要  ";
    const result = await invoke("commit", ["--summary", "確定", "--next", next], { summary: "確定", next }, true);
    assert.equal(result.completed, "publication");
    assert.equal(result.revision.version, revision);
    assert.equal(result.failed, "html");
    assert.equal(result.retry, "html");
    assert.ok(result.reason);
    assert.equal(await readFile(html, "utf8"), "既存ファイル");
    assert.ok((await readFile(join(docs, "Draft/revision.md"), "utf8")).includes(`${next}\n`), "次回メモを空白も含めて保持する");
    assert.equal(cliJson(root, ["status"]).latestRevision, revision);
    assert.match(JSON.stringify(cliJson(root, ["read", "--revision", revision, "--id", "guide"])), /手引き/);

    await rename(html, join(root, "blocked-output"));
    const beforeRetry = await snapshot(docs);
    await invoke("html");
    assert.match(await readFile(join(html, "index.html"), "utf8"), /<html\b/i);
    assert.deepEqual((await snapshot(docs)).filter(({ path }) => path !== "Html" && !path.startsWith("Html/")),
      beforeRetry, "HTML再実行は保存版を増やさず、Edit・History・Draftを変更しない");
    assert.equal((await invoke("advance-b")).nextVersion, "v1.1.0");
    assert.equal((await invoke("advance-a")).nextVersion, "v2.0.0");
    assert.equal((await invoke("status")).nextVersion, "v2.0.0");
  });
}

test("初期化済みで Html ディレクトリだけがなくても html で再生成できる", async (t) => {
  const root = await scratch(t);
  cliJson(root, ["init", "--documents-path", "Docs"]);
  const docs = join(root, "Docs");
  await writeFile(join(docs, "Edit/guide.md"), doc("guide", "現在の手引き"));
  await rm(join(docs, "Html"), { recursive: true });
  const before = await snapshot(docs);
  cliJson(root, ["html"]);
  assert.match(await readFile(join(docs, "Html/index.html"), "utf8"), /<html\b/i);
  assert.deepEqual((await snapshot(docs)).filter(({ path }) => path !== "Html" && !path.startsWith("Html/")), before);
});

test("旧形式だけのHistoryと、破損・管理ファイル欠落・旧形式との混在をCLI・MCPで区別する", async (t) => {
  const root = await scratch(t);
  const docs = join(root, "notes/Documents");
  const history = join(docs, "History");
  const index = join(history, "index.json");
  const legacyVersion = "v25.1.1";
  const legacyDir = join(history, legacyVersion);
  const legacyIndex = JSON.stringify({ version: 2, revisions: [{
    id: legacyVersion, change: 25, phase: 1, record: 1, createdAt: "2025-01-01T00:00:00.000Z",
    summary: "旧版", files: 1,
  }] });
  const mcp = await connectMcp(t, root);
  async function expectUninitialized(label: string) {
    const before = await snapshot(root);
    const result = cliJson(root, ["status"], 1);
    assert.equal(result.code, "uninitialized", label);
    assert.match(result.reason, /\binit\b/, label);
    assert.deepEqual(JSON.parse(await mcp.call("doc_status", {}, true)), result, label);
    assert.deepEqual(await snapshot(root), before, label);
  }

  async function expectInterrupted(label: string, files: string[]) {
    const before = await snapshot(root);
    const status = cliJson(root, ["status"]);
    assert.equal(status.latestRevision, null, "公開indexがなければ版を推測しない");
    for (const file of files) {
      assert.ok(status.interruptions.some(({ kind, reason }) => kind === "indeterminate" && reason.includes(file)),
        `${label}: ${file} の診断が必要`);
    }
    assert.deepEqual(JSON.parse(await mcp.call("doc_status")), status, label);
    for (const command of ["start", "html"]) {
      const failure = cliJson(root, [command], 1);
      assert.equal(failure.code, "interrupted", `${label}: ${command}`);
      assert.deepEqual(JSON.parse(await mcp.call(toolName(command), {}, true)), failure, label);
    }
    assert.deepEqual(await snapshot(root), before, `${label}: 診断・書込み拒否で復旧や出力作成をしない`);
  }

  await expectUninitialized("未初期化");
  await mkdir(history, { recursive: true });
  await writeFile(index, legacyIndex);
  await expectUninitialized("旧indexのみ");
  const legacySource = Buffer.from("# 旧版の手引き\n");
  await mkdir(join(legacyDir, "files"), { recursive: true });
  await writeFile(join(legacyDir, "files/guide.md.gz"), gzipSync(legacySource));
  await writeFile(join(legacyDir, "manifest.json"), JSON.stringify({ files: [{
    path: "guide.md", sha256: createHash("sha256").update(legacySource).digest("hex"),
  }] }));
  await expectUninitialized("旧indexと旧版");
  await rm(index);
  await expectUninitialized("旧版のみ");
  await writeFile(index, '{"version":2,"revisions":[');
  await expectInterrupted("旧版と破損index", ["index.json", "state.json"]);

  await rm(history, { recursive: true });
  cliJson(root, ["init", "--documents-path", "notes/Documents"]);
  cliJson(root, ["start"]);
  await writeFile(join(docs, "Edit/guide.md"), doc("guide", "手引き"));
  cliJson(root, ["commit", "--summary", "残存する保存版"]);
  await rm(join(history, "state.json"));
  await rm(join(docs, "Html"), { recursive: true });
  await rm(index);
  await expectInterrupted("新形式の版だけが残る", ["index.json", "state.json"]);
  await writeFile(index, legacyIndex);
  await expectInterrupted("旧indexと新形式の残存版", ["index.json", "state.json"]);
});

test("次回メモの省略・明示空文字列・値の欠落を区別して、Draftの2節を維持する", async (t) => {
  const root = await scratch(t);
  cliJson(root, ["init", "--documents-path", "Docs"]);
  const mcp = await connectMcp(t, root);
  const draft = join(root, "Docs/Draft/revision.md");
  const initialDraft = await readFile(draft, "utf8");
  assert.notEqual(initialDraft.slice("# 変更概要".length, initialDraft.indexOf("# 備考")).trim(), "", "初期Draftに記入例がある");
  const summary = "公開時の変更概要";
  const cases = [
    { label: 'CLI --next ""', flags: ["--next", ""], empty: true },
    { label: "CLI --next=", flags: ["--next="], empty: true },
    { label: "CLI省略", flags: [], empty: false },
    { label: "MCP next: 空文字列", args: { summary, next: "" }, empty: true },
    { label: "MCP省略", args: { summary }, empty: false },
  ];
  for (const [i, { label, flags, args, empty }] of cases.entries()) {
    cliJson(root, ["start"]);
    await writeFile(join(root, "Docs/Edit/guide.md"), doc("guide", `手引き ${i}`));
    if (i === 0) {
      const before = await snapshot(root);
      for (const invalid of [["--next"], ["--next", "", "--unexpected"]]) {
        const failure = cliJson(root, ["commit", "--summary", summary, ...invalid], 1);
        assert.match(failure.reason, invalid.length === 1 ? /--next.*値/ : /未知の引数.*--unexpected/);
      }
      const failure = JSON.parse(await mcp.call("doc_commit", { summary, next: 7 }, true));
      assert.ok(failure.issues?.some(({ path }) => path[0] === "next"));
      assert.deepEqual(await snapshot(root), before, "入力検証は公開やDraft更新の前に行う");
    }
    const result = args ? JSON.parse(await mcp.call("doc_commit", args))
      : cliJson(root, ["commit", "--summary", summary, ...flags!]);
    assert.equal(result.revision.version, `v1.0.${i}`, label);
    const text = await readFile(draft, "utf8");
    assert.deepEqual(text.match(/^# .+$/gm), ["# 変更概要", "# 備考"], label);
    if (empty) {
      assert.equal(text.slice("# 変更概要".length, text.indexOf("# 備考")).trim(), "", label);
      assert.match(text, /^# 備考\s+（任意）\s*$/m, label);
    } else {
      assert.equal(text, initialDraft, `${label}: 初期Draftの記入例に復元`);
    }
  }
});

test("CLIの順序付き改名ペアとMCPの配列が同じ改名を登録し、id-mapは手編集済みの改名を保持する", async (t) => {
  const outcomes = [];
  for (const surface of ["CLI", "MCP"]) {
    const root = await scratch(t);
    cliJson(root, ["init", "--documents-path", "Docs"]);
    cliJson(root, ["start"]);
    const guide = join(root, "Docs/Edit/guide.md");
    const side = join(root, "Docs/Edit/side.md");
    await writeFile(guide, `${doc("guide", "手引き")}\n## [field] 入力\n`);
    await writeFile(side, doc("side", "参考"));
    cliJson(root, ["commit", "--summary", "改名前"]);
    cliJson(root, ["start"]);
    const mcp = surface === "MCP" ? await connectMcp(t, root) : undefined;
    const renameResult = mcp ? JSON.parse(await mcp.call("doc_id_rename", {
      changes: [{ from: "guide", to: "new-guide" }, { from: "field", to: "new-field" }],
    })) : cliJson(root, ["id-rename", "--from", "guide", "--to", "new-guide", "--from", "field", "--to", "new-field"]);
    const body = await readFile(guide, "utf8");
    assert.match(body, /^id: new-guide$/m);
    assert.match(body, /^## \[new-field\] 入力$/m);
    const handEdited = doc("new-side", "参考");
    await writeFile(side, handEdited);
    const map = mcp ? JSON.parse(await mcp.call("doc_id_map", { from: "side", to: "new-side" }))
      : cliJson(root, ["id-map", "--from", "side", "--to", "new-side"]);
    assert.equal(await readFile(side, "utf8"), handEdited);
    cliJson(root, ["commit", "--summary", "改名後"]);
    const before = cliJson(root, ["read", "--revision", revision, "--id", "side"]);
    const after = cliJson(root, ["read", "--revision", "v1.0.1", "--id", "new-side"]);
    assert.equal(after.source.shortId, before.source.shortId);
    outcomes.push({ renameResult, body, map });
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
});
