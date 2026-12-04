import assert from "node:assert/strict";
import test from "node:test";
import { checkDocuments, parseDocument, type CheckDiagnostic } from "../dist/index.js";

function document(path: string, id: string, body: string[] = [], parent?: string, kind = "feature") {
  return {
    path,
    text: [
      "---", `id: ${id}`, `kind: ${kind}`, ...(parent === undefined ? [] : [`parent_id: ${parent}`]),
      "---", "", "# 題名", "", ...body, "",
    ].join("\n"),
  };
}

function diagnosticKeys(diagnostics: readonly CheckDiagnostic[]): string[] {
  return diagnostics.map(({ category, code, message, path, line, id }) => {
    assert.ok(message.trim(), `${path}:${line} ${code} の診断内容が空`);
    return `${path}:${line} ${category}/${code} ${id ?? "-"}`;
  }).sort();
}

test("YAMLの欠落・構文エラー・必須属性・型・未知の属性を診断する", () => {
  const diagnostics = (lines: string[]) => parseDocument({
    path: "specs/attribute.md",
    text: lines.join("\n"),
  }).diagnostics;

  assert.deepEqual(diagnosticKeys(diagnostics(["# 題名", ""])), [
    "specs/attribute.md:1 front-matter/missing-front-matter -",
  ]);
  const malformed = diagnosticKeys(diagnostics(["---", 'id: "bad\\q"', "kind: rule", "---", "# 題名", ""]));
  assert.ok(malformed.some((key) => key.startsWith("specs/attribute.md:2 front-matter/invalid-yaml ")), malformed.join("\n"));

  const missing = diagnostics(["---", "parent_id: root", "---", "# 題名", ""]);
  assert.deepEqual(diagnosticKeys(missing), [
    "specs/attribute.md:1 front-matter/missing-attribute -",
    "specs/attribute.md:1 front-matter/missing-attribute -",
  ]);
  for (const key of ["id", "kind"]) {
    assert.ok(missing.some(({ message }) => new RegExp(`\\b${key}\\b`).test(message)), key);
  }

  assert.deepEqual(diagnosticKeys(diagnostics([
    "---", "id: attribute", "kind: unsupported", "parent_id: 7", "extra: note", "---", "# 題名", "",
  ])), [
    "specs/attribute.md:3 front-matter/invalid-kind attribute",
    "specs/attribute.md:4 front-matter/non-string-attribute attribute",
    "specs/attribute.md:5 front-matter/unknown-attribute attribute",
  ]);
});

test("番号が飛んでも整形前でも、同版の所属・3種の参照と論点の出典を解決する", () => {
  const spec = document("guide.md", "guide", [
    "##   9. [start] 準備",
    "[仕様](spec:guide)・[項目](spec:start)・[判断文書](spec:records)",
    "[備考の判断](decisions:choice)・[判断文書の記録](decisions:record)・[論点](questions:question)",
    "",
    "## [remarks] 備考：設計判断",
    "### [choice] 選択理由",
    "",
    "## [questions] 未決定事項",
    "### [question] 上限",
    "- **判断が必要な内容**：上限をいくつとするか",
    "- **影響範囲**：入力の検証",
    "- **備考**：測定結果を待つ",
  ]);
  const decision = document("details/records.md", "records", ["## [record] 記録"], "guide", "decision");
  const result = checkDocuments([decision, spec]);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics, []);
  const parsed = result.documents.find(({ source }) => source.path === spec.path);
  assert.deepEqual(parsed?.questions.map(({ heading, items }) => ({
    id: heading.id, line: heading.headingRange.line, labels: items.map(({ label }) => label),
  })), [{
    id: "question", line: 16, labels: ["判断が必要な内容", "影響範囲", "備考"],
  }]);
});

test("全体検証は重複の両箇所、所属循環、誤った参照、論点の構造違反を一度に返す", () => {
  const broken = document("specs/first.md", "first", [
    "## [shared] 仕様の項目",
    "[なし](spec:absent)",
    "[種別が違う](decisions:shared)",
    "[ID以外を含む](spec:shared#part)",
    "[論点の領域は仕様ではない](spec:questions)",
    "[節は論点ではない](questions:questions)",
    "[備考の節は判断記録ではない](decisions:remarks)",
    "",
    "## [remarks] 備考：設計判断",
    "",
    "## [questions] 未決定事項",
    "### [issue] 論点",
    "余分な本文",
    "",
    "- **判断が必要な内容**：判断内容",
    "- **判断が必要な内容**：重複",
    "- **影響範囲**：範囲",
    "#### [child] 許されない下位の見出し",
  ], "second");
  const result = checkDocuments([
    broken,
    document("specs/second.md", "second", [], "first"),
    document("shared.md", "shared"),
    document("item-parent.md", "item-parent", [], "child"),
    document("self.md", "self", [], "self"),
    document("no-parent.md", "no-parent", [], "absent"),
    document("headings.md", "headings", ["## 項目IDなし", "", "Setext", "------", "", "# 二つ目", "", "## [bad--id] 不正"]),
    { path: "no-title.md", text: "---\nid: Bad-ID\nkind: data\n---\n## [line] 項目\n" },
    { path: "late-title.md", text: "---\nid: late\nkind: data\n---\n## [item] 項目\n# 遅い題名\n" },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(diagnosticKeys(result.diagnostics), [
    "headings.md:10 heading/setext-heading headings",
    "headings.md:10 heading/missing-item-id headings",
    "headings.md:13 heading/multiple-h1 headings",
    "headings.md:15 id/invalid-item-id headings",
    "headings.md:8 heading/missing-item-id headings",
    "item-parent.md:4 parent/item-parent item-parent",
    "late-title.md:6 heading/h1-not-first late",
    "no-parent.md:4 parent/missing-parent no-parent",
    "no-title.md:2 id/invalid-main-id -",
    "no-title.md:5 heading/missing-h1 -",
    "self.md:4 parent/self-parent self",
    "shared.md:2 id/duplicate-id shared",
    "specs/first.md:4 parent/parent-cycle first",
    "specs/first.md:9 id/duplicate-id shared",
    "specs/first.md:10 reference/missing-reference-target absent",
    "specs/first.md:11 reference/wrong-reference-kind shared",
    "specs/first.md:12 reference/invalid-reference-destination first",
    "specs/first.md:13 reference/wrong-reference-kind questions",
    "specs/first.md:14 reference/wrong-reference-kind questions",
    "specs/first.md:15 reference/wrong-reference-kind remarks",
    "specs/first.md:20 question/missing-question-label issue",
    "specs/first.md:21 question/extra-question-body issue",
    "specs/first.md:24 question/duplicate-question-label issue",
    "specs/first.md:26 question/question-with-subheading issue",
    "specs/second.md:4 parent/parent-cycle second",
  ].sort());
});

test("基準版は仮登録の照合にだけ使い、基準版の旧IDへの参照は現在版で解決しない", () => {
  const rename = {
    baseIds: new Set(["old-document", "old-item"]),
    pairs: [{ oldId: "old-document", newId: "new-document" }, { oldId: "old-item", newId: "new-item" }],
  };
  const sources = (target: string) => [
    document("guide.md", "new-document", ["## [new-item] 詳細", `[リンク](spec:${target})`]),
  ];
  const valid = checkDocuments(sources("new-item"), rename);
  assert.equal(valid.ok, true, JSON.stringify(valid.diagnostics));
  const invalid = checkDocuments(sources("old-item"), rename);
  assert.equal(invalid.ok, false);
  assert.deepEqual(diagnosticKeys(invalid.diagnostics), ["guide.md:9 reference/missing-reference-target old-item"]);
});

test("仮登録の旧側・新側・組同士の違反を、組と現在版の位置を落とさず返す", () => {
  const pairs = [
    { oldId: "old", newId: "existing" },
    { oldId: "old", newId: "missing-new" },
    { oldId: "missing-old", newId: "existing" },
    { oldId: "other-old", newId: "Bad-ID" },
  ];
  const result = checkDocuments([
    document("old.md", "old"), document("specs/current.md", "current", ["## [existing] 項目"]),
  ], { baseIds: new Set(["old", "other-old", "existing"]), pairs });
  assert.equal(result.ok, false);
  const entries = result.diagnostics.map((diagnostic) => {
    assert.ok(diagnostic.category === "rename");
    assert.ok(diagnostic.message.trim());
    assert.deepEqual(diagnostic.pair, pairs[diagnostic.pairIndex]);
    const { pairIndex, code, id, path, line } = diagnostic;
    return `${pairIndex} ${code} ${id ?? "-"} ${path}:${line}`;
  });
  assert.deepEqual(entries.sort(), [
    "0 new-id-in-base existing specs/current.md:8",
    "0 old-id-in-current old old.md:2",
    "0 reused-new-id existing specs/current.md:8",
    "0 reused-old-id old old.md:2",
    "1 new-id-not-in-current missing-new old.md:2",
    "1 old-id-in-current old old.md:2",
    "1 reused-old-id old old.md:2",
    "2 new-id-in-base existing specs/current.md:8",
    "2 old-id-not-in-base missing-old specs/current.md:8",
    "2 reused-new-id existing specs/current.md:8",
    "3 invalid-new-id - null:null",
    "3 new-id-not-in-current - null:null",
  ].sort());
});
