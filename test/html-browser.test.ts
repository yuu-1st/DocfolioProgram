import assert from "node:assert/strict";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { EditingSession } from "../dist/index.js";
import { chromium, serve } from "./fixtures/chromium.ts";
import { document, files, publish, scratch, workspace } from "./fixtures/html-workspace.ts";

// DOCFOLIO_CHROMIUM=/path/to/chrome-headless-shell node --test test/html-browser.test.ts
const executable = process.env.DOCFOLIO_CHROMIUM;
const options = { skip: executable ? false : "DOCFOLIO_CHROMIUM が未指定", timeout: 45_000 };
const columns = `Array.from(document.querySelectorAll("main article"), c => c.querySelector("h1").textContent.trim())`;
const articleChecks = `Array.from(document.querySelectorAll("main article"), c =>
  Array.from(c.querySelectorAll("input[type=checkbox]"), e => e.getAttribute("aria-label")))`;
const clickRef = (column: number, ref: string) =>
  `document.querySelectorAll("main article")[${column}].querySelector('[data-ref="${ref}"]').click()`;
// 差分DOMは両版を含む。参照自体の個数・遷移先と、逆側の断片を除いた版ごとの本文を別に観測する。
const versionText = `(root, omit) => {
  const selector = omit === "added" ? ".diff-added, .added" : ".diff-deleted, .deleted";
  if (root.closest(selector)) return null;
  const copy = root.cloneNode(true);
  for (const fragment of copy.querySelectorAll(selector)) fragment.remove();
  return copy.textContent.trim();
}`;
const versionTexts = `root => ["added", "deleted"].map(omit => (${versionText})(root, omit))`;
const itemDescriptions = `link => (${versionTexts})(link.closest("li"))
  .map(text => text === null ? null : text.slice(link.textContent.length).trim())`;

// 版別の投影は使わず、実DOMの文字列・背景色の系統・祖先から及ぶ取り消し線を計測する。
type PaintedRun = [text: string, color: string, strike: boolean];
const paintedText = `root => {
  const tone = css => {
    const rgb = css.match(/^rgb\\((\\d+), (\\d+), (\\d+)\\)$/);
    if (!rgb) return css;
    const [r, g, b] = rgb.slice(1).map(Number);
    if (g > r + 10 && g > b + 10) return "緑";
    if (r > g + 15 && r > b + 15 && Math.abs(g - b) < 15) return "赤";
    if (r >= g && r - g < 45 && g > b + 25) return "黄";
    return css;
  };
  const run = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const article = root.closest("article");
  for (let node; (node = walker.nextNode());) {
    let fill = "なし";
    let strike = false;
    for (let e = node.parentElement; e && e !== article; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (fill === "なし" && e.tagName !== "PRE" && style.backgroundColor !== "rgba(0, 0, 0, 0)") {
        fill = tone(style.backgroundColor);
      }
      strike ||= style.textDecorationLine.includes("line-through");
    }
    const last = run.at(-1);
    if (last?.[1] === fill && last[2] === strike) last[0] += node.data;
    else run.push([node.data, fill, strike]);
  }
  return run;
}`;
const painted = (selector: string, ...markers: string[]) =>
  `Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
    .filter(root => ${JSON.stringify(markers)}.some(marker => root.textContent.includes(marker))).map(${paintedText})`;
const removedPaint = (text: string): PaintedRun => [text, "赤", true];
const addedPaint = (text: string): PaintedRun => [text, "緑", false];
const sharedPaint = (text: string, changed = true): PaintedRun => [text, changed ? "黄" : "なし", false];
const sectionBody = (id: string) => `document.querySelector('[data-heading="${id}"]').closest("section")`;
const paintedWords = `root => (${paintedText})(root)
  .map(([text, color, strike]) => [text.trim(), color, strike]).filter(([text]) => text)`;
type Browser = Awaited<ReturnType<typeof chromium>>;
const article = (index: number) => `main article:nth-of-type(${index + 1})`;
const refSide = (link: string) => `(${link}).dataset.version`;
const comparisonVersions = `[document.querySelector("#viewer-from").value, document.querySelector("#viewer-to").value]`;
const backButton = `document.querySelector("#viewer-back").click()`;

async function comparedReference(browser: Browser, from: string, to: string, titles: [string | null, string | null],
  id: string, context: string, index = 1) {
  const pane = article(index);
  assert.equal(await browser.evaluate(`document.querySelectorAll("main article").length`), 2, `${context}: 左右2列`);
  assert.deepEqual(await browser.evaluate(comparisonVersions), [from, to], `${context}: 選択した比較条件`);
  const projectedTitles = await browser.evaluate(`["added", "deleted"].map(omit => Array.from(
    document.querySelectorAll("${pane} h1"), h => (${versionText})(h, omit)).find(text => text !== null) ?? null)`);
  assert.deepEqual(projectedTitles, titles, `${context}: 開いた文書の比較元・比較先`);
  assert.equal(await browser.evaluate(`document.querySelector("${pane} [data-scroll-target]")?.dataset.heading`),
    id, `${context}: 開いた文書内のフォーカス項目`);
}

const readReferencePaint = (browser: Browser, selector: string) =>
  browser.evaluate<PaintedRun[]>(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
    .flatMap(${paintedWords}).filter(([, color, strike]) => color === "赤" || color === "緑" || strike)`);

async function referencePaint(browser: Browser, selector: string, expected: PaintedRun[], context: string) {
  assert.deepEqual(await readReferencePaint(browser, selector),
  expected, `${context}: 削除の赤・取り消し線と追加の緑`);
}

async function headingIdAbove(browser: Awaited<ReturnType<typeof chromium>>, selector: string, label: string,
  wrapped = false) {
  const presentation = await browser.evaluate<{
    label: string; headingText: string; above: boolean; visible: boolean; hovered: boolean;
    size: number; headingSize: number; checkSize: number | null;
    lineCount: number; horizontallyContained: boolean; extraContent: string[];
  }>(`(() => {
    const heading = document.querySelector(${JSON.stringify(selector)});
    const line = heading.previousElementSibling;
    if (!line) throw new Error("見出しの上にID行がない: " + heading.textContent);
    const rect = line.getBoundingClientRect();
    const style = getComputedStyle(line);
    const check = heading.querySelector(".heading-check small");
    const range = document.createRange();
    range.selectNodeContents(line);
    const fragments = Array.from(range.getClientRects());
    return {
      label: line.innerText, headingText: heading.innerText,
      above: rect.bottom <= heading.getBoundingClientRect().top + 1,
      visible: line.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && rect.height > 0,
      hovered: heading.matches(":hover"), size: parseFloat(style.fontSize),
      headingSize: parseFloat(getComputedStyle(heading).fontSize),
      checkSize: check ? parseFloat(getComputedStyle(check).fontSize) : null,
      lineCount: new Set(fragments.map(fragment => fragment.top)).size,
      horizontallyContained: fragments.every(fragment => fragment.left >= rect.left - 1 && fragment.right <= rect.right + 1),
      extraContent: ["::before", "::after"].map(part => getComputedStyle(heading, part).content),
    };
  })()`);
  assert.equal(presentation.label, label, `${selector}: ID行の表示`);
  assert.ok(presentation.visible && presentation.above && !presentation.hovered, `${selector}: ホバーなしで見出しの上に表示`);
  for (const id of label.split(" → ")) {
    assert.ok(!presentation.headingText.includes(id), `${selector}: 見出し文字列とIDを分離`);
  }
  assert.ok(presentation.size < presentation.headingSize, `${selector}: IDは見出しより小さい`);
  if (presentation.checkSize !== null) {
    assert.ok(Math.abs(presentation.size - presentation.checkSize) <= 1, `${selector}: IDはチェック版番号と同程度`);
  }
  assert.ok(presentation.extraContent.every((value) => ["none", "normal", '""'].includes(value)), `${selector}: 横にIDを重ねない`);
  if (wrapped) {
    assert.ok(presentation.lineCount > 1 && presentation.horizontallyContained, `${selector}: ID行の幅の中で折り返す`);
  }
}

test("Chromium: 初期表示は最新公開版を優先し、明示指定と同一版の単独表示を保つ", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const guide = join(edit, "guide.md");
  const save = (title: string) => writeFile(guide, document("guide", title));
  await session.start();
  await save("未公開の編集");
  await session.html();

  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const selectors = () => browser.evaluate(`[
    document.querySelector("#viewer-from").value, document.querySelector("#viewer-to").value
  ]`);
  await browser.open(origin, "/index.html");
  assert.deepEqual(await selectors(), ["", "current"]);
  assert.match(await browser.evaluate<string>(`document.querySelector("#documents a").innerText`), /^未公開の編集/);

  await save("旧版の本文");
  const old = await publish(session, "初版");
  await session.start();
  await save("新版の本文");
  const latest = await publish(session, "二版目");
  await session.start();
  await save("編集中の本文");
  await session.html();
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;

  await browser.open(origin, "/index.html");
  assert.deepEqual(await selectors(), ["", latest]);
  assert.match(await browser.evaluate<string>(`document.querySelector("#documents a").innerText`), /^新版の本文/);
  for (const { params, target, title } of [
    { params: {}, target: latest, title: "新版の本文" },
    { params: { to: old }, target: old, title: "旧版の本文" },
    { params: { to: "current" }, target: "current", title: "編集中の本文" },
    { params: { to: latest, from: latest }, target: latest, title: "新版の本文" },
    // 無指定とは異なり、存在しない明示指定は従来どおり現在の編集内容へ戻る。
    { params: { to: "unknown-version" }, target: "current", title: "編集中の本文" },
  ]) {
    const hash = new URLSearchParams({ page });
    for (const [key, value] of Object.entries(params)) hash.set(key, value);
    await browser.open(origin, "/index.html", `#${hash}`);
    assert.deepEqual(await selectors(), ["", target], hash.toString());
    assert.deepEqual(await browser.evaluate(columns), [title], hash.toString());
  }
});

test("Chromium: 正式IDは見出しの上に常時表示し、IDだけの改名は旧ID → 新IDを狭幅でも上段に収める", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const oldId = `old-id-${"before".repeat(8)}`;
  const newId = `new-id-${"after".repeat(10)}`;
  await session.start();
  await writeFile(join(edit, "guide.md"), document("guide", "手引き",
    `## [${oldId}] ${"使い方の案内".repeat(6)}\n\n共通の本文`));
  const old = await publish(session, "初版");
  await session.start();
  await session.idRename([{ oldId, newId }]);
  const latest = await publish(session, "正式IDだけを改名");
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const heading = "main article h2";
  await browser.open(origin, "/index.html", `#${new URLSearchParams({ to: latest, page })}`);
  assert.match(await browser.evaluate<string>(`document.querySelector("main .document-attributes").innerText`), /主ID: guide/);
  await headingIdAbove(browser, "main article h1", "guide");
  await headingIdAbove(browser, heading, newId);

  await browser.setViewport(340, 490);
  await browser.open(origin, "/index.html", `#${new URLSearchParams({ from: old, to: latest, page })}`);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  assert.match(await browser.evaluate<string>(`document.querySelector("${heading}").closest("section").innerText`), /改名/);
  assert.deepEqual(await browser.evaluate(articleChecks), [[`guide の ${latest} をチェック`, `${newId} の ${latest} をチェック`]]);
  assert.equal(await browser.evaluate(`(() => {
    const heading = document.querySelector("${heading}");
    const range = document.createRange();
    range.selectNode(heading.lastChild);
    return new Set(Array.from(range.getClientRects(), rect => rect.top)).size > 1;
  })()`), true, "狭幅で見出し文字列も折り返す");
  await headingIdAbove(browser, heading, `${oldId} → ${newId}`, true);
});

test("Chromium: 移設したHtmlだけでオフライン描画し、HTTP(S)要求なしでフォントと図を実際に表示する", options, async (t) => {
  const root = await scratch(t);
  const documents = join(root, "Documents");
  const relocated = join(root, "relocated");
  const { session, edit } = await workspace(documents);
  await session.start();
  await writeFile(join(edit, "guide.md"), document("guide", "オフライン閲覧", [
    "インライン $x+1$、コード `$code$`。",
    "", "$$", "y^2", "$$",
    "", "```text", "$$literal$$", "```",
    "", "```mermaid", "graph TD", "  A[開始] --> B[終了]", "```",
  ].join("\n")));
  const version = await publish(session, "オフライン閲覧");
  const key = (await session.restoreRevision(version)).ids.find(({ id }) => id === "guide")!.shortId;
  await mkdir(relocated);
  await rename(join(documents, "Html"), join(relocated, "Html"));
  await rm(documents, { recursive: true });

  const browser = await chromium(t, executable!);
  await browser.goOffline();
  await browser.open("", pathToFileURL(join(relocated, "Html", "index.html")).href,
    `#${new URLSearchParams({ to: version, page: key })}`);
  assert.equal(await browser.evaluate("navigator.onLine"), false, "ファイルを開く前にオフラインを設定する");
  const math = await browser.evaluate(`(async () => {
    await document.fonts.ready;
    return Array.from(document.querySelectorAll("main .katex"), formula => [
      Boolean(formula.closest(".katex-display")),
      formula.querySelector("annotation").textContent.trim(),
      formula.querySelector(".katex-html").getBoundingClientRect().width > 0,
    ]);
  })()`);
  assert.deepEqual(math, [[false, "x+1", true], [true, "y^2", true]]);
  for (const selector of ["main p .katex-html .mathnormal", "main .katex-display .katex-html .mathnormal"]) {
    const fonts = await browser.platformFonts(selector);
    assert.ok(fonts.some(({ familyName, isCustomFont, glyphCount }) => isCustomFont && /KaTeX/i.test(familyName) && glyphCount > 0),
      `同梱KaTeXフォントで字形が描画されていない: ${selector}: ${JSON.stringify(fonts)}`);
  }
  assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll("main p > code, main pre:not([data-mermaid]) > code"),
    code => [code.textContent, code.querySelector(".katex") === null])`), [["$code$", true], ["$$literal$$\n", true]]);

  const diagram = `document.querySelector('main img[alt="Mermaid 図"]')`;
  // 画像の非同期描画を、固定待ちではなく実際のデコードが可能になるまで待つ。
  let svg: string | null = null;
  const deadline = Date.now() + 16_000;
  while (svg === null && Date.now() < deadline) {
    svg = await browser.evaluate<string | null>(`(() => {
      const img = ${diagram};
      return img?.complete && img.naturalWidth > 0 && img.naturalHeight > 0 &&
        img.getBoundingClientRect().width > 0 ? img.src : null;
    })()`);
    if (svg === null) await delay(25);
  }
  assert.ok(svg, "Mermaidの画像が表示されていない");
  assert.match(svg, /^data:image\/svg\+xml/);
  assert.match(decodeURIComponent(svg), /<svg[\s\S]*開始[\s\S]*終了/);
  assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll("main input[type=checkbox]"), e => e.disabled)`), [true]);
  assert.match(await browser.evaluate<string>(`document.querySelector("#storage-status").textContent`), /保存できません.*HTTP\(S\)/);
  assert.deepEqual(browser.httpRequests, [], "描画中、失敗した通信も含めてHTTP(S)の要求がないこと");
});

test("Chromium: v1.1.2の単一本文差分は文字・項目・コード行を色と取り消し線で区別し、数式と図は分割しない", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const guide = join(edit, "guide.md");
  const save = (after: boolean) => {
    const change = after ? "新" : "旧";
    return writeFile(guide, document("guide", "手引き", [
      `## [partial] 見出し${change}設定`, "",
      `本文${change}設定`, "", "固定本文", "", after ? "公開記録" : "廃止資料", "",
      `- 項目${change}設定`, "- 固定項目", after ? "- 新設枠" : "- 廃止枠", "",
      "| 固定列 | 対象列 | 追加列 | 削除列 |", "| --- | --- | --- | --- |",
      `| 固定セル | セル${change}設定 | ${after ? "新設値" : ""} | ${after ? "" : "廃止値"} |`, "",
      "```text", "keep()", after ? "set(newValue)" : "set(oldValue)", "```", "",
      `数式 $x+${after ? 2 : 1}$`, "", "$$", after ? "y^3" : "y^2", "$$", "",
      "```mermaid", "graph TD", `  A[開始] --> B[${after ? "新経路" : "旧経路"}]`, "```", "",
      "## [stable] 固定見出し", "",
      after ? "## [extra] 新設見出し" : "## [retired] 廃止見出し",
    ].join("\n")));
  };
  await session.start();
  await save(false);
  const old = await publish(session, "変更前");
  await session.start();
  await save(true);
  const latest = await publish(session, "変更後");
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  await browser.open(origin, "/index.html", `#${new URLSearchParams({ from: old, to: latest, page })}`);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);

  const inspect = (selector: string, ...markers: string[]) => browser.evaluate(painted(selector, ...markers));
  for (const [selector, marker, fixed] of [
    ["main article p", "本文", "固定本文"],
    ["main article h2", "見出し", "固定見出し"],
    ["main article li", "項目", "固定項目"],
    ["main article td", "セル", "固定セル"],
  ]) {
    assert.deepEqual(await inspect(selector, `${marker}旧`, `${marker}新`, `${marker}設定`), [
      [[marker, "黄", false], ["旧", "赤", true], ["新", "緑", false], ["設定", "黄", false]],
    ], `${marker}: 一つの要素内で共通文字は一度だけ、差分の文字だけ赤・緑`);
    assert.deepEqual(await inspect(selector, fixed), [[[fixed, "なし", false]]], `${fixed}: 一度だけ、無着色`);
  }
  for (const [selector, removed, added] of [
    ["main article p", "廃止資料", "公開記録"],
    ["main article li", "廃止枠", "新設枠"],
    ["main article h2", "廃止見出し", "新設見出し"],
    ["main article td", "廃止値", "新設値"],
  ]) {
    assert.deepEqual(await inspect(selector, removed), [[[removed, "赤", true]]], removed);
    assert.deepEqual(await inspect(selector, added), [[[added, "緑", false]]], added);
  }
  assert.deepEqual(await inspect("main article pre > code", "keep()"), [[
    ["keep()\n", "なし", false], ["set(oldValue)\n", "赤", true], ["set(newValue)\n", "緑", false],
  ]], "コードは一行を不可分に扱い、共通行を重複させない");

  assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll("main .katex"), formula => [
    formula.querySelector("annotation").textContent.trim(), Boolean(formula.closest(".katex-display")),
    formula.querySelector(".katex-html").getBoundingClientRect().width > 0,
    formula.querySelector("del, ins") === null,
  ])`), [["x+1", false, true, true], ["x+2", false, true, true], ["y^2", true, true, true], ["y^3", true, true, true]]);
  let diagrams: string[] = [];
  const deadline = Date.now() + 16_000;
  while (diagrams.length < 2 && Date.now() < deadline) {
    diagrams = await browser.evaluate(`Array.from(document.querySelectorAll('main img[alt="Mermaid 図"]'))
      .filter(img => img.complete && img.naturalWidth > 0).map(img => decodeURIComponent(img.src))`);
    if (diagrams.length < 2) await delay(25);
  }
  assert.deepEqual(diagrams.map((svg) => /<svg[\s\S]*開始[\s\S]*(旧経路|新経路)/.exec(svg)?.[1]), ["旧経路", "新経路"]);
});

test("Chromium: 長さの異なる短い部分差分と表の行・列差分を正逆で区別する", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const guide = join(edit, "guide.md");
  const columnTarget = (after: boolean) => after ? "新版の列参照先" : "旧版の列参照先";
  const save = async (after: boolean) => {
    const suffix = after ? "B" : "A";
    const short = (id: string, word: string) => [
      `## [${id}] 短い変更`, "", "開始", "", word, "", "終端", "", after ? "新設枠" : "廃止枠", "", "次の段落", "",
      "- 固定開始", `- ${word}`, "- 固定終端", after ? "- 新設枠" : "- 廃止枠", "- 次の項目", "",
      "上の行", word, "下の行", "",
    ];
    const table = (changeRows = false) => [
      "| 区分 | 拠点 |", "| --- | --- |",
      ...(changeRows && !after ? ["| 固定 | 本部事務 |"] : []),
      `| 固定 | 北支店${suffix} |`,
      ...(changeRows && after ? ["| 固定 | 臨時倉庫 |"] : []),
      `| 固定 | 南工場${suffix} |`,
    ];
    const columnTable = (id: string, addition: string[], cells: string[][]) => [
      `## [${id}] 列数の異なる表`, "",
      ...[["区分", "拠点"], ...cells].map(([first, last], i) => {
        const values = [first, last];
        if (after) values.splice(id === "tail" ? 2 : 1, 0, addition[i]);
        const row = `| ${values.join(" | ")} |`;
        return i === 0 ? [row, `| ${values.map(() => "---").join(" | ")} |`] : [row];
      }).flat(), "",
    ];
    const singleColumnTable = (id: string, value: string) => [
      `## [${id}] 拠点の表`, "", "表の前", "",
      after ? "| 拠点 | 注記 |" : "| 拠点 |",
      after ? "| --- | --- |" : "| --- |",
      after ? `| ${value} | 予約 |` : `| ${value} |`,
      "", "表の後", "",
    ];
    const statusTable = (id: string, mixed = false) => [
      `## [${id}] 拠点の稼働状況`, "",
      after ? "| 拠点 | 状態 | 注記 |" : "| 拠点 | 状態 |",
      after ? "| --- | --- | --- |" : "| --- | --- |",
      after ? "| 北支店 | 稼働 | 予約 |" : "| 北支店 | 停止 |",
      ...(mixed ? [
        after ? "| 東倉庫 | 通常B | 更新 |" : "| 東倉庫 | 通常A |",
        after ? "| 南工場 | 点検 | 定期 |" : "| 南工場 | 点検 |",
        after ? "| 臨時受付 | 交代 | 新設 |" : "| 本部事務 | 保管 |",
      ] : []), "",
    ];
    await writeFile(guide, document("guide", "手引き", [
      ...short("short", after ? "新版" : "旧版"),
      ...short("unequal", after ? "現行版" : "旧版"),
      "## [table] 同数の表", "", ...table(), "",
      "## [rows] 行を入れ替えた表", "", ...table(true), "",
      ...columnTable("tail", ["注記", "予約"], [["固定", "北支店"]]),
      ...columnTable("middle", ["備考", "受付", "在庫"], [["固定", "北支店 [詳細](decisions:column-choice)"], ["固定", "南工場"]]),
      ...singleColumnTable("mixed-columns", `北支店${suffix}`),
      ...singleColumnTable("unrelated-tables", after ? "中央倉庫" : "南工場"),
      ...statusTable("status"),
      ...statusTable("mixed-status", true),
    ].join("\n")));
    await writeFile(join(edit, "column-target.md"), document("column-target", columnTarget(after),
      `## [column-notes] 備考：設計判断\n### [column-choice] 判断\n\n${columnTarget(after)}の本文。`));
  };
  await session.start();
  await save(false);
  const old = await publish(session, "変更前");
  await session.start();
  await save(true);
  const latest = await publish(session, "変更後");
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  for (const reverse of [false, true]) {
    const [from, to] = reverse ? [latest, old] : [old, latest];
    await browser.open(origin, "/index.html", `#${new URLSearchParams({ from, to, page })}`);
    const context = `${from} → ${to}`;
    for (const [id, prefix] of [["short", "新"], ["unequal", "現行"]]) {
      const word = [removedPaint(reverse ? prefix : "旧"), addedPaint(reverse ? "旧" : prefix), sharedPaint("版")];
      const short = `section:has([data-heading="${id}"])`;
      assert.deepEqual(await browser.evaluate(painted(`${short} p, ${short} li`, "版")), [
        word, word, [sharedPaint("上の行\n", false), ...word, sharedPaint("\n下の行", false)],
      ], `${context}: ${id} の段落、項目、複数行段落で共通1字は一度だけ黄、赤・緑なし`);
      for (const selector of ["p", "li"]) {
        assert.deepEqual(await browser.evaluate(painted(`${short} ${selector}`, "廃止枠", "新設枠")), [
          [removedPaint(reverse ? "新設枠" : "廃止枠")], [addedPaint(reverse ? "廃止枠" : "新設枠")],
        ], `${context}: ${id} の無関係な${selector}は丸ごとの削除・追加`);
      }
    }

    const retained = ["北支店", "南工場"].map((name) => [
      [sharedPaint("固定", false)],
      [sharedPaint(name), removedPaint(reverse ? "B" : "A"), addedPaint(reverse ? "A" : "B")],
    ]);
    for (const id of ["table", "rows"]) {
      const observed = await browser.evaluate<PaintedRun[][][]>(`Array.from(${sectionBody(id)}.querySelectorAll("tbody tr"),
        row => Array.from(row.cells, ${paintedText}))`);
      const extra = id === "rows" ? [
        [[removedPaint("固定")], [removedPaint(reverse ? "臨時倉庫" : "本部事務")]],
        [[addedPaint("固定")], [addedPaint(reverse ? "本部事務" : "臨時倉庫")]],
      ] : [];
      const retainedRow = (row: typeof observed[number]) => row[1].some(([text]) => /北支店|南工場/.test(text));
      assert.deepEqual(observed.filter(retainedRow), retained, `${context}: ${id} の対応セルは行ごとに一回のみ`);
      assert.deepEqual(observed.filter((row) => !retainedRow(row)).sort(), extra.sort(), `${context}: ${id} の別行を相殺しない`);
    }
    const changed = reverse ? removedPaint : addedPaint;
    for (const [id, rows] of [
      ["tail", [["区分", "拠点", "注記"], ["固定", "北支店", "予約"]]],
      ["middle", [["区分", "備考", "拠点"], ["固定", "受付", "北支店 詳細"], ["固定", "在庫", "南工場"]]],
    ] as const) {
      assert.deepEqual(await browser.evaluate(`Array.from(${sectionBody(id)}.querySelectorAll("tr"),
        row => Array.from(row.cells, ${paintedText}))`),
      rows.map((row) => row.map((text, i) => [i === (id === "tail" ? 2 : 1) ? changed(text) : sharedPaint(text, false)])),
      `${context}: ${id} の見出し・データセルは対象列だけ着色し、他は一度だけ`);
    }

    // 表ごとに実DOMの見出し・データセルを計測し、表全体の重複も検出する。
    const tables = (id: string) => browser.evaluate<PaintedRun[][][][]>(`Array.from(${sectionBody(id)}.querySelectorAll("table"),
      table => Array.from(table.rows, row => Array.from(row.cells, ${paintedText})))`);
    assert.deepEqual(await tables("mixed-columns"), [[
      [[sharedPaint("拠点", false)], [changed("注記")]],
      [retained[0][1], [changed("予約")]],
    ]], `${context}: 1列からの増減と既存セルの部分変更が重なっても一つの表に表示する`);
    const unrelated = await tables("unrelated-tables");
    const oldPaint = reverse ? addedPaint : removedPaint;
    const newPaint = reverse ? removedPaint : addedPaint;
    assert.deepEqual(unrelated.sort(), [
      [[[oldPaint("拠点")]], [[oldPaint("南工場")]]],
      [[[newPaint("拠点")], [newPaint("注記")]], [[newPaint("中央倉庫")], [newPaint("予約")]]],
    ].sort(), `${context}: 見出しと位置しか一致しない別表は結合しない`);

    const statusHeader = [[sharedPaint("拠点", false)], [sharedPaint("状態", false)], [changed("注記")]];
    const north = [
      [sharedPaint("北支店", false)], [removedPaint(reverse ? "稼働" : "停止"), addedPaint(reverse ? "停止" : "稼働")],
      [changed("予約")],
    ];
    assert.deepEqual(await tables("status"), [[statusHeader, north]],
      `${context}: 列の増減と状態の全置換を一つの表・一つの対応行で、対象セルだけ着色して表示`);
    const mixed = await tables("mixed-status");
    assert.equal(mixed.length, 1, `${context}: 独立した行が混在しても表は一つ`);
    const [header, ...rows] = mixed[0];
    assert.deepEqual(header, statusHeader, `${context}: 混在表でも共通見出しは一回・無着色`);
    const independent = (row: typeof rows[number]) => ["本部事務", "臨時受付"].includes(row[0]?.[0]?.[0]);
    assert.deepEqual(rows.filter((row) => !independent(row)), [
      north,
      [[sharedPaint("東倉庫", false)], [sharedPaint("通常"), removedPaint(reverse ? "B" : "A"),
        addedPaint(reverse ? "A" : "B")], [changed("更新")]],
      [[sharedPaint("南工場", false)], [sharedPaint("点検", false)], [changed("定期")]],
    ], `${context}: 無変更・部分変更・全置換の各セルを混同しない`);
    // 旧側だけの行に列揃え用の空セルがあってもよいが、注記の本文は新側だけに存在する。
    const independentRows = rows.filter(independent)
      .map((row) => row.length === 3 && row[2].length === 0 ? row.slice(0, 2) : row);
    assert.deepEqual(independentRows.sort(), [
      [[oldPaint("本部事務")], [oldPaint("保管")]],
      [[newPaint("臨時受付")], [newPaint("交代")], [newPaint("新設")]],
    ].sort(), `${context}: 独立した行は相殺せず全体を削除・追加`);

    const links = `${sectionBody("middle")}.querySelectorAll('td a[data-ref="column-choice"]')`;
    const title = columnTarget(!reverse);
    assert.deepEqual(await browser.evaluate(`(() => {
      const anchors = ${links};
      anchors[0]?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      const preview = document.querySelector("#preview");
      return [anchors.length, anchors[0]?.closest("td").textContent,
        preview.querySelector("h3")?.textContent.trim(), preview.querySelector("p")?.textContent.trim()];
    })()`), [1, "北支店 詳細", "判断", `${title}の本文。`], `${context}: ずれた共通セルの参照を比較先でプレビュー`);
    assert.equal(await browser.evaluate(refSide(`${links}[0]`)), to, `${context}: 共通セルのリンク解決側`);
    await browser.evaluate(`${links}[0].click()`);
    await comparedReference(browser, from, to, [columnTarget(reverse), title], "column-choice", context);
    await referencePaint(browser, `${article(1)} [data-scroll-target] ~ p`,
      [removedPaint(reverse ? "新" : "旧"), addedPaint(reverse ? "旧" : "新")], context);
    await browser.evaluate(`document.querySelector("#viewer-back").click()`);
    assert.deepEqual(await browser.evaluate(columns), ["手引き"], `${context}: 表の比較に戻る`);
    assert.deepEqual(await browser.evaluate(`[
      document.querySelector("#viewer-from").value, document.querySelector("#viewer-to").value, ${links}.length
    ]`), [from, to, 1], `${context}: 比較条件と共通セルの参照を保持`);
  }
});

test("Chromium: 同じ段落・表セル・リスト内の共通参照は一度だけ出て、比較先へ解決する", options, async (t) => {
  const root = await scratch(t);
  const { session, edit, html } = await workspace(root);
  const guide = join(edit, "guide.md");
  const common = join(edit, "common.md");
  const shapes = ["paragraph", "cell", "list"] as const;
  const markdown = (side: string) => {
    const mix = (shape: string) => `${side} [共通-${shape}](spec:common) [${side}-${shape}](spec:${side}-only)`;
    return document("guide", "手引き", [
      mix("paragraph"), "", "| 項目 |", "| --- |", `| ${mix("cell")} |`, "", `- ${mix("list")}`,
    ].join("\n"));
  };
  await session.start();
  await writeFile(guide, markdown("old"));
  await writeFile(common, document("common", "共通参照先（旧版）"));
  await writeFile(join(edit, "old.md"), document("old-only", "旧版固有の参照先"));
  const old = await publish(session, "変更前");
  await session.start();
  await writeFile(guide, markdown("new"));
  await writeFile(common, document("common", "共通参照先（新版）"));
  await rm(join(edit, "old.md"));
  await writeFile(join(edit, "new.md"), document("new-only", "新版固有の参照先"));
  const latest = await publish(session, "変更後");
  await rm(common);
  await session.html();

  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const compare = (to: string) => `#${new URLSearchParams({ from: old, to, page })}`;
  const inspectLink = (name: string) => browser.evaluate(`(() => {
    const links = Array.from(document.querySelectorAll("main a")).filter(a => a.textContent === ${JSON.stringify(name)});
    if (links.length !== 1) return { count: links.length };
    const a = links[0];
    a.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    const preview = document.querySelector("#preview");
    const route = new URLSearchParams(a.hash.slice(1));
    return { title: preview.querySelector("h1")?.textContent ?? preview.textContent, side: route.get("side"),
      container: a.closest("td,li,p")?.tagName };
  })()`);
  await browser.open(origin, "/index.html", compare(latest));
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  const containers = { paragraph: "P", cell: "TD", list: "LI" };
  for (const shape of shapes) {
    const container = containers[shape];
    assert.deepEqual(await inspectLink(`共通-${shape}`), { title: "共通参照先（新版）", side: latest, container });
    assert.deepEqual(await inspectLink(`old-${shape}`), { title: "旧版固有の参照先", side: old, container });
    assert.deepEqual(await inspectLink(`new-${shape}`), { title: "新版固有の参照先", side: latest, container });
  }
  await browser.open(origin, "/index.html", compare("current"));
  for (const shape of shapes) {
    assert.deepEqual(await inspectLink(`共通-${shape}`),
      { title: "参照先が存在しません。", side: null, container: containers[shape] });
  }
  await browser.evaluate(clickRef(0, "common"));
  assert.match(await browser.evaluate<string>(`document.querySelector("#viewer-status").textContent`), /参照先が存在しません/);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
});

test("Chromium: 文言変更とリンク追記が重なっても共通リンクは一度だけ表示し、比較先で解決する", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const guide = join(edit, "guide.md");
  const target = join(edit, "target.md");
  const choice = "[詳細](decisions:choice)";
  const [oldTitle, newTitle] = ["旧版の参照文書", "新版の参照文書"];
  const save = async (after: boolean) => {
    await writeFile(guide, document("guide", "手引き",
      `## [mixed] 表示モード\n\n${after ? "詳細" : "通常"}モード ${choice}${after ? " [補足](spec:extra)" : ""}\n\n[関連](spec:other)`));
    const title = after ? newTitle : oldTitle;
    await writeFile(target, document("target", title,
      `## [notes] 備考：設計判断\n### [choice] 判断\n\n${title}の判断本文。`));
  };
  await session.start();
  await save(false);
  await writeFile(join(edit, "other.md"), document("other", "関連文書"));
  const old = await publish(session, "変更前");
  await session.start();
  await save(true);
  await writeFile(join(edit, "extra.md"), document("extra", "補足文書"));
  const latest = await publish(session, "変更後");
  await rm(target);
  await session.html();

  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const body = sectionBody("mixed");
  const links = (ref: string) => `${body}.querySelectorAll('a[data-ref="${ref}"]')`;
  const hover = (ref: string) => browser.evaluate<string>(`(() => {
    const anchor = ${links(ref)}[0];
    anchor.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    return document.querySelector("#preview").textContent.trim();
  })()`);
  const direct = () => browser.evaluate(`new Promise(resolve => {
    addEventListener("hashchange", () => {
      const route = new URLSearchParams(location.hash.slice(1));
      resolve([route.get("side"), route.get("id"), document.querySelector("main h1[data-scroll-target]")?.textContent.trim()]);
    }, { once: true });
    ${links("extra")}[0].click();
  })`);

  for (const { from, to, targetTitle } of [
    { from: old, to: latest, targetTitle: newTitle },
    { from: latest, to: old, targetTitle: oldTitle },
    { from: old, to: "current", targetTitle: null },
  ]) {
    const reverse = from === latest;
    const context = `${from} → ${to}`;
    await browser.open(origin, "/index.html", `#${new URLSearchParams({ from, to, page })}`);
    const paragraphs = `${body}.querySelectorAll("p:has(a)")`;
    const paragraphsWithLinks = await browser.evaluate(`Array.from(${paragraphs}, ${paintedWords})`);
    const prefix = [removedPaint(reverse ? "詳細" : "通常"), addedPaint(reverse ? "通常" : "詳細"), sharedPaint("モード 詳細")];
    assert.deepEqual(paragraphsWithLinks, [[...prefix, reverse ? removedPaint("補足") : addedPaint("補足")],
      [sharedPaint("関連", false)]], `${context}: 版別復元とは独立に共通文字・リンクと色を検査`);
    assert.deepEqual(await browser.evaluate(`Array.from(${body}.querySelectorAll("a"), a => a.dataset.ref)`),
      ["choice", "extra", "other"], `${context}: 共通・片側のリンクの個数`);
    const texts = ["通常モード 詳細", "詳細モード 詳細 補足"];
    assert.deepEqual(await browser.evaluate(`(${versionTexts})(${paragraphs}[0])`),
      reverse ? texts.reverse() : texts, `${context}: 版別本文`);

    assert.match(await hover("choice"), targetTitle ? new RegExp(`${targetTitle}の判断本文`) : /参照先が存在しません/);
    assert.equal(await browser.evaluate(refSide(`${links("choice")}[0]`)), to,
      `${context}: 共通参照のリンク解決側`);
    const hash = await browser.evaluate("location.hash");
    await browser.evaluate(`${links("choice")}[0].click()`);
    if (targetTitle) {
      await comparedReference(browser, from, to, [reverse ? newTitle : oldTitle, targetTitle], "choice", context);
      await referencePaint(browser, `${article(1)} [data-scroll-target] ~ p`,
        [removedPaint(reverse ? "新" : "旧"), addedPaint(reverse ? "旧" : "新")], context);
      await browser.evaluate(`document.querySelector("#viewer-back").click()`);
    } else {
      assert.deepEqual(await browser.evaluate(columns), ["手引き"], `${context}: 保存版へフォールバックしない`);
      assert.equal(await browser.evaluate("location.hash"), hash);
      assert.match(await browser.evaluate<string>(`document.querySelector("#viewer-status").textContent`), /参照先が存在しません/);
    }
    assert.match(await hover("extra"), /補足文書/);
    assert.deepEqual(await direct(), [reverse ? from : to, "extra", "補足文書"], `${context}: 片側の参照の版と正式ID`);
  }
});

test("Chromium: 複数の参照段落の文言変更と追記で共通参照は比較先だけに残り、純削除・純追加も残る", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const guide = join(edit, "guide.md");
  const target = join(edit, "target.md");
  const choice = "[詳細](decisions:choice)";
  const extra = "画面幅に応じて表示が変わります。";
  const wording = [
    { id: "modes", heading: "モード", before: "通常モード", after: "詳細モード" },
    { id: "display", heading: "表示", before: "通常表示", after: "詳細表示" },
  ];
  const body = (revised: boolean) => document("guide", "手引き", [
    ...wording.flatMap(({ id, heading, before, after }) => [
      `## [${id}] ${heading}`,
      `${revised ? after : before} ${choice}`,
      ...(revised ? [extra] : []),
      "[関連](spec:other)",
    ]),
    "## [separate] 別の段落の削除と追加",
    // 削除・追加の間に一致段落を挟まず、後続の共通参照段落で区切る。
    `${revised ? "新設する操作" : "廃止する操作"} ${choice}`,
    "[関連](spec:other)",
    "## [ambiguous] 一文字置換の候補が複数",
    ...(revised ? ["午後"] : ["午前", "午半"]).map(time => `受付は${time}です。${choice}`),
  ].join("\n\n"));
  const destination = (side: string) => document("target", `参照文書（${side}）`,
    `## [notes] 備考：設計判断\n### [choice] 判断\n\n${side}の判断本文`);
  await session.start();
  await writeFile(guide, body(false));
  await writeFile(target, destination("旧版"));
  await writeFile(join(edit, "other.md"), document("other", "関連文書"));
  const old = await publish(session, "変更前");
  await session.start();
  await writeFile(guide, body(true));
  await writeFile(target, destination("新版"));
  const latest = await publish(session, "変更後");
  await session.start();
  await writeFile(target, destination("現編集"));
  await session.html();

  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const open = (from: string, to: string) =>
    browser.open(origin, "/index.html", `#${new URLSearchParams({ from, to, page })}`);
  const section = (id: string) => `document.querySelector('main [data-heading="${id}"]').closest("section")`;
  const choices = (id: string) => `${section(id)}.querySelectorAll('p a[data-ref="choice"]')`;
  const inspect = (id: string) => browser.evaluate<(string | null)[][]>(`Array.from(${choices(id)}, link => {
    link.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    return [...(${versionTexts})(link.closest("p")), document.querySelector("#preview p")?.textContent.trim()
      ?? document.querySelector("#preview").textContent.trim()];
  })`);

  for (const { from, to, baseSide, side, retired, added } of [
    { from: old, to: latest, baseSide: "旧版", side: "新版", retired: "旧版", added: "新版" },
    { from: latest, to: old, baseSide: "新版", side: "旧版", retired: "旧版", added: "新版" },
    { from: old, to: "current", baseSide: "旧版", side: "現編集", retired: "旧版", added: "現編集" },
  ]) {
    await open(from, to);
    const direction = `${from} → ${to}`;
    for (const { id, before, after } of wording) {
      const context = `${direction} (${before} → ${after})`;
      const versions = [`${before} 詳細`, `${after} 詳細`];
      assert.deepEqual(await inspect(id), [[...(to === old ? versions.reverse() : versions), `${side}の判断本文`]],
        `${context}: 同一区間に参照なし段落があっても共通参照は比較先のみ`);
      assert.equal(await browser.evaluate(`Array.from(${section(id)}.querySelectorAll("p"))
        .filter(p => !p.querySelector("a") && p.textContent.trim() === ${JSON.stringify(extra)}).length`),
        1, `${context}: 参照なし段落も表示`);
      assert.equal(await browser.evaluate(`${section(id)}.querySelectorAll('p a[data-ref="other"]').length`),
        1, `${context}: 隣の共通参照も一つだけ表示`);
    }
    const retiredText = "廃止する操作 詳細";
    const addedText = "新設する操作 詳細";
    assert.deepEqual((await inspect("separate")).sort(), [
      [...(to === old ? [null, retiredText] : [retiredText, null]), `${retired}の判断本文`],
      [...(to === old ? [addedText, null] : [null, addedText]), `${added}の判断本文`],
    ].sort(), `${direction}: 同一区間の純削除・純追加は同一表記でも版別に残る`);
    const reverse = to === old;
    assert.deepEqual((await inspect("ambiguous")).sort(), [
      ...["午前", "午半"].map(time => {
        const text = `受付は${time}です。詳細`;
        return [...(reverse ? [null, text] : [text, null]), `${retired}の判断本文`];
      }),
      [...(reverse ? ["受付は午後です。詳細", null] : [null, "受付は午後です。詳細"]), `${added}の判断本文`],
    ].sort(), `${direction}: 同じ参照を持つ一文字置換の候補が複数なら誤結合しない`);
    for (const { id, heading } of wording) {
      const context = `${direction} (${heading})`;
      assert.equal(await browser.evaluate(refSide(`${choices(id)}[0]`)), to, `${context}: 共通リンクの解決側`);
      await browser.evaluate(`${choices(id)}[0].click()`);
      await comparedReference(browser, from, to, [`参照文書（${baseSide}）`, `参照文書（${side}）`], "choice", context);
      await referencePaint(browser, `${article(1)} [data-scroll-target] ~ p`, [
        removedPaint(to === "current" ? baseSide : baseSide[0]), addedPaint(to === "current" ? side : side[0]),
      ], context);
      if (id !== wording.at(-1)?.id) await open(from, to);
    }
  }

  await rm(target);
  await session.html();
  await open(old, "current");
  for (const { id, heading, before, after } of wording) {
    assert.deepEqual(await inspect(id), [[`${before} 詳細`, `${after} 詳細`, "参照先が存在しません。"]],
      `${heading}: 現編集の共通参照だけを残し、参照切れをプレビューする`);
  }
  assert.deepEqual((await inspect("separate")).sort(), [
    ["廃止する操作 詳細", null, "旧版の判断本文"],
    [null, "新設する操作 詳細", "参照先が存在しません。"],
  ].sort());
  for (const { id, heading } of wording) {
    await open(old, "current");
    await browser.evaluate(`${choices(id)}[0].click()`);
    assert.match(await browser.evaluate<string>(`document.querySelector("#viewer-status").textContent`),
      /参照先が存在しません/, `${heading}: 参照切れのクリック時に診断を表示`);
    assert.deepEqual(await browser.evaluate(columns), ["手引き"], `${heading}: 保存版へフォールバックしない`);
  }
});

test("Chromium: 同一参照の繰り返しをリスト項目の削除・追加・順序入替で取り違えない", options, async (t) => {
  const root = await scratch(t);
  const { session, edit, html } = await workspace(root);
  const guide = join(edit, "guide.md");
  const target = join(edit, "target.md");
  const list = (items: string[]) => items.map((item) => `- 項目${item} [詳細](decisions:detail)`).join("\n");
  const body = (first: string[], second: string[]) => document("guide", "手引き", [
    "## [deletion] 先頭項目の削除", "", list(first), "", "## [reorder] 追加と順序入替", "", list(second),
  ].join("\n"));
  const destination = (side: string) => document("target", `参照文書（${side}）`,
    `## [notes] 備考：設計判断\n### [detail] 詳細（${side}）\n\n${side}の判断本文`);
  await session.start();
  await writeFile(guide, body(["A", "B"], ["C", "D"]));
  await writeFile(target, destination("旧版"));
  const old = await publish(session, "変更前");
  await session.start();
  await writeFile(guide, body(["B"], ["D", "C", "E"]));
  await writeFile(target, destination("新版"));
  const latest = await publish(session, "変更後");
  // 項目の対応は同じまま、比較先でだけ参照先を取り除く。
  await rm(target);
  await session.html();

  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const open = (to: string) => browser.open(origin, "/index.html", `#${new URLSearchParams({ from: old, to, page })}`);
  const section = (id: string) => `document.querySelector('main [data-heading="${id}"]').closest("section")`;
  // アンカーだけを数えると、削除された項目と残存項目の取り違えが見えない。
  const occurrences = (id: string) => browser.evaluate(`Array.from(${section(id)}.querySelectorAll('a[data-ref="detail"]'), a => {
    const item = a.closest("li");
    return [item?.firstChild?.textContent.trim(), item?.parentElement?.tagName,
      a.closest("[data-side]")?.getAttribute("data-side"), a.textContent];
  })`);
  const entry = (item: string, side: string) => [`項目${item}`, "UL", side, "詳細"];
  const link = (id: string, item: string) => `Array.from(${section(id)}.querySelectorAll('a[data-ref="detail"]'))
    .find(a => a.closest("li")?.firstChild?.textContent.trim() === ${JSON.stringify(`項目${item}`)})`;
  const click = (id: string, item: string) => browser.evaluate(`${link(id, item)}.click()`);
  const back = () => browser.evaluate(`document.querySelector("#viewer-back").click()`);
  await open(latest);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  assert.deepEqual(await occurrences("deletion"), [entry("A", old), entry("B", latest)]);
  assert.deepEqual(await occurrences("reorder"), [entry("D", latest), entry("C", latest), entry("E", latest)]);
  for (const [id, item, side] of [["deletion", "A", old], ["deletion", "B", latest],
    ["reorder", "D", latest], ["reorder", "C", latest], ["reorder", "E", latest]]) {
    assert.equal(await browser.evaluate(refSide(link(id, item))), side, `項目${item}: リンク解決側`);
    await click(id, item);
    await comparedReference(browser, old, latest, ["参照文書（旧版）", "参照文書（新版）"], "detail", `項目${item}`);
    assert.deepEqual(await browser.evaluate(`(${versionTexts})(document.querySelector("${article(1)} [data-scroll-target]"))`),
      ["詳細（旧版）", "詳細（新版）"], `項目${item}: 変更を重ねた見出しへフォーカス`);
    await referencePaint(browser, `${article(1)} p:not(.change-note)`, [removedPaint("旧"), addedPaint("新")], `項目${item}`);
    await back();
  }

  await open("current");
  assert.deepEqual(await occurrences("deletion"), [entry("A", old), entry("B", "current")]);
  // 旧版の同一リンクは利用できるが、比較先に属する共通リンクは旧版に解決しない。
  await click("deletion", "A");
  await comparedReference(browser, old, "current", ["参照文書（旧版）", null], "detail", "現編集で文書ごと削除");
  await referencePaint(browser, `${article(1)} [data-scroll-target] ~ p`, [removedPaint("旧版の判断本文")], "現編集で文書ごと削除");
  assert.match(await browser.evaluate<string>(`document.querySelector("${article(1)}").innerText`), /比較先で削除.*target\.md/);
  await back();
  await click("deletion", "B");
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  assert.match(await browser.evaluate<string>(`document.querySelector("#viewer-status").textContent`), /参照先が存在しません/);
});

test("Chromium: 先頭リンクが同じ項目を削除し残存項目の後続本文を追記しても版別参照を取り違えない", options, async (t) => {
  const root = await scratch(t);
  const { session, edit, html } = await workspace(root);
  const guide = join(edit, "guide.md");
  const target = join(edit, "target.md");
  const descriptionA = "項目Aの説明";
  const descriptionB = "項目Bの説明";
  const item = (description: string) => `- [詳細](spec:target) ${description}`;
  await session.start();
  await writeFile(guide, document("guide", "手引き", [item(descriptionA), item(descriptionB)].join("\n")));
  await writeFile(target, document("target", "参照文書（旧版）"));
  const old = await publish(session, "追記前");
  await session.start();
  await writeFile(guide, document("guide", "手引き", `${item(descriptionB)} **補足**`));
  await writeFile(target, document("target", "参照文書（新版）"));
  const latest = await publish(session, "先頭項目を削除し残存項目へ追記");

  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const open = (from: string, to: string) => browser.open(origin, "/index.html", `#${new URLSearchParams({ from, to, page })}`);
  const links = `Array.from(document.querySelectorAll('main a[data-ref="target"]'))`;
  // 先頭リンクの後ろの説明と強調表示を使って、同じラベルのリンクがどの項目に属するかを確かめる。
  const occurrences = () => browser.evaluate(`${links}.map(a => {
    const li = a.closest("li");
    const strong = li?.querySelector("strong");
    return [a.textContent, (${itemDescriptions})(a), strong ? (${versionTexts})(strong) : [null, null],
      li?.firstElementChild === a, li?.parentElement?.tagName, li?.closest("[data-side]")?.getAttribute("data-side")];
  })`);
  const entry = (descriptions: (string | null)[], version: string, supplement = [null, null] as (string | null)[]) =>
    ["詳細", descriptions, supplement, true, "UL", version];
  const link = (description: string) =>
    `${links}.find(a => (${itemDescriptions})(a).includes(${JSON.stringify(description)}))`;
  const follow = (description: string) => browser.evaluate(`new Promise(resolve => {
    addEventListener("hashchange", () => {
      const route = new URLSearchParams(location.hash.slice(1));
      const heading = document.querySelector("main h1[data-scroll-target]");
      resolve([route.get("side"), route.get("id"), heading && (${versionTexts})(heading)]);
    }, { once: true });
    ${link(description)}.click();
  })`);

  await open(old, latest);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  const extendedB = `${descriptionB} 補足`;
  assert.deepEqual(await occurrences(), [entry([descriptionA, null], old),
    entry([descriptionB, extendedB], latest, [null, "補足"])]);
  const titles = ["参照文書（旧版）", "参照文書（新版）"];
  assert.deepEqual(await follow(descriptionA), [old, "target", titles], "削除された項目A");
  await open(old, latest);
  assert.deepEqual(await follow(descriptionB), [latest, "target", titles], "追記後も共通の項目B");

  await open(latest, old);
  assert.deepEqual(await occurrences(), [entry([null, descriptionA], old),
    entry([extendedB, descriptionB], old, ["補足", null])]);
  const reversedTitles = [titles[1], titles[0]];
  assert.deepEqual(await follow(descriptionB), [old, "target", reversedTitles], "逆方向でも共通参照は比較先へ");
  await open(latest, old);
  assert.deepEqual(await follow(descriptionA), [old, "target", reversedTitles], "逆方向で追加された項目Aも比較先へ");

  await rm(target);
  await session.html();
  await open(old, "current");
  assert.deepEqual(await occurrences(), [entry([descriptionA, null], old),
    entry([descriptionB, extendedB], "current", [null, "補足"])]);
  const before = await browser.evaluate("location.hash");
  await browser.evaluate(`${link(descriptionB)}.click()`);
  assert.equal(await browser.evaluate("location.hash"), before, "参照切れの項目Bは旧版に遷移しない");
  assert.match(await browser.evaluate<string>(`document.querySelector("#viewer-status").textContent`), /参照先が存在しません/);
  assert.deepEqual(await follow(descriptionA), [old, "target", [titles[0], null]], "現編集との比較でも項目Aの参照は有効");
});

test("Chromium: 別項目の前方一致では参照を消さず、文を追記した共通参照だけを比較先に残す", options, async (t) => {
  const root = await scratch(t);
  const { session, edit, html } = await workspace(root);
  const guide = join(edit, "guide.md");
  const target = join(edit, "target.md");
  const groups = [
    { id: "number", before: ["項目1", "項目2"], after: ["項目10"] },
    { id: "identifier", before: ["mode", "range"], after: ["mode-fast"] },
    { id: "place", before: ["東京", "大阪"], after: ["東京都"] },
    // 旧側を2項目にして、兄弟の位置ではなく残った本文で対応付ける必要がある例にする。
    { id: "sentence", before: ["別の画面を開く", "画面を確認する"], after: ["画面を確認する。**次へ進む**"] },
  ];
  const text = (side: "before" | "after") => document("guide", "手引き", groups.map((group) => [
    `## [${group.id}] 検証項目 ${group.id}`, "", ...group[side].map((item) => `- [詳細](spec:target) ${item}`),
  ].join("\n")).join("\n\n"));
  await session.start();
  await writeFile(guide, text("before"));
  await writeFile(target, document("target", "参照文書（旧版）"));
  const old = await publish(session, "置換と追記の前");
  await session.start();
  await writeFile(guide, text("after"));
  await writeFile(target, document("target", "参照文書（新版）"));
  const latest = await publish(session, "別項目への置換と文の追記");

  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  await browser.open(origin, "/index.html", `#${new URLSearchParams({ from: old, to: latest, page })}`);
  const inspect = (id: string) => browser.evaluate(`(() => {
    const heading = document.querySelector('main [data-heading="${id}"]');
    return Array.from(heading.closest("section").querySelectorAll('a[data-ref="target"]'), link => {
      const item = link.closest("li");
      link.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      const destination = new URLSearchParams(link.hash.slice(1));
      return [(${itemDescriptions})(link), item?.parentElement?.tagName,
        item?.closest("[data-side]")?.getAttribute("data-side"), destination.get("side"), destination.get("id"),
        document.querySelector("#preview h1")?.textContent, item?.querySelector("strong")?.textContent ?? null];
    });
  })()`);
  const entry = (descriptions: (string | null)[], version: string, title: string, strong: string | null = null) =>
    [descriptions, "UL", version, version, "target", title, strong];
  const deleted = (item: string) => entry([item, null], old, "参照文書（旧版）");
  const added = (item: string) => entry([null, item], latest, "参照文書（新版）");
  for (const { id, before, after } of groups.filter(({ id }) => id !== "sentence")) {
    assert.deepEqual(await inspect(id), [...before.map(deleted), ...after.map((item) => added(item))], id);
  }
  assert.deepEqual(await inspect("sentence"),
    [deleted("別の画面を開く"), entry(["画面を確認する", "画面を確認する。次へ進む"], latest, "参照文書（新版）", "次へ進む")],
    "本文が残った項目だけ共通参照になる");
});

test("Chromium: 単独・連続の文末記号で追記した参照は共通になり、項目名の内部にあるピリオドでは共通にならない", options, async (t) => {
  const root = await scratch(t);
  const { session, edit, html } = await workspace(root);
  const guide = join(edit, "guide.md");
  const target = join(edit, "target.md");
  const sentences = [
    ...([["exclamation", "!"], ["period", "."], ["question", "?"]] as const).map(([id, mark]) => ({
      id, removed: "Open a different screen", shared: "Check the display",
      extended: `Check the display${mark} **Then continue.**`,
    })),
    ...([["fullwidth-run", "！？", ""], ["ascii-run", "!?", " "], ["mixed-run", "!？", ""]] as const).map(([id, marks, gap]) => ({
      id, removed: "別の画面を開く", shared: `画面を確認する${marks}`,
      extended: `画面を確認する${marks}${gap}**次へ進む**`,
    })),
  ];
  const replacements = [
    { id: "mode", before: ["mode", "range"], after: ["mode.fast"] },
    { id: "version", before: ["v1", "v2"], after: ["v1.2"] },
    { id: "decimal", before: ["2", "3"], after: ["2.5"] },
  ];
  const text = (side: "before" | "after") => document("guide", "手引き", [
    ...sentences.map(({ id, removed, shared, extended }) => ({ id, before: [removed, shared], after: [extended] })),
    ...replacements,
  ].map(({ id, [side]: items }) => `## [${id}] ${id}\n\n${items.map((item) => `- [詳細](spec:target) ${item}`).join("\n")}`)
    .join("\n\n"));
  const titles = { before: "参照文書（旧版）", after: "参照文書（新版）" };
  await session.start();
  await writeFile(guide, text("before"));
  await writeFile(target, document("target", titles.before));
  const old = await publish(session, "追記・置換の前");
  await session.start();
  await writeFile(guide, text("after"));
  await writeFile(target, document("target", titles.after));
  const latest = await publish(session, "文末記号で追記・ピリオドを含む項目へ置換");

  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const page = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const open = (from: string, to: string) => browser.open(origin, "/index.html", `#${new URLSearchParams({ from, to, page })}`);
  const links = (id: string) => `Array.from(document.querySelector('main [data-heading="${id}"]').closest("section")
    .querySelectorAll('li > a[data-ref="target"]'))`;
  const inspect = (id: string) => browser.evaluate(`${links(id)}.map(link => {
    const destination = new URLSearchParams(link.hash.slice(1));
    return [(${itemDescriptions})(link), link.closest("ul")?.tagName,
      link.closest("[data-side]")?.getAttribute("data-side"), destination.get("side"), destination.get("id")];
  })`);
  const entry = (descriptions: (string | null)[], version: string) => [descriptions, "UL", version, version, "target"];
  const follow = (id: string, item: string) => browser.evaluate(`new Promise(resolve => {
    addEventListener("hashchange", () => {
      const route = new URLSearchParams(location.hash.slice(1));
      const heading = document.querySelector("main h1[data-scroll-target]");
      resolve([route.get("side"), route.get("id"), heading && (${versionTexts})(heading)]);
    }, { once: true });
    ${links(id)}.find(link => (${itemDescriptions})(link).includes(${JSON.stringify(item)})).click();
  })`);
  const checkDirection = async (reversed: boolean) => {
    const [from, to] = reversed ? [latest, old] : [old, latest];
    const comparedTitles = reversed ? [titles.after, titles.before] : [titles.before, titles.after];
    await open(from, to);
    for (const { id, removed, shared, extended } of sentences) {
      const versions = [shared, extended.replaceAll("**", "")];
      assert.deepEqual(await inspect(id), [
        entry(reversed ? [null, removed] : [removed, null], old),
        entry(reversed ? versions.reverse() : versions, to),
      ],
        `${id}: ${from} → ${to}`);
    }
    for (const { id, before, after } of replacements) {
      const older = before.map((item) => entry(reversed ? [null, item] : [item, null], old));
      const newer = after.map((item) => entry(reversed ? [item, null] : [null, item], latest));
      assert.deepEqual(await inspect(id), reversed ? [...newer, ...older] : [...older, ...newer], id);
    }
    for (const { id, removed, shared, extended } of sentences.filter(({ id }) => id === "exclamation" || id === "fullwidth-run")) {
      await open(from, to);
      assert.deepEqual(await follow(id, removed), [old, "target", comparedTitles], `${id}: 別項目の参照を保持`);
      await open(from, to);
      assert.deepEqual(await follow(id, reversed ? shared : extended.replaceAll("**", "")),
        [to, "target", comparedTitles], `${id}: 共通参照は比較先へ遷移`);
    }
  };
  await checkDirection(false);
  await checkDirection(true);
});

test("Chromium: 単一差分本文から版別に参照し、左右の置換と戻るで比較条件と表示を保つ", options, async (t) => {
  const root = await scratch(t);
  const { session, edit, html } = await workspace(root);
  const guide = join(edit, "guide.md");
  const text = (changed: string, extraId: string) => document("guide", "手引き", [
    "## [section] 使い方", "", changed, "", "[共通参照](spec:target)",
    "", "[右を置き換える](decisions:third-choice)", "", `## [${extraId}] 版固有見出し`,
  ].join("\n"));
  const target = (label: string) => document("target", `参照 ${label}`, [
    "## [target-notes] 備考：設計判断", "### [choice] 判断", "",
    `判断本文 ${label}。[次の判断](decisions:third-choice)`,
    "", `受付は午${label === "旧" ? "前" : "後"}です。[受付の詳細](decisions:third-choice)`,
  ].join("\n"));
  const third = document("third", "追加の参照", "## [third-notes] 備考：設計判断\n### [third-choice] 次の判断\n\n判断の本文");
  await session.start();
  await writeFile(guide, text("[変更前参照](decisions:choice)", "old-only"));
  await writeFile(join(edit, "target.md"), target("旧"));
  await writeFile(join(edit, "third.md"), third);
  const old = await publish(session, "旧版");
  await session.start();
  await writeFile(guide, text("[変更後参照](decisions:choice)", "new-only"));
  await writeFile(join(edit, "target.md"), target("新"));
  const latest = await publish(session, "新しい版");
  // 現編集では参照先を取り除き、比較先の共通リンクが保存版へフォールバックしないことを後で確認する。
  await rm(join(edit, "target.md"));
  await session.html();

  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const guideKey = (await session.restoreRevision(old)).ids.find(({ id }) => id === "guide")!.shortId;
  const compare = (from: string, to: string) => `#${new URLSearchParams({ from, to, page: guideKey })}`;
  await browser.open(origin, "/index.html", compare(old, latest));
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  const links = await browser.evaluate(`Array.from(document.querySelectorAll("main a"), a =>
    [a.textContent, a.closest("[aria-label]")?.getAttribute("aria-label") ?? null])`);
  assert.deepEqual(links, [["変更前参照", `変更前: ${old}`], ["変更後参照", `変更後: ${latest}`],
    ["共通参照", null], ["右を置き換える", null]]);
  const expectedChecks = ["guide", "section", "new-only"].map((id) => `${id} の ${latest} をチェック`);
  const referenceChecks = ["target", "target-notes", "choice"].map((id) => `${id} の ${latest} をチェック`);
  const choices = `document.querySelectorAll('main a[data-ref="choice"]')`;
  const selectedTitles: [string, string] = ["参照 旧", "参照 新"];
  const targetPaints = new Map<string, PaintedRun[]>();
  const checkSharedTarget = async (index: number, to: string, context: string) => {
    const pane = article(index);
    assert.equal(await browser.evaluate(`Array.from(document.querySelectorAll("${pane} p:not(.change-note)"))
      .flatMap(p => Array.from(p.textContent.matchAll(/判断本文/g))).length`), 1, `${context}: 共通本文は一度だけ`);
    const links = `document.querySelectorAll('${pane} a[data-ref="third-choice"]')`;
    assert.deepEqual(await browser.evaluate(`Array.from(${links}, a => a.textContent.trim())`),
      ["次の判断", "受付の詳細"], `${context}: 各段落の共通リンクは一度ずつ`);
    assert.deepEqual(await browser.evaluate(`Array.from(${links}, a => a.dataset.version)`), [to, to],
      `${context}: 共通リンクは比較先で解決`);
    assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll("${pane} p"))
      .filter(p => p.textContent.includes("受付は")).map(p => [
        p.textContent.trim(), (${versionTexts})(p),
      ])`), to === latest
      ? [["受付は午前後です。受付の詳細", ["受付は午前です。受付の詳細", "受付は午後です。受付の詳細"]]]
      : [["受付は午後前です。受付の詳細", ["受付は午後です。受付の詳細", "受付は午前です。受付の詳細"]]],
      `${context}: 独立した共通語句がない置換も共通本文は一度だけ`);
  };
  const checkTarget = async (context: string, index = 1, id = "choice") => {
    await comparedReference(browser, old, latest, selectedTitles, id, context, index);
    targetPaints.set(context, await readReferencePaint(browser, `${article(index)} p:not(.change-note)`));
  };
  assert.deepEqual(await browser.evaluate(articleChecks), [expectedChecks]);
  assert.equal(await browser.evaluate(`document.querySelector("#viewer-back").disabled`), true);

  assert.equal(await browser.evaluate(refSide(`${choices}[0]`)), old, "変更前リンクは比較元で解決");
  await browser.evaluate(`${choices}[0].click()`);
  await checkTarget("変更前リンクから同一項目の比較を開く");
  await checkSharedTarget(1, latest, "右欄");
  assert.deepEqual(await browser.evaluate(articleChecks), [expectedChecks, referenceChecks]);
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  const common = `document.querySelector('main a[data-ref="target"]')`;
  await browser.hover('main a[data-ref="target"]');
  assert.deepEqual(await browser.evaluate(`(() => {
    const preview = document.querySelector("#preview");
    return [preview.hidden, preview.querySelector("h1").textContent, preview.querySelectorAll("input").length];
  })()`), [false, "参照 新", 0]);
  const previewIds = () => browser.evaluate(`(() => {
    const preview = document.querySelector("#preview");
    return [preview.hidden, preview.innerText.trim().split(/\\s+/), Array.from(preview.querySelectorAll("h1,h2,h3"), heading =>
      ["::before", "::after"].every(part => ["none", "normal", '""'].includes(getComputedStyle(heading, part).content)))];
  })()`);
  const expectedPreview = [false, ["参照", "新", "備考：設計判断", "判断"], [true, true, true]];
  assert.deepEqual(await previewIds(), expectedPreview, "プレビューはIDを表示しない");
  await browser.hover("#preview h1");
  assert.equal(await browser.evaluate(`document.querySelector("#preview h1").matches(":hover")`), true);
  assert.deepEqual(await previewIds(), expectedPreview, "プレビューの見出しを実際にホバーしてもIDを表示しない");
  assert.equal(await browser.evaluate(refSide(common)), latest, "共通リンクのプレビューは比較先で解決");
  await browser.evaluate(`document.querySelector("#preview h1").click()`);
  await checkTarget("プレビュークリックで文書全体の比較を開く", 1, "target");
  await headingIdAbove(browser, "main article:nth-of-type(2) h3", "choice");
  assert.deepEqual(await browser.evaluate(articleChecks), [expectedChecks, referenceChecks]);
  await browser.evaluate(clickRef(1, "third-choice"));
  await checkTarget("右から次の参照を開いても元の右列は比較のまま左へ", 0, "target");
  await comparedReference(browser, old, latest, ["追加の参照", "追加の参照"], "third-choice", "右から次の参照");
  await referencePaint(browser, `${article(1)} p`, [], "変更なしの本文は取り消さない");
  assert.match(await browser.evaluate<string>(`document.querySelector("${article(1)} [data-scroll-target]")
    .closest("section").querySelector(".change-note").innerText`), /仕様自身に変更なし/);
  await browser.hover("#viewer-index");
  await headingIdAbove(browser, "main article:first-of-type h3", "choice");
  assert.deepEqual(await browser.evaluate(articleChecks), [referenceChecks,
    ["third", "third-notes", "third-choice"].map(id => `${id} の ${latest} をチェック`)]);
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  await checkTarget("右からの遷移を戻る", 1, "target");
  await browser.evaluate(clickRef(0, "third-choice"));
  assert.deepEqual(await browser.evaluate(columns), ["手引き", "追加の参照"]);
  await comparedReference(browser, old, latest, ["追加の参照", "追加の参照"], "third-choice", "左から開くと右だけ置換");
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  await checkTarget("置換から戻る", 1, "target");
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  assert.deepEqual(await browser.evaluate(`[document.querySelector("#viewer-from").value,
    document.querySelector("#viewer-to").value, document.querySelector("#viewer-back").disabled]`), [old, latest, true]);
  assert.equal(await browser.evaluate(refSide(`${choices}[1]`)), latest, "変更後リンクは比較先で解決");
  await browser.evaluate(`${choices}[1].click()`);
  await checkTarget("変更後リンクからも同一項目の比較を開く");
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  const direct = await browser.evaluate(`new Promise(resolve => {
    window.addEventListener("hashchange", () => {
      const route = new URLSearchParams(location.hash.slice(1));
      const heading = document.querySelector("main h1[data-scroll-target]");
      resolve([route.get("from"), route.get("to"), route.get("side"), route.get("id"),
        document.querySelectorAll("main article").length, heading && (${versionTexts})(heading)]);
    }, { once: true });
    ${common}.click();
  })`);
  assert.deepEqual(direct, [old, latest, latest, "target", 1, ["参照 旧", "参照 新"]],
    "spec参照は比較条件を保った単一本文の参照先ページへ遷移し、比較先のIDを指す");
  await checkSharedTarget(0, latest, "直接spec遷移の左欄");
  targetPaints.set("直接spec遷移の左欄", await readReferencePaint(browser, `${article(0)} p:not(.change-note)`));

  await browser.open(origin, "/index.html", compare(latest, old));
  assert.deepEqual(await browser.evaluate(articleChecks), [expectedChecks]);
  await browser.evaluate(clickRef(0, "choice"));
  await comparedReference(browser, latest, old, ["参照 新", "参照 旧"], "choice", "逆方向の右欄");
  await checkSharedTarget(1, old, "逆方向の右欄");
  await referencePaint(browser, `${article(1)} p:not(.change-note)`,
    [removedPaint("新"), addedPaint("旧"), removedPaint("後"), addedPaint("前")], "逆方向の右欄");
  await browser.open(origin, "/index.html", compare(latest, "current"));
  await browser.hover('main a[data-ref="target"]');
  assert.match(await browser.evaluate<string>(`document.querySelector("#preview:not([hidden])").innerText`), /参照先が存在しません/);
  await browser.evaluate(clickRef(0, "target"));
  assert.match(await browser.evaluate<string>(`document.querySelector("#viewer-status").textContent`), /参照先が存在しません/);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  // 装飾の失敗があっても上の遷移・チェック・参照切れをすべて確認する。
  const expectedPaint = [removedPaint("旧"), addedPaint("新"), removedPaint("前"), addedPaint("後")];
  assert.deepEqual([...targetPaints], [...targetPaints.keys()].map(key => [key, expectedPaint]),
    "変更した文字だけを赤・緑にし、共通本文と共通参照は着色しない");
});

test("Chromium: 右欄の移動・削除を同一項目で照合し、別項目へ転送しない", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const fillers = Array.from({ length: 30 }, (_, i) => `本文欄をスクロールするための文章 ${i + 1}。`);
  const save = async (after: boolean) => {
    const record = (id: string, title: string, text: string) => `### [${id}] ${title}\n\n${text}`;
    const moved = record("moved", "配送方法", `配送は${after ? "鉄道" : "船便"}です。`);
    await Promise.all([
      writeFile(join(edit, "guide.md"), document("guide", "参照一覧", [
        after ? "[移動後](decisions:moved)" : "[移動前](decisions:moved)",
        `[切替](decisions:${after ? "replacement" : "retired"})`,
        "[移動元の文書](spec:source)",
        "[論点](questions:topic)",
      ].join("\n\n"))),
      writeFile(join(edit, "source.md"), document("source", "移動元文書", [
        "移動元の共通本文。", "## [source-notes] 備考：設計判断",
        record("kept", "維持する判断", "変更しない判断。"),
        ...(after ? [] : [moved, record("retired", "申請経路", "旧項目のみの本文。")]),
      ].join("\n\n"))),
      writeFile(join(edit, "destination.md"), document("destination", "移動先文書", [
        "移動先の共通本文。", ...fillers, "## [destination-notes] 備考：設計判断", ...(after ? [moved] : []),
        "## [questions] 未決定事項", "### [topic] 受付時間",
        `- **判断が必要な内容**: ${after ? "午後" : "午前"}に受け付けるか\n- **影響範囲**: 受付窓口\n- **備考**: 検討中`,
      ].join("\n\n"))),
      writeFile(join(edit, "replacement.md"), document("replacement-doc", "別項目の文書", [
        "## [replacement-notes] 備考：設計判断", record("replacement", "申請経路", "別項目のみの本文。"),
      ].join("\n\n"))),
    ]);
  };
  await session.start();
  await save(false);
  const old = await publish(session, "移動・削除前");
  await session.start();
  await save(true);
  const latest = await publish(session, "移動・削除後");
  const ids = (await session.restoreRevision(old)).ids;
  const key = (id: string) => ids.find((entry) => entry.id === id)!.shortId;
  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const open = (id: string, single = false) => browser.open(origin, "/index.html",
    `#${new URLSearchParams({ ...(!single ? { from: old } : {}), to: latest, page: key(id) })}`);
  const row = (index: number, id: string) => `${article(index)} section:has([data-heading="${id}"])`;
  const note = (index: number, id: string) => browser.evaluate<string | null>(
    `document.querySelector('${row(index, id)} > .change-note')?.textContent ?? null`);
  const paragraph = (index: number, id: string) => `${row(index, id)} p:not(.change-note)`;
  const anchor = (text: string) => `Array.from(document.querySelectorAll("${article(0)} a[data-ref]"))
    .find(a => a.textContent === ${JSON.stringify(text)})`;
  const hover = (text: string) => browser.evaluate(`(() => {
    (${anchor(text)}).dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    const preview = document.querySelector("#preview:not([hidden])");
    return [Array.from(preview.querySelectorAll("p"), p => p.textContent.trim()),
      preview.querySelectorAll('[class*="diff-"], input, .heading-id').length];
  })()`);
  const click = (text: string) => browser.evaluate(`(${anchor(text)}).click()`);
  const rightLanding = () => browser.evaluate(`(() => {
    const right = document.querySelector("${article(1)}");
    const heading = right.querySelector("[data-scroll-target]");
    const pane = right.getBoundingClientRect();
    const rect = heading.getBoundingClientRect();
    return [right.scrollTop > 0, rect.top >= pane.top && rect.bottom <= pane.bottom,
      document.querySelector("${article(0)}").scrollTop];
  })()`);
  const checkIncoming = async (index: number) => {
    assert.match(await note(index, "moved") ?? "", /移動元:\s*source\.md/);
    assert.deepEqual(await browser.evaluate(painted(paragraph(index, "moved"), "配送")), [[
      sharedPaint("配送は"), removedPaint("船便"), addedPaint("鉄道"), sharedPaint("です。"),
    ]], "移動先では共通部分を一度だけ描画し、内容変更だけに赤・緑を付ける");
  };
  const checkOutgoing = async (index: number) => {
    const moved = await note(index, "moved");
    assert.match(moved ?? "", /移動先:\s*destination\.md/);
    assert.doesNotMatch(moved ?? "", /項目は比較先で削除/);
    assert.match(await note(index, "retired") ?? "", /項目は比較先で削除/);
    assert.deepEqual(await browser.evaluate(painted(`${article(index)} p:not(.change-note)`,
      "移動元の共通", "変更しない判断", "配送", "旧項目のみ")), [
      [sharedPaint("移動元の共通本文。", false)], [sharedPaint("変更しない判断。", false)],
      [removedPaint("配送は船便です。")], [removedPaint("旧項目のみの本文。")],
    ], "移動・削除した項目だけを赤・取り消し線にする");
  };

  await t.test("移動元と移動先を左欄で描画する", async () => {
    await open("source");
    await checkOutgoing(0);
    await open("destination");
    await checkIncoming(0);
  });
  await t.test("両側の同一参照は単独版をホバーし、移動先文書の同一項目を右欄で開く", async () => {
    await open("guide");
    for (const [label, version, method] of [["移動前", old, "船便"], ["移動後", latest, "鉄道"]]) {
      assert.equal(await browser.evaluate(refSide(anchor(label))), version);
      assert.deepEqual(await hover(label), [[`配送は${method}です。`], 0], `${label}: 一つの版の内容のみ`);
      await click(label);
      await comparedReference(browser, old, latest, ["移動先文書", "移動先文書"], "moved", label);
      assert.deepEqual(await rightLanding(), [true, true, 0], `${label}: 右欄だけスクロールして移動した見出しを表示`);
      await checkIncoming(1);
      await browser.evaluate(backButton);
    }
  });
  await t.test("プレビューから移動元を開き、旧リンクは類似見出しの別項目に転送しない", async () => {
    await open("guide");
    assert.deepEqual(await hover("移動元の文書"), [["移動元の共通本文。"], 0]);
    await browser.evaluate(`document.querySelector("#preview p").click()`);
    await comparedReference(browser, old, latest, ["移動元文書", "移動元文書"], "source", "移動元文書");
    await checkOutgoing(1);
    await browser.evaluate(backButton);
    const links = (id: string) => `document.querySelector('${article(0)} a[data-ref="${id}"]')`;
    assert.equal(await browser.evaluate(refSide(links("retired"))), old);
    await browser.evaluate(`${links("retired")}.click()`);
    await comparedReference(browser, old, latest, ["移動元文書", "移動元文書"], "retired", "項目削除");
    await checkOutgoing(1);
    await browser.evaluate(backButton);
    assert.equal(await browser.evaluate(refSide(links("replacement"))), latest);
    await browser.evaluate(`${links("replacement")}.click()`);
    await comparedReference(browser, old, latest, ["別項目の文書", "別項目の文書"], "replacement", "別項目");
  });
  await t.test("questions: の比較表示と単独閲覧で論点3項目を読める", async () => {
    const labels = ["判断が必要な内容", "影響範囲", "備考"];
    const texts = () => browser.evaluate<string[]>(
      `Array.from(document.querySelectorAll('${row(1, "topic")} li'), li => li.innerText)`);
    await open("guide");
    assert.equal(await browser.evaluate(refSide(anchor("論点"))), latest);
    await click("論点");
    await comparedReference(browser, old, latest, ["移動先文書", "移動先文書"], "topic", "論点");
    assert.deepEqual((await texts()).map(text => text.split(":")[0]), labels);
    await referencePaint(browser, `${row(1, "topic")} li`, [removedPaint("前"), addedPaint("後")], "論点の本文");
    await open("guide", true);
    await click("論点");
    assert.deepEqual(await browser.evaluate(columns), ["参照一覧", "移動先文書"]);
    const single = await browser.evaluate<string>(`document.querySelector("${article(1)}").innerText`);
    for (const text of ["移動先の共通本文。", "配送は鉄道です。", "午後に受け付けるか", ...labels]) assert.ok(single.includes(text), text);
    assert.doesNotMatch(single, /船便|午前/);
    await referencePaint(browser, `${article(1)} p, ${article(1)} li`, [], "単独閲覧は差分なし");
  });
});

test("Chromium: 分離した見出しの解決側へ着地し、再利用した正式IDを同一項目と扱わない", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const paragraphs = (prefix: string) => Array.from({ length: 34 }, (_, i) => `${prefix} ${i + 1}。`);
  const save = async (phase: "old" | "retired" | "new") => {
    const old = phase === "old";
    const link = (label: string, id: string) => `[${label}](decisions:${id})`;
    const record = "### [reused] 同じ正式IDの判断";
    await Promise.all([
      writeFile(join(edit, "guide.md"), document("guide", "手引き", [
        link(old ? "変更前の判断" : "変更後の判断", "split"), link("共通の判断", "split"),
        ...(phase === "retired" ? [] : [link(old ? "廃止前の参照" : "再利用後の参照", "reused")]),
      ].join("\n\n"))),
      writeFile(join(edit, "source.md"), document("source", "旧項目の文書", [
        "## [source-notes] 備考：設計判断", ...(old ? [record, "旧項目にだけある本文。"] : []),
        "### [kept] 維持する判断", "変更しない本文。",
      ].join("\n\n"))),
      writeFile(join(edit, "target.md"), document("target", "新項目の文書", [
        ...paragraphs("前置き"),
        "## [target-notes] 備考：設計判断",
        `### [split] ${old ? "旧側の見出し" : "新側の見出し"}`,
        // 十分な数の全置換段落を同じ節に置き、見出しまで同じ一要素に重ねない比較を作る。
        ...paragraphs(old ? "旧版の案内" : "新版の手続き"),
        ...(phase === "new" ? [record, "再利用後の項目にだけある本文。"] : []),
      ].join("\n\n"))),
    ]);
  };
  await session.start();
  await save("old");
  const old = await publish(session, "廃止前");
  await session.start();
  await save("retired");
  const retired = await publish(session, "正式IDを廃止");
  await session.start();
  await save("new");
  const latest = await publish(session, "正式IDを別項目に再利用");
  const beforeIds = (await session.restoreRevision(old)).ids;
  const afterIds = (await session.restoreRevision(latest)).ids;
  const page = beforeIds.find(({ id }) => id === "guide")!.shortId;
  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const open = () => browser.open(origin, "/index.html", `#${new URLSearchParams({ from: old, to: latest, page })}`);
  const anchor = (label: string) => `Array.from(document.querySelectorAll('${article(0)} a[data-ref]'))
    .find(a => a.textContent === ${JSON.stringify(label)})`;
  const click = (label: string) => browser.evaluate(`(${anchor(label)}).click()`);
  const right = article(1);

  await t.test("CREV-002: 旧・新・共通リンクが分離した見出しの解決側へ着地する", async () => {
    await open();
    const landings: number[] = [];
    for (const [label, side, title] of [
      ["変更前の判断", old, "旧側の見出し"],
      ["変更後の判断", latest, "新側の見出し"],
      ["共通の判断", latest, "新側の見出し"],
    ]) {
      assert.equal(await browser.evaluate(refSide(anchor(label))), side, `${label}: 解決側`);
      await click(label);
      await comparedReference(browser, old, latest, ["新項目の文書", "新項目の文書"], "split", label);
      const headings = `${right} [data-heading="split"]`;
      assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll('${headings}'),
        h => [h.closest("[data-side]").dataset.side, h.textContent.trim()])`),
      [[old, "旧側の見出し"], [latest, "新側の見出し"]], `${label}: 旧新の見出しが独立して存在`);
      const landed = await browser.evaluate<{ focus: string[]; visible: boolean; left: number; right: number }>(`(() => {
        const pane = document.querySelector("${right}");
        const heading = pane.querySelector("[data-scroll-target]");
        const bounds = pane.getBoundingClientRect();
        const rect = heading.getBoundingClientRect();
        return { focus: [heading.closest("[data-side]").dataset.side, heading.textContent.trim()],
          visible: rect.top >= bounds.top && rect.bottom <= bounds.bottom,
          left: document.querySelector("${article(0)}").scrollTop, right: pane.scrollTop };
      })()`);
      assert.deepEqual(landed.focus, [side, title], `${label}: 正式IDだけでなく解決側の見出しへ着地`);
      assert.ok(landed.visible && landed.right > 0, `${label}: 右欄をスクロールして対象見出しを表示`);
      assert.equal(landed.left, 0, `${label}: 左欄は不動`);
      landings.push(landed.right);
      await browser.evaluate(backButton);
    }
    assert.ok(landings[1] > landings[0], "旧新の見出しに対する実際のスクロール位置を区別する");
    assert.equal(landings[2], landings[1], "共通参照と変更後参照は同じ位置に着地する");
  });

  await t.test("CREV-003: 同じ正式IDでも短縮IDが異なる新項目に転送しない", async () => {
    const fromId = beforeIds.find(({ id }) => id === "reused")?.shortId;
    const toId = afterIds.find(({ id }) => id === "reused")?.shortId;
    assert.ok(fromId && toId && fromId !== toId, "同じ正式IDの短縮IDは旧新で異なる");
    assert.ok(!(await session.restoreRevision(retired)).ids.some(({ id }) => id === "reused"), "間の公開版で廃止済み");
    await open();
    for (const [label, version, title, text, opposite] of [
      ["廃止前の参照", old, "旧項目の文書", "旧項目にだけある本文。", "再利用後の項目にだけある本文。"],
      ["再利用後の参照", latest, "新項目の文書", "再利用後の項目にだけある本文。", "旧項目にだけある本文。"],
    ]) {
      assert.equal(await browser.evaluate(refSide(anchor(label))), version, `${label}: 解決側`);
      await click(label);
      await comparedReference(browser, old, latest, [title, title], "reused", label);
      const row = `${right} section:has([data-scroll-target])`;
      assert.equal(await browser.evaluate(`document.querySelector("${right} [data-scroll-target]")
        .closest("[data-side]").dataset.side`), version, `${label}: 対象見出しの版`);
      assert.equal(await browser.evaluate(`document.querySelector("${row} [data-scroll-target] ~ p").textContent.trim()`), text);
      const paneText = await browser.evaluate<string>(`document.querySelector("${right}").innerText`);
      assert.ok(!paneText.includes(opposite), `${label}: 別項目の本文が混ざらない`);
      if (version === old) assert.match(paneText, /項目は比較先で削除/);
      await referencePaint(browser, `${row} [data-scroll-target] ~ p`,
        [version === old ? removedPaint(text) : addedPaint(text)], label);
      await browser.evaluate(backButton);
    }
  });
});

test("Chromium: 閲覧中のリサイズに短長の本文欄が追従し、戻ると表示の組ごとの位置を復元する", options, async (t) => {
  const { session, edit, html } = await workspace(await scratch(t));
  const paragraphs = Array.from({ length: 24 }, (_, i) => `スクロール用の本文 ${i + 1}。`).join("\n\n");
  await session.start();
  await writeFile(join(edit, "guide.md"), document("guide", "長い手引き",
    `[短い参照](decisions:short-item) / [長い参照](decisions:long-item)\n\n${paragraphs}`));
  await writeFile(join(edit, "short.md"), document("short", "短い参照",
    "## [short-notes] 備考：設計判断\n### [short-item] 短い判断\n\n短い本文。"));
  await writeFile(join(edit, "long.md"), document("long", "長い参照", [
    paragraphs, "## [long-notes] 備考：設計判断", "### [long-item] 指定箇所",
    "[短い参照へ](decisions:short-item)", paragraphs,
  ].join("\n\n")));
  const latest = await publish(session, "本文欄の短長と移動");
  const page = (await session.restoreRevision(latest)).ids.find(({ id }) => id === "guide")!.shortId;
  const origin = await serve(t, new Map([["/index.html", html]]));
  const browser = await chromium(t, executable!);
  const geometry = () => browser.evaluate<{
    headerBottom: number; controlsOffset: number; viewportBottom: number;
    panes: { top: number; bottom: number; overflow: number; tailGap: number; tailSpacing: number }[];
  }>(`(() => {
    const top = id => document.querySelector(id).getBoundingClientRect().top;
    return {
      headerBottom: document.querySelector("header").getBoundingClientRect().bottom,
      controlsOffset: top("#viewer-to") - top("#viewer-from"), viewportBottom: innerHeight,
      panes: Array.from(document.querySelectorAll("main article"), pane => {
        const tail = pane.lastElementChild;
        const bounds = pane.getBoundingClientRect();
        const style = getComputedStyle(pane);
        return {
          top: bounds.top, bottom: bounds.bottom, overflow: pane.scrollHeight - pane.clientHeight,
          tailGap: bounds.bottom - tail.getBoundingClientRect().bottom,
          tailSpacing: parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth) +
            parseFloat(getComputedStyle(tail).marginBottom),
        };
      }),
    };
  })()`);
  const positions = () => browser.evaluate<number[]>(`[scrollY, ...Array.from(document.querySelectorAll("main article"), pane => pane.scrollTop)]`);
  const scroll = (column: number, offset: number) =>
    browser.evaluate(`document.querySelectorAll("main article")[${column}].scrollTop = ${offset}`);
  const back = () => browser.evaluate(`document.querySelector("#viewer-back").click()`);
  const assertMixed = (layout: Awaited<ReturnType<typeof geometry>>, size: string) => {
    const [long, short] = layout.panes;
    assert.equal(layout.panes.length, 2, `${size}: 左右の本文欄`);
    assert.ok(layout.panes.every(pane => Math.abs(pane.top - layout.headerBottom) <= 1),
      `${size}: 左右とも実際のヘッダーの直下から始まる`);
    assert.ok(long.overflow > 0 && Math.abs(long.bottom - layout.viewportBottom) <= 1,
      `${size}: 長い欄は残り高さを使い切って欄内スクロール`);
    assert.equal(short.overflow, 0, `${size}: 短い欄はスクロール不要`);
    assert.ok(short.bottom < long.bottom && Math.abs(short.tailGap - short.tailSpacing) <= 1,
      `${size}: 短い欄の末尾に余白を広げない`);
  };
  await browser.setViewport(740, 550);
  await browser.open(origin, "/index.html", `#${new URLSearchParams({ to: latest, page })}`);
  await browser.evaluate(clickRef(0, "short-item"));
  const mixedTitles = ["長い手引き", "短い参照"];
  assert.deepEqual(await browser.evaluate(columns), mixedTitles);
  const timeOrigin = await browser.evaluate("performance.timeOrigin");
  const wide = await geometry();
  assertMixed(wide, "740×550");

  await browser.setViewport(340, 490);
  // リサイズ通知とレイアウトの反映を待つ。ページや参照は開き直さない。
  assert.deepEqual(await browser.evaluate(`new Promise(resolve => requestAnimationFrame(() =>
    requestAnimationFrame(() => resolve([innerWidth, innerHeight, performance.timeOrigin]))))`),
  [340, 490, timeOrigin], "同じページを開いたまま表示領域の幅と高さを変更する");
  assert.deepEqual(await browser.evaluate(columns), mixedTitles, "リサイズで左右の表示を失わない");
  const narrow = await geometry();
  assert.ok(narrow.headerBottom > wide.headerBottom && narrow.controlsOffset > wide.controlsOffset + 10,
    "狭幅で版の選択欄が折り返し、ヘッダーが高くなる");
  assertMixed(narrow, "340×490");
  await scroll(0, 64);
  assert.deepEqual(await positions(), [0, 64, 0], "リサイズ後も長い左欄だけがスクロールする");
  await back();

  const pairedTitles = ["長い手引き", "長い参照"];
  await scroll(0, 48);
  await browser.evaluate(clickRef(0, "long-item"));
  assert.deepEqual(await browser.evaluate(columns), pairedTitles);
  const [pageY, leftY, landing] = await positions();
  assert.equal(pageY, 0);
  assert.equal(leftY, 48, "指定の判断を開いても左欄は動かない");
  assert.ok(landing > 0, "欄内をスクロールして指定の判断を開く");
  assert.equal(await browser.evaluate(`(() => {
    const right = document.querySelector("main article:nth-of-type(2)");
    const heading = right.querySelector('[data-heading="long-item"]');
    const pane = right.getBoundingClientRect();
    return heading.previousElementSibling.getBoundingClientRect().top >= pane.top - 1 &&
      heading.getBoundingClientRect().bottom <= pane.bottom;
  })()`), true, "右欄の表示範囲に指定箇所とそのIDが入る");
  await scroll(0, 96);
  assert.deepEqual(await positions(), [0, 96, landing], "左のスクロールは右とページを動かさない");
  await scroll(1, landing + 32);
  assert.deepEqual(await positions(), [0, 96, landing + 32], "右のスクロールは左とページを動かさない");
  await browser.evaluate(clickRef(1, "short-item"));
  assert.deepEqual(await browser.evaluate(columns), ["長い参照", "短い参照"]);
  assert.deepEqual(await positions(), [0, landing + 32, 0], "右から移った長い欄は左でも位置を保つ");
  await scroll(0, landing + 144);
  assert.deepEqual(await positions(), [0, landing + 144, 0], "移った左欄で別の位置まで読める");
  await back();
  assert.deepEqual(await browser.evaluate(columns), pairedTitles);
  assert.deepEqual(await positions(), [0, 96, landing + 32], "戻ると移動先での位置ではなく、元の組から離れた位置に戻る");
  await browser.evaluate(clickRef(0, "short-item"));
  assert.deepEqual(await browser.evaluate(columns), mixedTitles);
  assert.deepEqual(await positions(), [0, 96, 0], "左の参照から開くと左の位置はそのままで右だけ替わる");
  await back();
  assert.deepEqual(await browser.evaluate(columns), pairedTitles);
  assert.deepEqual(await positions(), [0, 96, landing + 32], "右だけを置き換えた場合も元の組の位置に戻る");
  await back();
  assert.deepEqual(await browser.evaluate(columns), ["長い手引き"]);
  assert.deepEqual(await positions(), [0, 48], "単独表示を離れた時の48に戻り、左右表示での96は引き継がない");
});

test("Chromium: チェックは版・プロジェクト・閲覧元ごとに保存され、改名の継続と廃止後の分離を守る", options, async (t) => {
  const root = await scratch(t);
  const firstRoot = join(root, "first");
  const relocated = join(root, "relocated");
  const first = await workspace(firstRoot);
  const other = await workspace(join(root, "other"));
  const initial = document("guide", "手引き", "## [item] 子見出し");
  async function publishInitial(project: typeof first) {
    await project.session.start();
    await writeFile(join(project.edit, "guide.md"), initial);
    return publish(project.session, "初版");
  }
  const v1 = await publishInitial(first);
  assert.equal(await publishInitial(other), v1);
  const mainKey = (await first.session.restoreRevision(v1)).ids.find(({ id }) => id === "guide")!.shortId;
  assert.equal((await other.session.restoreRevision(v1)).ids.find(({ id }) => id === "guide")!.shortId, mainKey);
  const pages = new Map([["/index.html", first.html], ["/other.html", other.html]]);
  const origin = await serve(t, pages);
  const differentOrigin = await serve(t, pages);
  const browser = await chromium(t, executable!);
  const route = (version: string, page = mainKey) => `#${new URLSearchParams({ to: version, page })}`;
  const state = (id: string) => browser.evaluate(`(() => {
    const p = document.querySelector('[data-heading="${id}"] .heading-check');
    const e = p?.querySelector("input");
    return e ? [e.checked, p.querySelector("small").textContent, e.disabled] : null;
  })()`);
  const toggle = (id: string) => browser.evaluate(`document.querySelector('[data-heading="${id}"] input').click()`);
  const sourceDirs = ["Draft", "Edit", "History"];
  const before = await files(firstRoot, sourceDirs);
  await browser.open(origin, "/index.html", route(v1));
  assert.deepEqual(await state("guide"), [false, "", false]);
  await toggle("guide");
  await toggle("item");
  assert.deepEqual(await state("guide"), [true, v1, false]);
  assert.deepEqual(await files(firstRoot, sourceDirs), before);
  await browser.open(differentOrigin, "/index.html", route(v1));
  assert.deepEqual(await state("guide"), [false, "", false]);
  await browser.open(origin, "/other.html", route(v1));
  assert.deepEqual(await state("guide"), [false, "", false]);

  await rename(firstRoot, relocated);
  const session = new EditingSession(relocated);
  await session.html();
  pages.set("/index.html", join(relocated, "Html", "index.html"));
  await browser.open(origin, "/index.html", route(v1));
  assert.deepEqual(await state("item"), [true, v1, false]);
  await session.start();
  await session.idRename([{ oldId: "item", newId: "renamed" }]);
  await rename(join(relocated, "Edit", "guide.md"), join(relocated, "Edit", "moved.md"));
  const v2 = await publish(session, "移動と改名");
  await browser.open(origin, "/index.html", route(v2));
  assert.deepEqual(await state("guide"), [false, v1, false]);
  assert.deepEqual(await state("renamed"), [false, v1, false]);
  await toggle("renamed");
  assert.deepEqual(await state("renamed"), [true, v2, false]);
  assert.deepEqual(await state("guide"), [false, v1, false], "子をチェックしても親は連動しない");
  await toggle("renamed");
  assert.deepEqual(await state("renamed"), [false, v1, false]);
  await browser.open(origin, "/index.html", route(v1));
  assert.equal(await state("item"), null, "過去版の単独表示はチェックできない");
  await browser.open(origin, "/index.html", route("current"));
  assert.equal(await state("renamed"), null, "現編集の単独表示はチェックできない");

  await session.start();
  await writeFile(join(relocated, "Edit", "moved.md"), document("guide", "手引き"));
  await publish(session, "子見出しを廃止");
  await session.start();
  await writeFile(join(relocated, "Edit", "moved.md"), initial);
  const v4 = await publish(session, "廃止した正式IDを再利用");
  await browser.open(origin, "/index.html", route(v4));
  assert.deepEqual(await state("item"), [false, "", false]);
  assert.deepEqual(await state("guide"), [false, v1, false]);
  // 初期化には成功し、その後の保存だけが失敗する条件。
  await browser.evaluate(`Storage.prototype.setItem = function () { throw new DOMException("Test quota", "QuotaExceededError"); }; void 0`);
  await toggle("guide");
  assert.deepEqual(await state("guide"), [false, v1, true]);
  assert.match(await browser.evaluate<string>(`document.querySelector("#storage-status").textContent`), /保存に失敗/);
  await browser.open(origin, "/index.html", route(v4));
  assert.deepEqual(await state("guide"), [false, v1, false]);
  await browser.open(origin, "/index.html", `${route(v2)}&from=${v1}`);
  assert.deepEqual(await browser.evaluate(articleChecks), [[]], "最新を含まない比較にチェック欄はない");
});
