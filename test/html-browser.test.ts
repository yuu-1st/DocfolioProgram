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
  for (const [id, item, side] of [["deletion", "A", "旧版"], ["deletion", "B", "新版"],
    ["reorder", "D", "新版"], ["reorder", "C", "新版"], ["reorder", "E", "新版"]]) {
    await click(id, item);
    assert.deepEqual(await browser.evaluate(columns), ["手引き", `参照文書（${side}）`], `項目${item}の解決先`);
    await back();
  }

  await open("current");
  assert.deepEqual(await occurrences("deletion"), [entry("A", old), entry("B", "current")]);
  // 旧版の同一リンクは利用できるが、比較先に属する共通リンクは旧版に解決しない。
  await click("deletion", "A");
  assert.deepEqual(await browser.evaluate(columns), ["手引き", "参照文書（旧版）"]);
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
    return [a.textContent, a.nextSibling?.textContent.trim(), li?.querySelector("strong")?.textContent ?? null,
      li?.firstElementChild === a, li?.parentElement?.tagName, li?.closest("[data-side]")?.getAttribute("data-side")];
  })`);
  const entry = (description: string, version: string, supplement: string | null = null) =>
    ["詳細", description, supplement, true, "UL", version];
  const link = (description: string) =>
    `${links}.find(a => a.nextSibling?.textContent.trim() === ${JSON.stringify(description)})`;
  const follow = (description: string) => browser.evaluate(`new Promise(resolve => {
    addEventListener("hashchange", () => {
      const route = new URLSearchParams(location.hash.slice(1));
      resolve([route.get("side"), route.get("id"), document.querySelector("main h1[data-scroll-target]")?.textContent.trim()]);
    }, { once: true });
    ${link(description)}.click();
  })`);

  await open(old, latest);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  assert.deepEqual(await occurrences(), [entry(descriptionA, old), entry(descriptionB, latest, "補足")]);
  assert.deepEqual(await follow(descriptionA), [old, "target", "参照文書（旧版）"], "削除された項目A");
  await open(old, latest);
  assert.deepEqual(await follow(descriptionB), [latest, "target", "参照文書（新版）"], "追記後も共通の項目B");

  await open(latest, old);
  assert.deepEqual(await occurrences(), [entry(descriptionA, old), entry(descriptionB, old)]);
  assert.deepEqual(await follow(descriptionB), [old, "target", "参照文書（旧版）"], "逆方向でも共通参照は比較先へ");
  await open(latest, old);
  assert.deepEqual(await follow(descriptionA), [old, "target", "参照文書（旧版）"], "逆方向で追加された項目Aも比較先へ");

  await rm(target);
  await session.html();
  await open(old, "current");
  assert.deepEqual(await occurrences(), [entry(descriptionA, old), entry(descriptionB, "current", "補足")]);
  const before = await browser.evaluate("location.hash");
  await browser.evaluate(`${link(descriptionB)}.click()`);
  assert.equal(await browser.evaluate("location.hash"), before, "参照切れの項目Bは旧版に遷移しない");
  assert.match(await browser.evaluate<string>(`document.querySelector("#viewer-status").textContent`), /参照先が存在しません/);
  assert.deepEqual(await follow(descriptionA), [old, "target", "参照文書（旧版）"], "現編集との比較でも項目Aの参照は有効");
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
      return [item?.textContent.slice(link.textContent.length).trim(), item?.parentElement?.tagName,
        item?.closest("[data-side]")?.getAttribute("data-side"), destination.get("side"), destination.get("id"),
        document.querySelector("#preview h1")?.textContent, item?.querySelector("strong")?.textContent ?? null];
    });
  })()`);
  const entry = (item: string, version: string, title: string, strong: string | null = null) =>
    [item, "UL", version, version, "target", title, strong];
  const deleted = (item: string) => entry(item, old, "参照文書（旧版）");
  const added = (item: string, strong?: string) => entry(item, latest, "参照文書（新版）", strong);
  for (const { id, before, after } of groups.filter(({ id }) => id !== "sentence")) {
    assert.deepEqual(await inspect(id), [...before.map(deleted), ...after.map((item) => added(item))], id);
  }
  assert.deepEqual(await inspect("sentence"),
    [deleted("別の画面を開く"), added("画面を確認する。次へ進む", "次へ進む")], "本文が残った項目だけ共通参照になる");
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
  const description = `link => link.parentElement.textContent.slice(link.textContent.length).trim()`;
  const inspect = (id: string) => browser.evaluate(`${links(id)}.map(link => {
    const destination = new URLSearchParams(link.hash.slice(1));
    return [(${description})(link), link.closest("ul")?.tagName,
      link.closest("[data-side]")?.getAttribute("data-side"), destination.get("side"), destination.get("id")];
  })`);
  const entry = (item: string, version: string) => [item, "UL", version, version, "target"];
  const follow = (id: string, item: string) => browser.evaluate(`new Promise(resolve => {
    addEventListener("hashchange", () => {
      const route = new URLSearchParams(location.hash.slice(1));
      resolve([route.get("side"), route.get("id"), document.querySelector("main h1[data-scroll-target]")?.textContent.trim()]);
    }, { once: true });
    ${links(id)}.find(link => (${description})(link) === ${JSON.stringify(item)}).click();
  })`);
  const checkDirection = async (reversed: boolean) => {
    const [from, to] = reversed ? [latest, old] : [old, latest];
    await open(from, to);
    for (const { id, removed, shared, extended } of sentences) {
      assert.deepEqual(await inspect(id), [entry(removed, old), entry(reversed ? shared : extended.replaceAll("**", ""), to)],
        `${id}: ${from} → ${to}`);
    }
    for (const { id, before, after } of replacements) {
      const older = before.map((item) => entry(item, old));
      const newer = after.map((item) => entry(item, latest));
      assert.deepEqual(await inspect(id), reversed ? [...newer, ...older] : [...older, ...newer], id);
    }
    for (const { id, removed, shared, extended } of sentences.filter(({ id }) => id === "exclamation" || id === "fullwidth-run")) {
      await open(from, to);
      assert.deepEqual(await follow(id, removed), [old, "target", titles.before], `${id}: 別項目の参照を保持`);
      await open(from, to);
      assert.deepEqual(await follow(id, reversed ? shared : extended.replaceAll("**", "")),
        [to, "target", reversed ? titles.before : titles.after], `${id}: 共通参照は比較先へ遷移`);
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
  assert.deepEqual(await browser.evaluate(articleChecks), [expectedChecks]);
  assert.equal(await browser.evaluate(`document.querySelector("#viewer-back").disabled`), true);

  await browser.evaluate(clickRef(0, "choice")); // DOM順で変更前のリンク
  assert.deepEqual(await browser.evaluate(columns), ["手引き", "参照 旧"]);
  assert.deepEqual(await browser.evaluate(articleChecks), [expectedChecks, []]);
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  const common = `document.querySelector('main a[data-ref="target"]')`;
  await browser.evaluate(`${common}.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))`);
  assert.deepEqual(await browser.evaluate(`(() => {
    const preview = document.querySelector("#preview");
    return [preview.hidden, preview.querySelector("h1").textContent, preview.querySelectorAll("input").length];
  })()`), [false, "参照 新", 0]);
  await browser.evaluate(`document.querySelector("#preview h1").click()`);
  assert.deepEqual(await browser.evaluate(columns), ["手引き", "参照 新"]);
  const recentChecks = await browser.evaluate<string[][]>(articleChecks);
  assert.equal(recentChecks[1].length, 3);
  await browser.evaluate(clickRef(1, "third-choice"));
  assert.deepEqual(await browser.evaluate(columns), ["参照 新", "追加の参照"]);
  assert.deepEqual((await browser.evaluate<string[][]>(articleChecks))[0], recentChecks[1]);
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  assert.deepEqual(await browser.evaluate(columns), ["手引き", "参照 新"]);
  await browser.evaluate(clickRef(0, "third-choice"));
  assert.deepEqual(await browser.evaluate(columns), ["手引き", "追加の参照"]);
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  assert.deepEqual(await browser.evaluate(columns), ["手引き", "参照 新"]);
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
  assert.deepEqual(await browser.evaluate(`[document.querySelector("#viewer-from").value,
    document.querySelector("#viewer-to").value, document.querySelector("#viewer-back").disabled]`), [old, latest, true]);
  await browser.evaluate(`document.querySelectorAll('main a[data-ref="choice"]')[1].click()`);
  assert.deepEqual(await browser.evaluate(columns), ["手引き", "参照 新"]);
  await browser.evaluate(`document.querySelector("#viewer-back").click()`);
  const direct = await browser.evaluate(`new Promise(resolve => {
    window.addEventListener("hashchange", () => {
      const route = new URLSearchParams(location.hash.slice(1));
      resolve([route.get("side"), route.get("id"), document.querySelectorAll("main article").length,
        Array.from(document.querySelectorAll("main h1"), h => h.textContent.trim()).includes("参照 新")]);
    }, { once: true });
    ${common}.click();
  })`);
  assert.deepEqual(direct, [latest, "target", 1, true], "spec参照は右列ではなく比較先の参照先ページへ遷移する");

  await browser.open(origin, "/index.html", compare(latest, old));
  assert.deepEqual(await browser.evaluate(articleChecks), [expectedChecks]);
  await browser.open(origin, "/index.html", compare(latest, "current"));
  await browser.evaluate(clickRef(0, "target"));
  assert.match(await browser.evaluate<string>(`document.querySelector("#viewer-status").textContent`), /参照先が存在しません/);
  assert.deepEqual(await browser.evaluate(columns), ["手引き"]);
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
