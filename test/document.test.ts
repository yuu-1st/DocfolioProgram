import assert from "node:assert/strict";
import test from "node:test";
import { checkDocuments, formatDocument, parseDocument } from "../dist/index.js";

test("CRLFの原文から、主IDと同階層・上位の見出しで閉じる項目IDの範囲を取得する", () => {
  const frontMatter = ["---", 'id: "manual" # 主ID', "kind: overview", "---", ""];
  const h1 = ["# 利用ガイド", ""];
  const first = ["## 9. [setup] 準備", "", "準備の本文", ""];
  const child = ["### 9.3 [setup-child] 確認", "", "確認の本文", ""];
  const sibling = ["### [setup-next] 次へ", "", "次の本文", ""];
  const last = ["## [finish] 終了", "", "末尾改行なし"];
  const source = {
    path: "guides/manual.md",
    text: [...frontMatter, ...h1, ...first, ...child, ...sibling, ...last].join("\r\n"),
  };
  const result = checkDocuments([source]);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  const fixtures = [
    { id: "manual", type: "main", token: '"manual"', idLine: 2, sectionLine: 6, lines: [...h1, ...first, ...child, ...sibling, ...last] },
    { id: "setup", type: "item", token: "setup", idLine: 8, sectionLine: 8, lines: [...first, ...child, ...sibling, ""] },
    { id: "setup-child", type: "item", token: "setup-child", idLine: 12, sectionLine: 12, lines: [...child, ""] },
    { id: "setup-next", type: "item", token: "setup-next", idLine: 16, sectionLine: 16, lines: [...sibling, ""] },
    { id: "finish", type: "item", token: "finish", idLine: 20, sectionLine: 20, lines: last },
  ];
  assert.deepEqual([...result.index.keys()].sort(), fixtures.map(({ id }) => id).sort());
  for (const { id, type, token, idLine, sectionLine, lines } of fixtures) {
    const definitions = result.index.get(id);
    assert.equal(definitions?.length, 1, id);
    const [definition] = definitions!;
    assert.equal(definition.type, type, id);
    assert.equal(definition.path, source.path, id);
    assert.equal(definition.idRange?.line, idLine, id);
    assert.ok(definition.idRange, id);
    assert.equal(source.text.slice(definition.idRange.start, definition.idRange.end), token, id);
    assert.equal(definition.sectionRange?.line, sectionLine, id);
    assert.ok(definition.sectionRange, id);
    assert.equal(source.text.slice(definition.sectionRange.start, definition.sectionRange.end), lines.join("\r\n"), id);
  }
});

test("実際のインラインリンクだけを参照とし、複数行と表でも原文の位置を返す", () => {
  const text = [
    "---",
    "id: guide",
    "kind: overview",
    "---",
    "# ガイド",
    "",
    "説明文",
    "次の行に [自身](spec:guide) と `[例](spec:inline-example)`。",
    "[複数行](",
    '  <spec:guide> "タイトル")',
    "",
    "| 項目 | 参照 |",
    "| --- | --- |",
    "| 本文 | [自身](spec:guide) |",
    "",
    "```md",
    "## [fence-example] 見出し例",
    "[例](spec:fence-example)",
    "```",
    "",
    "    ## [indent-example] インデントの例",
    "    [例](spec:indent-example)",
    "",
    "[参照形式][link]、[link]、<spec:autolink-example>、![画像](spec:image-example)。",
    "",
    "[link]: spec:reference-example",
  ].join("\r\n");
  const result = parseDocument({ path: "guide.md", text });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.headings.map(({ title }) => title), ["ガイド"]);
  assert.deepEqual(result.references.map(({ kind, target, line, destinationRange }) => {
    assert.ok(destinationRange, `参照先の範囲がありません: ${line}行目`);
    return {
      kind, target, line, rangeLine: destinationRange.line,
      destination: text.slice(destinationRange.start, destinationRange.end),
    };
  }), [8, 10, 14].map((line) => ({
    kind: "spec", target: "guide", line, rangeLine: line, destination: "spec:guide",
  })));
});

test("CRLF・CR・末尾LFとID付き見出しだけを整形し、再実行では何も変えない", () => {
  const input = [
    "---\r\n",
    "id: formatting\n",
    "kind: feature\r",
    "---\n",
    "#   題名\n",
    "\n",
    "##\t7.2.\t [numbered]   複数  空白\n",
    "###    [plain]\t番号なし\r\n",
    "本文の  空白\n",
    "\n",
    "```md\r",
    "##   2.  [code-example]   空白を保持\r\n",
    "```\n",
    "\n",
    "    ##   [indent-example]   空白を保持\n",
    "\n",
    "##   IDのない見出し\n",
    "末尾改行なし",
  ].join("");
  const expected = [
    "---",
    "id: formatting",
    "kind: feature",
    "---",
    "#   題名",
    "",
    "## 7.2. [numbered] 複数  空白",
    "### [plain] 番号なし",
    "本文の  空白",
    "",
    "```md",
    "##   2.  [code-example]   空白を保持",
    "```",
    "",
    "    ##   [indent-example]   空白を保持",
    "",
    "##   IDのない見出し",
    "末尾改行なし",
    "",
  ].join("\n");
  assert.deepEqual(formatDocument(input), { text: expected, lines: [1, 3, 7, 8, 11, 12, 18] });
  assert.deepEqual(formatDocument(expected), { text: expected, lines: [] });
});
