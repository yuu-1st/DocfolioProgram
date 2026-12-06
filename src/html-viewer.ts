import type { HtmlContent, HtmlDocument, HtmlSection } from "./html-content.js";
import type { createHtmlDiff } from "./html-diff.js";

/** 生成時に関数本体を同梱する。実行時はブラウザーの DOM と生成データだけに依存する。 */
export function mountHtmlViewer(renderDiagrams: (root: ParentNode) => void, detailedDiff: typeof createHtmlDiff): void {
  const data = JSON.parse(document.getElementById("docfolio-data")!.textContent!) as HtmlContent;
  const versions = [...data.revisions, "current"];
  const list = document.getElementById("documents")!;
  const columns = document.getElementById("columns")!;
  const back = document.querySelector<HTMLButtonElement>("#viewer-back")!;
  const to = document.querySelector<HTMLSelectElement>("#viewer-to")!;
  const from = document.querySelector<HTMLSelectElement>("#viewer-from")!;
  const status = document.getElementById("viewer-status")!;
  const storageStatus = document.getElementById("storage-status")!;
  const preview = document.getElementById("preview")!;
  const storageKey = `docfolio:heading-check:${data.projectId}`;
  const checks = new Set<string>();
  let storage: Storage | undefined;
  let canWriteChecks = false;
  let previewTimer: number | undefined;
  let previewSource: HTMLAnchorElement | undefined;

  interface Location { page?: string; from?: string; to: string; side?: string; id?: string }
  interface Destination { version: string; doc: HtmlDocument; section: HtmlSection }
  interface ComparisonFocus { id?: string; side?: string; reference?: boolean }
  interface Column { body: HTMLElement; id?: string }
  interface Display { left: Column; right?: Column }
  interface ScrollPositions { left: number; right?: number }
  let route: Location;
  let display: Display | undefined;
  const history: { display: Display; positions: ScrollPositions }[] = [];
  const documentsByVersion = new Map(data.sides.map((side) =>
    [side.version, new Map(side.documents.map((doc) => [doc.key, doc]))]));
  const destinations = new Map(data.sides.map(({ version, documents }) => [version, new Map(
    documents.flatMap((doc) => doc.sections.map((section) => [section.id, { version, doc, section }] as const)),
  )]));
  const destinationsByShortId = new Map([...destinations].map(([version, entries]) => [version, new Map(
    [...entries.values()].flatMap((entry) => entry.section.shortId ? [[entry.section.shortId, entry] as const] : []),
  )]));
  const checkBoxes = new WeakMap<HTMLInputElement, { shortId: string; versionText: HTMLElement }>();
  const markup = new WeakMap<HtmlDocument, HTMLElement>();
  const newestFirst = [...data.revisions].reverse();

  /** 画面表示名にだけ現在の編集内容のラベルを使う。 */
  function label(version: string): string {
    return version === "current" ? "現在の編集内容" : version;
  }

  /** 保存可否を調べる。ファイル閲覧の場合はストレージへアクセスしない。 */
  function initializeStorage(): void {
    if (!/^https?:$/.test(location.protocol)) {
      storageStatus.textContent = "チェック状態を保存できません。HTTP(S) で開いてください。";
      return;
    }
    try {
      const local = window.localStorage;
      storage = local;
      const probe = `${storageKey}:probe:${Math.random()}`;
      local.setItem(probe, "");
      local.removeItem(probe);
      canWriteChecks = true;
    } catch {
      storageStatus.textContent = "ブラウザーの保存領域を利用できないため、チェックを保存できません。";
    }
  }

  /** 同じ短縮IDでも、保存版ごとの状態は独立して保持する。 */
  function checkKey(version: string, shortId: string): string {
    return `${storageKey}:${version}:${shortId}`;
  }

  /** 保存領域を読み直し、別のタブや版で行ったチェックも反映する。 */
  function isChecked(version: string, shortId: string): boolean {
    const key = checkKey(version, shortId);
    if (storage) {
      try {
        if (storage.getItem(key) === "1") checks.add(key);
        else checks.delete(key);
      } catch {
        storage = undefined;
        canWriteChecks = false;
        storageStatus.textContent = "ブラウザーの保存領域を読み取れません。チェック操作を無効にしました。";
      }
    }
    return checks.has(key);
  }

  /** 最後に操作した時刻ではなく、版の公開順で表示を決める。 */
  function syncChecks(): void {
    const inputs: HTMLInputElement[] = [];
    for (const input of columns.querySelectorAll("input[type=checkbox]")) {
      if (!(input instanceof HTMLInputElement)) continue;
      const binding = checkBoxes.get(input);
      if (!binding) continue;
      inputs.push(input);
      const lastChecked = newestFirst.find((version) => isChecked(version, binding.shortId));
      input.checked = lastChecked !== undefined && lastChecked === data.latest;
      binding.versionText.textContent = lastChecked ?? "";
    }
    for (const input of inputs) input.disabled = !canWriteChecks;
  }

  /** 保存成功後だけ状態を更新し、失敗時は既存表示に戻す。 */
  function toggle(input: HTMLInputElement): void {
    const binding = checkBoxes.get(input);
    if (!binding || !canWriteChecks || !storage || !data.latest) return;
    const key = checkKey(data.latest, binding.shortId);
    try {
      if (input.checked) {
        storage.setItem(key, "1");
        checks.add(key);
      } else {
        storage.removeItem(key);
        checks.delete(key);
      }
    } catch {
      canWriteChecks = false;
      storageStatus.textContent = "チェック状態の保存に失敗しました。操作を無効にしました。";
    }
    syncChecks();
  }

  /** チェック欄は表示中の最新公開版の見出しにだけ付ける。 */
  function addCheck(heading: HTMLElement, section: HtmlSection | undefined): void {
    if (!section?.shortId) return;
    const panel = document.createElement("span");
    const versionText = document.createElement("small");
    const box = document.createElement("input");
    panel.className = "heading-check";
    box.type = "checkbox";
    box.setAttribute("aria-label", `${section.id} の ${data.latest} をチェック`);
    checkBoxes.set(box, { shortId: section.shortId, versionText });
    box.addEventListener("change", () => toggle(box));
    panel.append(versionText, box);
    heading.prepend(panel);
  }

  /** 本文の見出し文字列や参照用の属性には手を加えず、正式IDを別行に置く。 */
  function addHeadingId(heading: HTMLElement, id: string): void {
    const line = document.createElement("small");
    line.className = "heading-id";
    line.textContent = id;
    heading.before(line);
  }

  /** 生成器がエスケープした HTML だけを DOM として取り込む。 */
  function source(doc: HtmlDocument): HTMLElement {
    const cached = markup.get(doc);
    if (cached) return cached;
    const template = document.createElement("template");
    template.innerHTML = doc.html;
    const element = document.createElement("div");
    element.append(template.content);
    markup.set(doc, element);
    return element;
  }

  /** 正式IDと一致する見出しを、列・版をまたがずに探す。 */
  function findHeading(root: ParentNode, id: string): HTMLElement | undefined {
    return [...root.querySelectorAll<HTMLElement>("[data-heading]")].find((item) => item.dataset.heading === id);
  }

  /** 対象の見出し自身と、直後の見出しまでの本文を全体の DOM から切り出す。 */
  function sectionBody(doc: HtmlDocument, id: string, includePreamble: boolean): DocumentFragment {
    const root = source(doc);
    const headings = [...root.querySelectorAll<HTMLElement>("[data-heading]")];
    const index = headings.findIndex((heading) => heading.dataset.heading === id);
    const range = document.createRange();
    range.selectNodeContents(root);
    if (index < 0) return document.createDocumentFragment();
    if (index > 0 || !includePreamble) range.setStartBefore(headings[index]);
    if (headings[index + 1]) range.setEndBefore(headings[index + 1]);
    return range.cloneContents();
  }

  /** 選択条件と、必要なら比較側・正式IDをページの URL に保持する。 */
  function url({ page, from: base, to: target, side, id }: Location): string {
    const params = new URLSearchParams({ to: target });
    if (base) params.set("from", base);
    if (page) params.set("page", page);
    if (side && id) {
      params.set("side", side);
      params.set("id", id);
    }
    return `#${params}`;
  }

  /** 文書内の参照を、本文の比較側が決めたリンク先に結び付ける。 */
  function decorate(root: ParentNode, version: string): void {
    for (const link of root.querySelectorAll<HTMLAnchorElement>("a[data-ref]")) {
      link.dataset.version = link.closest<HTMLElement>("[data-side]")?.dataset.side ?? version;
      const target = destination(link);
      if (target && link.dataset.kind === "spec") {
        link.href = url({ ...route, page: target.doc.key, side: target.version, id: target.section.id });
      } else {
        link.setAttribute("href", "#");
      }
    }
  }

  /** 比較元・比較先の決定は DOM 構築時に行い、別版へのフォールバックはしない。 */
  function destination(link: HTMLAnchorElement): Destination | undefined {
    if (link.dataset.error) return undefined;
    return destinations.get(link.dataset.version ?? "")?.get(link.dataset.ref ?? "");
  }

  /** 単独の閲覧では一つの版のMarkdown全体を表示する。 */
  function fullDocument(version: string, doc: HtmlDocument, id?: string): Column {
    const body = document.createElement("article");
    body.append(...[...source(doc).childNodes].map((node) => node.cloneNode(true)));
    decorate(body, version);
    if (version === data.latest) {
      for (const section of doc.sections) {
        const heading = findHeading(body, section.id);
        if (heading) addCheck(heading, section);
      }
    }
    for (const heading of body.querySelectorAll<HTMLElement>("[data-heading]")) {
      addHeadingId(heading, heading.dataset.heading!);
    }
    return { body, id };
  }

  /** 比較で片側にしかない節を、変更されていない後続の節の手前に残す。 */
  function order(before: readonly HtmlSection[], after: readonly HtmlSection[],
    beforeToAfter: ReadonlyMap<string, string>): { before?: string; after?: string }[] {
    const missing = new Map<string | undefined, string[]>();
    let next: string | undefined;
    for (let i = before.length - 1; i >= 0; i--) {
      const id = before[i].id;
      const match = beforeToAfter.get(id);
      if (match) next = match;
      else {
        const group = missing.get(next) ?? [];
        group.push(id);
        missing.set(next, group);
      }
    }
    const afterToBefore = new Map([...beforeToAfter].map(([oldId, newId]) => [newId, oldId]));
    return [
      ...after.flatMap(({ id }) => [
        ...(missing.get(id) ?? []).reverse().map((oldId) => ({ before: oldId })),
        { before: afterToBefore.get(id), after: id },
      ]),
      ...(missing.get(undefined) ?? []).reverse().map((oldId) => ({ before: oldId })),
    ];
  }

  /** 正式IDの改名と参照切れは別に扱い、本文の同一性には使わない。 */
  function blockKey(node: ChildNode): string {
    if (!(node instanceof Element)) return `text:${node.textContent}`;
    const copy = node.cloneNode(true) as Element;
    copy.removeAttribute("data-heading");
    for (const heading of copy.querySelectorAll("[data-heading]")) heading.removeAttribute("data-heading");
    const broken = [...copy.querySelectorAll("a[data-error]")];
    if (copy.matches("a[data-error]")) broken.push(copy);
    for (const link of broken) {
      link.removeAttribute("data-error");
      link.removeAttribute("class");
    }
    return copy.outerHTML;
  }

  /** 余分な改行を除き、差分の位置を決める本文ノードだけを得る。 */
  function contentNodes(root: ParentNode): ChildNode[] {
    return [...root.childNodes].filter((node) => node.nodeType !== Node.TEXT_NODE || node.textContent?.trim());
  }

  /** アンカー自身と、その表示に影響する参照先側の診断を区別する。 */
  function isReference(node: ChildNode): node is HTMLAnchorElement {
    return node instanceof HTMLAnchorElement && node.matches("a[data-ref]");
  }

  /** 参照がない枝は、構造対応を探す必要がない。 */
  function containsReference(node: ChildNode): boolean {
    return isReference(node) || (node instanceof Element && node.querySelector("a[data-ref]") !== null);
  }

  /** 項目名や行の先頭セルなど、共通リンクより位置を特定しやすい本文を得る。 */
  function leadingContext(node: ChildNode): string | undefined {
    if (!(node instanceof Element) || node.matches("a")) return undefined;
    const leading = node.matches("tr") ? node.firstElementChild : node;
    if (!leading) return undefined;
    const beforeLink = document.createRange();
    beforeLink.selectNodeContents(leading);
    const link = leading.querySelector("a[data-ref]");
    if (link) beforeLink.setEndBefore(link);
    const text = beforeLink.toString().trim();
    return text ? `${node.tagName}:${text}` : undefined;
  }

  const contextSeparator = /^(?:[、；]|\p{Sentence_Terminal}+)$/u;

  function contextUnits(text: string): string[] {
    const units: string[] = [];
    let start = 0;
    for (const { 0: unit, index } of text.matchAll(/\s+|[、；]|\p{Sentence_Terminal}+/gu)) {
      const end = index + unit.length;
      const whitespace = !unit.trim();
      // 文末記号は最大列を一単位として採否を決める。和文・全角の区切りを含む列なら
      // 後続に空白がなくても切り、それ以外は空白か本文末が続く場合だけ切る。
      if (!whitespace && end < text.length && !/\s/u.test(text[end])
        && !/[\u3000-\u303F\uFF00-\uFFEF]/u.test(unit)) continue;
      if (start < index) units.push(text.slice(start, index));
      if (!whitespace) units.push(unit);
      start = end;
    }
    if (start < text.length) units.push(text.slice(start));
    return units;
  }

  /** 参照の表示名を除き、参照間の本文を装飾に依存しない比較単位に分ける。 */
  function referenceContext(node: ChildNode): string[][] {
    if (!(node instanceof Element) || isReference(node) || !containsReference(node)) return [];
    const text = [""];
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (part) => part.parentElement?.closest("a[data-ref]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    for (let part = walker.nextNode(); part; part = walker.nextNode()) {
      if (part instanceof HTMLAnchorElement && part.matches("a[data-ref]")) text.push("");
      else if (part.nodeType === Node.TEXT_NODE) text[text.length - 1] += part.textContent ?? "";
    }
    return text.map(contextUnits);
  }

  /** 本文単位の境界で追記・削除された場合だけ、残った本文を照合根拠とする。 */
  function retainedContext(a: string[], b: string[]): number {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    const end = long.length - short.length;
    if (!short.every((unit, i) => unit === long[i]) && !short.every((unit, i) => unit === long[end + i])) return 0;
    return short.reduce((size, unit) => size + (contextSeparator.test(unit) ? 0 : unit.length), 0);
  }

  /** 同じ参照境界に残った本文で、片側への追記・削除も含めて構造の対応を補う。 */
  function contextMatches(before: ChildNode[], after: ChildNode[], paired: ReadonlyMap<number, number>,
    used: ReadonlySet<number>): [number, number][] {
    const pending = (nodes: ChildNode[], taken: (i: number) => boolean) => nodes.flatMap((node, i) => {
      const text = taken(i) ? [] : referenceContext(node);
      return text.some((units) => units.length > 0) ? [{ index: i, tag: node.nodeName, text }] : [];
    });
    const old = pending(before, (i) => paired.has(i));
    const next = pending(after, (j) => used.has(j));
    if (old.length * next.length > 250_000) return [];
    type Best = { index: number; score: number };
    const forward = new Map<number, Best>();
    const reverse = new Map<number, Best>();
    /** 同点なら順に選ばず、本文で区別できない組として残す。 */
    function record(best: Map<number, Best>, from: number, to: number, score: number): void {
      const previous = best.get(from);
      if (!previous || score > previous.score) best.set(from, { index: to, score });
      else if (score === previous.score) best.set(from, { index: -1, score });
    }
    for (const left of old) {
      for (const right of next) {
        if (left.tag !== right.tag || left.text.length !== right.text.length) continue;
        const score = left.text.reduce((total, units, i) => total + retainedContext(units, right.text[i]), 0);
        if (!score) continue;
        record(forward, left.index, right.index, score);
        record(reverse, right.index, left.index, score);
      }
    }
    return [...forward].flatMap(([i, { index: j }]) => reverse.get(j)?.index === i ? [[i, j]] : []);
  }

  /** 現在の兄弟階層で片側に一度だけ出るキーを得る。 */
  function uniquePositions(keys: readonly (string | undefined)[]): Map<string, number> {
    const positions = new Map<string, number>();
    for (const [index, key] of keys.entries()) {
      if (key !== undefined) positions.set(key, positions.has(key) ? -1 : index);
    }
    return positions;
  }

  /** 参照切れの有無を除き、段落内の参照の表記・種別・参照先を出現順に識別する。 */
  function paragraphReferences(node: ChildNode): string[] {
    return node instanceof HTMLParagraphElement ? [...node.querySelectorAll("a[data-ref]")].map(blockKey) : [];
  }

  /** 片側にしかない参照の境界を畳み、共通参照に対する本文の位置を保つ。 */
  function aroundSharedReferences(refs: string[], text: string[][], shared: ReadonlySet<string>): string[][] {
    const result = [[...text[0]]];
    for (const [i, ref] of refs.entries()) {
      if (shared.has(ref)) result.push([...text[i + 1]]);
      else result.at(-1)!.push(...text[i + 1]);
    }
    return result;
  }

  /** 一致境界の内側で、共通参照の位置と局所的な本文変更から段落を対応付ける。 */
  function paragraphMatches(before: ChildNode[], after: ChildNode[], oldGap: number[], newGap: number[],
    fixed: [number, number][]): [number, number][] {
    if (typeof Intl.Segmenter !== "function") return [];
    const candidates = (nodes: ChildNode[], gap: number[]) => gap.flatMap((index) => {
      const refs = paragraphReferences(nodes[index]);
      return refs.length ? [{ index, refs, positions: uniquePositions(refs), text: referenceContext(nodes[index]) }] : [];
    });
    const old = candidates(before, oldGap);
    const next = candidates(after, newGap);
    if (!old.length || !next.length || old.length * next.length > 250_000) return [];

    // 一般の語句の置換では、二語の比較単位で同じ語位置に残る完全な一語を手掛かりにする。
    const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
    const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const terms = new Map<string, string[]>();
    /** 比較単位が二語の複合語なら、構成語を再利用できるようにする。 */
    function compound(unit: string): string[] {
      const cached = terms.get(unit);
      if (cached) return cached;
      const parts = [...segmenter.segment(unit)];
      const words = parts.length === 2 && parts.every((part) => part.isWordLike) ? parts.map((part) => part.segment) : [];
      terms.set(unit, words);
      return words;
    }

    /** 同じ位置の共通本文を残す一書記素の置換かを調べる。 */
    function singleReplacement(left: string, right: string, retained: boolean): boolean {
      const a = [...graphemes.segment(left)].map(({ segment }) => segment);
      const b = [...graphemes.segment(right)].map(({ segment }) => segment);
      if (a.length !== b.length) return false;
      let replaced = false;
      for (const [i, unit] of a.entries()) {
        if (unit === b[i]) {
          retained ||= /[\p{L}\p{N}\p{S}]/u.test(unit);
        } else {
          if (replaced) return false;
          replaced = true;
        }
      }
      return replaced && retained;
    }

    /** 参照間の本文が同一か、残った文脈を伴う局所的な変更かを判定する。 */
    function localText(left: string[][], right: string[][], allowSame: boolean, uniqueRefs = false): boolean {
      let retained = false;
      let replacement: [string, string] | undefined;
      const aligned = left.every((units, i) => units.length === right[i]?.length && units.every((unit, j) => {
        const other = right[i][j];
        if (unit === other) {
          retained ||= !contextSeparator.test(unit);
          return true;
        }
        if (replacement) return false;
        replacement = [unit, other];
        return true;
      }));
      if (!aligned) return false;
      if (!replacement) return allowSame && retained;
      const [before, after] = replacement;
      const a = compound(before);
      const b = compound(after);
      // 句読点や共通リンクだけでは足りない。参照順が同じで各参照を一意に区別できる場合は、
      // 別の本文単位だけでなく、置換を含む単位の中で同じ位置に残った文字も根拠にする。
      return (a.length === 2 && b.length === 2 && a.some((word, k) => word === b[k])) ||
        (uniqueRefs && !contextSeparator.test(before) && !contextSeparator.test(after) &&
          singleReplacement(before, after, retained));
    }

    /** 共通アンカーを一意な順序で区別できる場合だけ、参照の増減を無視して本文を比較する。 */
    function sameContext(left: typeof old[number], right: typeof next[number]): boolean {
      if (left.refs.length === right.refs.length && left.refs.every((ref, i) => ref === right.refs[i])) {
        return localText(left.text, right.text, false, left.positions.size === left.refs.length);
      }
      const shared = new Set(left.refs.filter((ref) => right.positions.has(ref)));
      if (!shared.size || [...shared].some((ref) => left.positions.get(ref) === -1 || right.positions.get(ref) === -1)) return false;
      const oldOrder = left.refs.filter((ref) => shared.has(ref));
      const newOrder = right.refs.filter((ref) => shared.has(ref));
      return oldOrder.every((ref, i) => ref === newOrder[i]) &&
        localText(aroundSharedReferences(left.refs, left.text, shared), aroundSharedReferences(right.refs, right.text, shared), true);
    }

    // 本文と参照列に基づく候補であり、同じ構造を持つ削除・追加の編集意図までは判別できない。
    // 対応候補が複数ある場合は、出現順で一つに絞らない。
    const forward = new Map<number, number>();
    const reverse = new Map<number, number>();
    for (const left of old) {
      for (const right of next) {
        if (!sameContext(left, right)) continue;
        forward.set(left.index, forward.has(left.index) ? -1 : right.index);
        reverse.set(right.index, reverse.has(right.index) ? -1 : left.index);
      }
    }
    const proposed: [number, number][] = [...forward].filter(([i, j]) => reverse.get(j) === i);
    if (!proposed.length) return [];
    const ordered = [...fixed, ...proposed].sort(([i], [j]) => i - j);
    const limit: number[] = [];
    let min = Infinity;
    for (let k = ordered.length - 1; k >= 0; k--) {
      limit[k] = min;
      min = Math.min(min, ordered[k][1]);
    }
    let max = -1;
    // 既存の照合を動かさず、順序が競合する候補はどちらも推測で採用しない。
    return ordered.filter(([i, j], k) => {
      const matches = forward.get(i) === j && reverse.get(j) === i && max < j && j < limit[k];
      max = Math.max(max, j);
      return matches;
    });
  }

  /** 同じ構造に対応する部分をたどり、項目と共通参照の対応を集める。 */
  function commonReferences(before: ChildNode[], after: ChildNode[], pairs: Map<ChildNode, ChildNode>): void {
    if (!before.some(containsReference) || !after.some(containsReference)) return;
    const previous = new Map<number, number>();
    const used = new Set<number>();
    const oldKeys = before.map(blockKey);
    const newKeys = after.map(blockKey);
    /** 対応済みの項目・セルを他の出現と重ねない。 */
    function pair(i: number, j: number): void {
      previous.set(i, j);
      used.add(j);
    }
    // リンクは本文の位置を決めるアンカーにしない。同じ文言のリンクは複数箇所にあり得る。
    const contextKeys = (nodes: ChildNode[], keys: string[]) => nodes.map((node, i) =>
      isReference(node) ? undefined : node.nodeType === Node.TEXT_NODE ? `text:${node.textContent?.trim()}` : keys[i]);
    const oldContext = contextKeys(before, oldKeys);
    const newContext = contextKeys(after, newKeys);
    const boundaries = orderedMatches(oldContext, newContext);
    for (const [i, j] of boundaries) pair(i, j);
    // 順序が変わった項目も、本文全体または先頭の文脈が一意なら個別に対応付ける。
    for (const [left, right] of [[oldContext, newContext], [before.map(leadingContext), after.map(leadingContext)]]) {
      const oldPositions = uniquePositions(left);
      const newPositions = uniquePositions(right);
      for (const [key, i] of oldPositions) {
        const j = newPositions.get(key);
        if (i >= 0 && j !== undefined && j >= 0 && !previous.has(i) && !used.has(j)) pair(i, j);
      }
    }
    for (const [i, j] of contextMatches(before, after, previous, used)) pair(i, j);
    // 同じ段落内で参照の順序が変わっても、直前の本文が一意なら出現を特定できる。
    const inlineContext = (nodes: ChildNode[], keys: string[]) => uniquePositions(nodes.map((node, i) => {
      const previous = nodes[i - 1];
      const context = previous?.nodeType === Node.TEXT_NODE ? previous.textContent?.trim() : undefined;
      return context && isReference(node) ? JSON.stringify([context, keys[i]]) : undefined;
    }));
    const oldInline = inlineContext(before, oldKeys);
    const newInline = inlineContext(after, newKeys);
    for (const [key, i] of oldInline) {
      const j = newInline.get(key);
      if (i >= 0 && j !== undefined && j >= 0) {
        pair(i, j);
        pairs.set(before[i], after[j]);
      }
    }
    const repeatedTags = new Set<string>();
    for (const nodes of [before, after]) {
      const seen = new Set<string>();
      for (const node of nodes) {
        if (!["LI", "TR", "P"].includes(node.nodeName) || !containsReference(node)) continue;
        if (seen.has(node.nodeName)) repeatedTags.add(node.nodeName);
        seen.add(node.nodeName);
      }
    }
    let oldStart = 0;
    let newStart = 0;
    for (const [oldEnd, newEnd] of [...boundaries, [before.length, after.length]]) {
      const oldGap = before.slice(oldStart, oldEnd).map((_, i) => oldStart + i).filter((i) => !previous.has(i));
      const newGap = after.slice(newStart, newEnd).map((_, i) => newStart + i).filter((i) => !used.has(i));
      const oldElements = oldGap.filter((i) => before[i] instanceof Element && !isReference(before[i]));
      const newElements = newGap.filter((j) => after[j] instanceof Element && !isReference(after[j]));
      if (boundaries.length && oldElements.length && newElements.length) {
        const fixed: [number, number][] = [];
        for (let i = oldStart; i < oldEnd; i++) {
          const j = previous.get(i);
          if (j !== undefined && newStart <= j && j < newEnd) fixed.push([i, j]);
        }
        for (const [i, j] of paragraphMatches(before, after, oldElements, newElements, fixed)) pair(i, j);
      }
      if (oldElements.length === newElements.length) {
        for (const [k, i] of oldElements.entries()) {
          const j = newElements[k];
          const tag = before[i].nodeName;
          // 複数の項目があるときは、件数が同じでも削除と追加を位置だけで相殺しない。
          if (previous.has(i) || used.has(j) || tag !== after[j].nodeName || repeatedTags.has(tag)) continue;
          const oldRefs = paragraphReferences(before[i]);
          const newRefs = paragraphReferences(after[j]);
          // 同じ参照列や参照の増減だけでは、別段落の同名リンクを共通扱いしない。
          if (oldRefs.length && (oldRefs.length === newRefs.length
            ? oldRefs.every((ref, k) => ref === newRefs[k])
            : oldRefs.some((ref) => newRefs.includes(ref)))) continue;
          pair(i, j);
        }
      }
      const oldLinks = oldGap.filter((i) => isReference(before[i]));
      const newLinks = newGap.filter((j) => isReference(after[j]));
      const equivalent = (keys: string[], indices: number[]) => indices.map((i) => keys[i]);
      const oldLinkKeys = equivalent(oldKeys, oldLinks);
      const newLinkKeys = equivalent(newKeys, newLinks);
      const oldCounts = uniquePositions(oldLinkKeys);
      const newCounts = uniquePositions(newLinkKeys);
      const sameSequence = oldLinkKeys.length === newLinkKeys.length && oldLinkKeys.every((key, k) => key === newLinkKeys[k]);
      for (const [k, i] of oldLinks.entries()) {
        const key = oldKeys[i];
        // 件数の異なる同一リンクは本文の境界で区別できる場合にだけ共通とみなす。
        const next = newCounts.get(key) ?? -1;
        if (sameSequence || (oldCounts.get(key) === k && next >= 0)) {
          pairs.set(before[i], after[newLinks[sameSequence ? k : next]]);
        }
      }
      oldStart = oldEnd + 1;
      newStart = newEnd + 1;
    }
    for (const [i, j] of previous) {
      const oldNode = before[i];
      const newNode = after[j];
      if (oldNode instanceof Element && newNode instanceof Element && !isReference(oldNode) &&
          !isReference(newNode) && containsReference(oldNode) && containsReference(newNode)) {
        pairs.set(oldNode, newNode);
        commonReferences(contentNodes(oldNode), contentNodes(newNode), pairs);
      }
    }
  }

  /** 大きな変更でも、後方にある同一ブロックを索引から探して重ねる。 */
  function matchLargeChange(oldKeys: readonly (string | undefined)[], newKeys: readonly (string | undefined)[]): [number, number][] {
    const positions = new Map<string, number[]>();
    for (let j = 0; j < newKeys.length; j++) {
      const key = newKeys[j];
      if (key === undefined) continue;
      const matches = positions.get(key);
      if (matches) matches.push(j);
      else positions.set(key, [j]);
    }
    const matches: [number, number][] = [];
    let next = 0;
    for (let i = 0; i < oldKeys.length && next < newKeys.length; i++) {
      const key = oldKeys[i];
      const available = key === undefined ? undefined : positions.get(key);
      if (!available) continue;
      let low = 0;
      let high = available.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (available[mid] < next) low = mid + 1;
        else high = mid;
      }
      if (low < available.length) {
        matches.push([i, available[low]]);
        next = available[low] + 1;
      }
    }
    return matches;
  }

  /** 同じ兄弟階層で、内容の一致を位置の一致より先に判定する。 */
  function orderedMatches(oldKeys: readonly (string | undefined)[], newKeys: readonly (string | undefined)[]): [number, number][] {
    let start = 0;
    let oldEnd = oldKeys.length;
    let newEnd = newKeys.length;
    const matches: [number, number][] = [];
    while (start < Math.min(oldEnd, newEnd) && oldKeys[start] !== undefined && oldKeys[start] === newKeys[start]) {
      matches.push([start, start]);
      start++;
    }
    while (oldEnd > start && newEnd > start && oldKeys[oldEnd - 1] !== undefined && oldKeys[oldEnd - 1] === newKeys[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    for (const [i, j] of alignMiddle(oldKeys.slice(start, oldEnd), newKeys.slice(start, newEnd))) {
      matches.push([start + i, start + j]);
    }
    for (let i = oldEnd, j = newEnd; i < oldKeys.length; i++, j++) matches.push([i, j]);
    return matches;
  }

  /** 差分の中央部は最長の一致列を求め、巨大な入力だけ索引で近似する。 */
  function alignMiddle(oldKeys: readonly (string | undefined)[], newKeys: readonly (string | undefined)[]): [number, number][] {
    const m = oldKeys.length;
    const n = newKeys.length;
    const width = n + 1;
    if ((m + 1) * width > 250_000) return matchLargeChange(oldKeys, newKeys);
    const lengths = new Uint32Array((m + 1) * width);
    const equal = (i: number, j: number) => oldKeys[i] !== undefined && oldKeys[i] === newKeys[j];
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        const at = i * width + j;
        lengths[at] = equal(i, j) ? 1 + lengths[at + width + 1] : Math.max(lengths[at + width], lengths[at + 1]);
      }
    }
    const matches: [number, number][] = [];
    for (let i = 0, j = 0; i < m && j < n;) {
      const at = i * width + j;
      if (equal(i, j)) matches.push([i++, j++]);
      else if (lengths[at + width] >= lengths[at + 1]) i++;
      else j++;
    }
    return matches;
  }

  /** 変更前後を一つの本文に重ね、共通ブロックと共通参照は比較先だけに出す。 */
  function overlay(row: HTMLElement, oldPart: DocumentFragment, newPart: DocumentFragment, base: string, target: string): void {
    const oldNodes = contentNodes(oldPart);
    const newNodes = contentNodes(newPart);
    const pairs = new Map<ChildNode, ChildNode>();
    commonReferences(oldNodes, newNodes, pairs);
    const diff = detailedDiff(blockKey, orderedMatches, pairs, base, target,
      (oldCell, newCell) => commonReferences(contentNodes(oldCell), contentNodes(newCell), pairs));
    appendPart(row, diff.merge(oldNodes, newNodes), target);
  }

  /** DOM を壊さずに差分を装飾し、参照を該当の比較側へ束縛する。 */
  function appendPart(row: HTMLElement, nodes: readonly ChildNode[], version: string, change?: "added" | "deleted"): void {
    if (!nodes.length) return;
    const part = document.createElement("div");
    part.dataset.side = version;
    if (change) {
      const diff = detailedDiff(blockKey, orderedMatches, new Map(), version, version);
      part.append(...nodes.map((node) =>
        node.nodeType === Node.TEXT_NODE && !node.textContent?.trim() ? node : diff.whole(node, change)));
    } else {
      part.append(...nodes);
    }
    decorate(part, version);
    row.append(part);
  }

  /** 版の比較と同じ短縮IDの対応で、別文書も含めて同一項目を探す。 */
  function counterpart(section: HtmlSection, version: string): Destination | undefined {
    return section.shortId ? destinationsByShortId.get(version)?.get(section.shortId) : undefined;
  }

  /** compareRevisions の結果を使って、文書自身と各節の表示を組み立てる。 */
  function comparison(page: string, base: string, target: string, focus?: ComparisonFocus): Column {
    const body = document.createElement("article");
    const oldDoc = documentsByVersion.get(base)?.get(page);
    const newDoc = documentsByVersion.get(target)?.get(page);
    const oldSections = oldDoc?.sections ?? [];
    const newSections = newDoc?.sections ?? [];
    const oldById = new Map(oldSections.map((section) => [section.id, section]));
    const newById = new Map(newSections.map((section) => [section.id, section]));
    const comparison = data.comparisons.find(({ from, to }) => from === base && to === target)!;
    const byBefore = new Map(comparison.changes.map((change) => [change.before, change]));
    const byAfter = new Map(comparison.changes.map((change) => [change.after, change]));
    const removedDocument = !newDoc && oldDoc && `比較元にだけある文書（比較先で削除）: ${oldDoc.path}`;
    const oldToNew = new Map<string, string>();
    for (const section of oldSections) {
      const match = counterpart(section, target);
      if (match?.doc === newDoc && match) oldToNew.set(section.id, match.section.id);
    }
    for (const { before, after } of order(oldSections, newSections, oldToNew)) {
      const row = document.createElement("section");
      const oldSection = before ? oldById.get(before) : undefined;
      const newSection = after ? newById.get(after) : undefined;
      const incoming = !before && newSection ? counterpart(newSection, base) : undefined;
      const outgoing = !after && oldSection ? counterpart(oldSection, target) : undefined;
      const beforeId = before ?? incoming?.section.id;
      const beforeSource = before ? oldDoc : incoming?.doc;
      if (beforeId) row.dataset.before = beforeId;
      if (after) row.dataset.after = after;
      const focusBefore = focus?.side === base;
      const focused = focus?.id !== undefined && focus.id === (focusBefore ? beforeId : after);
      const change = before ? byBefore.get(before) : byAfter.get(after);
      if (beforeSource && beforeId && after && change?.changed) {
        overlay(row, sectionBody(beforeSource, beforeId, !incoming), sectionBody(newDoc!, after, true), base, target);
      } else if (after) {
        appendPart(row, [...sectionBody(newDoc!, after, true).childNodes], target, beforeId ? undefined : "added");
      } else if (before) {
        appendPart(row, [...sectionBody(oldDoc!, before, true).childNodes], base, "deleted");
      }
      // 差分の照合が済んでから、表示専用のID行を加える。
      const headings = [...row.querySelectorAll<HTMLElement>("[data-heading]")];
      for (const heading of headings) {
        const id = heading.dataset.heading!;
        if (change?.renamed && change.before && change.after && (id === change.before || id === change.after)) {
          addHeadingId(heading, `${change.before} → ${change.after}`);
          if (!heading.matches(".diff-added, .diff-deleted")) heading.classList.add("diff-modified");
        } else {
          addHeadingId(heading, id);
        }
      }
      const placement = outgoing ? `移動先: ${outgoing.doc.path}`
        : incoming ? `移動元: ${incoming.doc.path}`
        : change?.pathChanged && beforeSource && newDoc && `配置変更: ${beforeSource.path} → ${newDoc.path}`;
      const notes = [
        (!body.childElementCount || (focused && focus.reference)) && removedDocument,
        placement,
        before && !after && !outgoing && newDoc && "項目は比較先で削除",
        change?.renamed && "改名",
        change?.childChanged && "子項目に変更あり",
        beforeId && after && (change?.changed ? "仕様自身に変更あり" : focused && focus.reference && "仕様自身に変更なし"),
      ].filter(Boolean);
      if (notes.length) {
        const note = document.createElement("p");
        note.className = "change-note";
        note.textContent = notes.join(" ／ ");
        row.prepend(note);
      }
      const checkSection = data.latest === target ? newSection : data.latest === base ? oldSection ?? incoming?.section : undefined;
      if (checkSection) {
        const heading = headings.find((item) => item.dataset.heading === checkSection.id &&
          item.closest<HTMLElement>("[data-side]")?.dataset.side === data.latest) ?? headings[0];
        if (heading) addCheck(heading, checkSection);
      }
      if (focused) {
        const version = focusBefore ? base : target;
        const heading = headings.find((item) => item.closest<HTMLElement>("[data-side]")?.dataset.side === version) ?? headings[0];
        if (heading) heading.dataset.scrollTarget = focus.reference ? "reference" : "";
      }
      body.append(row);
    }
    return { body };
  }

  /** 左右の DOM を移し、この表示に渡された位置だけを復元する。 */
  function show(next: Display | undefined, focus?: Column, positions?: ScrollPositions): void {
    hidePreview();
    display = next;
    const bodies = next ? [next.left.body, ...(next.right ? [next.right.body] : [])] : [];
    columns.replaceChildren(...bodies);
    renderDiagrams(columns);
    columns.classList.toggle("two", bodies.length === 2);
    back.disabled = history.length === 0;
    syncChecks();
    if (next) {
      next.left.body.scrollTop = positions?.left ?? 0;
      if (next.right) next.right.body.scrollTop = positions?.right ?? 0;
    }
    if (focus) {
      const target = focus.body.querySelector("[data-scroll-target]") ??
        (focus.id && findHeading(focus.body, focus.id));
      if (target) {
        // ID行も見える位置へ、ページやもう一方の列を動かさずに移動する。
        const previous = target.previousElementSibling;
        let start = previous?.matches(".heading-id") ? previous : target;
        const note = target.getAttribute("data-scroll-target") === "reference"
          ? target.closest("section")?.querySelector(":scope > .change-note") : undefined;
        if (note && target.getBoundingClientRect().bottom - note.getBoundingClientRect().top <= focus.body.clientHeight) {
          start = note;
        }
        focus.body.scrollTop += start.getBoundingClientRect().top -
          focus.body.getBoundingClientRect().top - focus.body.clientTop;
      }
    }
  }

  /** 右側から開くと右を左に移し、左側からなら右だけを置き換える。 */
  function openReference(link: HTMLAnchorElement): void {
    const target = destination(link);
    if (!target || !display) {
      status.textContent = link.dataset.error ?? "参照先を開けません。";
      return;
    }
    // 同じ DOM が別の組に移っても、離れる時点の位置は履歴項目ごとに残す。
    const positions = { left: display.left.body.scrollTop, right: display.right?.body.scrollTop };
    history.push({ display, positions });
    const right = route.from ? referenceComparison(target, route.from, route.to)
      : fullDocument(target.version, target.doc, target.section.id);
    const left = display.right?.body.contains(link) ? display.right : display.left;
    show({ left, right }, right, { left: left.body.scrollTop });
  }

  /** 解決済みの参照先だけを追い、対応がない場合は所属していた文書の削除差分を開く。 */
  function referenceComparison(destination: Destination, base: string, target: string): Column {
    const { doc, section, version } = destination;
    const next = version === base ? counterpart(section, target) : destination;
    return comparison(next?.doc.key ?? doc.key, base, target, { id: section.id, side: version, reference: true });
  }

  /** ホバープレビューは対象自身の本文と、下位の見出しだけを並べる。 */
  function showPreview(link: HTMLAnchorElement): void {
    previewSource = link;
    preview.replaceChildren();
    const target = destination(link);
    if (target) {
      const { doc, section } = target;
      preview.append(sectionBody(doc, section.id, false));
      for (const lower of doc.sections.slice(doc.sections.indexOf(section) + 1)) {
        if (lower.depth <= section.depth) break;
        const heading = findHeading(source(doc), lower.id);
        if (heading) preview.append(heading.cloneNode(true));
      }
      for (const inner of preview.querySelectorAll("a")) {
        const text = document.createElement("span");
        text.append(...inner.childNodes);
        inner.replaceWith(text);
      }
    } else {
      preview.textContent = link.dataset.error ?? "参照先が存在しません。";
    }
    const bounds = link.getBoundingClientRect();
    const below = Math.max(0, innerHeight - bounds.bottom - 4);
    const above = Math.max(0, bounds.top - 4);
    const showAbove = below < 160 && above > below;
    preview.style.maxHeight = `min(45vh, ${showAbove ? above : below}px)`;
    preview.style.left = `${Math.max(4, Math.min(bounds.left, innerWidth - Math.min(480, innerWidth - 8) - 4))}px`;
    preview.hidden = false;
    renderDiagrams(preview);
    preview.style.top = `${showAbove ? Math.max(4, bounds.top - preview.offsetHeight) : bounds.bottom}px`;
  }

  /** DOM が切り替わる際に古いプレビューを持ち越さない。 */
  function hidePreview(): void {
    window.clearTimeout(previewTimer);
    preview.hidden = true;
    previewSource = undefined;
  }

  /** リンクとプレビュー間の短いポインター移動でプレビューを閉じない。 */
  function scheduleHide(): void {
    window.clearTimeout(previewTimer);
    previewTimer = window.setTimeout(hidePreview, 180);
  }

  /** URL を検証して版の選択と索引または本文を再構成する。 */
  function render(): void {
    const params = new URLSearchParams(location.hash.slice(1));
    const selected = params.get("to");
    const target = selected === null ? data.latest ?? "current" : versions.includes(selected) ? selected : "current";
    const base = params.get("from") ?? "";
    route = { page: params.get("page") ?? undefined, to: target, from: data.revisions.includes(base) && base !== target ? base : undefined,
      side: params.get("side") ?? undefined, id: params.get("id") ?? undefined };
    from.replaceChildren(new Option("単独の閲覧", ""), ...data.revisions.filter((version) => version !== target)
      .map((version) => new Option(label(version), version)));
    to.replaceChildren(...versions.filter((version) => version !== route.from).map((version) => new Option(label(version), version)));
    from.value = route.from ?? "";
    to.value = target;
    status.textContent = "";
    history.length = 0;
    list.replaceChildren();
    const targetDocs = documentsByVersion.get(target)!;
    const doc = route.page && targetDocs.get(route.page);
    const baseDocs = route.from && documentsByVersion.get(route.from);
    if (route.page && route.from && (doc || (baseDocs && baseDocs.has(route.page)))) {
      const left = comparison(route.page, route.from, target, route);
      show({ left }, left);
    } else if (doc) {
      const left = fullDocument(target, doc, route.id);
      show({ left }, left);
    } else {
      show(undefined);
      if (route.page) status.textContent = "選択中の版にこの文書はありません。別の版を選んでください。";
      const items = new Map(baseDocs || []);
      for (const [key, document] of targetDocs) items.set(key, document);
      for (const [page, item] of items) {
        const li = document.createElement("li");
        const link = document.createElement("a");
        link.href = url({ ...route, page, id: undefined });
        const change = route.from && (baseDocs && !baseDocs.has(page) ? "（追加）" : !targetDocs.has(page) ? "（削除）" : "");
        link.textContent = `${item.title} — ${item.path}${change || ""}`;
        li.append(link);
        list.append(li);
      }
      if (!items.size && !route.page) status.textContent = "選択中の版に表示する文書がありません。";
    }
    const index = document.querySelector<HTMLAnchorElement>("#viewer-index")!;
    index.href = url({ to: route.to, from: route.from });
  }

  back.addEventListener("click", () => {
    status.textContent = "";
    const previous = history.pop();
    show(previous?.display, undefined, previous?.positions);
  });
  from.addEventListener("change", () => { location.hash = url({ page: route.page, to: route.to, from: from.value }); });
  to.addEventListener("change", () => { location.hash = url({ page: route.page, to: to.value, from: route.from }); });
  columns.addEventListener("pointerover", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[data-ref]");
    if (link) {
      window.clearTimeout(previewTimer);
      if (link !== previewSource) showPreview(link);
    }
  });
  columns.addEventListener("pointerout", (event) => {
    const link = (event.target as Element).closest("a[data-ref]");
    if (link && !(event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) scheduleHide();
  });
  columns.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[data-ref]");
    if (!link || (destination(link) && link.dataset.kind === "spec")) return;
    event.preventDefault();
    status.textContent = "";
    openReference(link);
  });
  preview.addEventListener("pointerenter", () => window.clearTimeout(previewTimer));
  preview.addEventListener("pointerleave", scheduleHide);
  preview.addEventListener("click", () => { if (previewSource) openReference(previewSource); });
  preview.addEventListener("keydown", (event) => {
    if (previewSource && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      openReference(previewSource);
    }
  });
  window.addEventListener("hashchange", render);
  window.addEventListener("storage", (event) => {
    if (event.storageArea === storage && (event.key === null || event.key.startsWith(`${storageKey}:`))) syncChecks();
  });
  initializeStorage();
  render();
}
