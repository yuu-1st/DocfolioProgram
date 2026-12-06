/** 比較画面に同梱する詳細表示器。解析済みの DOM を重ね、Markdown を再解釈しない。 */
export function createHtmlDiff(
  key: (node: ChildNode) => string,
  align: (before: readonly (string | undefined)[], after: readonly (string | undefined)[]) => [number, number][],
  pairs: ReadonlyMap<ChildNode, ChildNode>,
  base: string,
  target: string,
  matchCellReferences?: (before: HTMLTableCellElement, after: HTMLTableCellElement) => void,
) {
  type Change = "deleted" | "added";
  type Atom = { value: string | ChildNode; marks: Element[]; key: string };
  type Columns = {
    slots: readonly (readonly [number | undefined, number | undefined])[];
    matched: readonly (readonly [number, number])[];
  };
  type ChangedTable = { columns: Columns; score: number };
  const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;
  const words = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "word" }) : undefined;
  const atomic = "a, img, br, .katex, .katex-error";
  const containers = "ul, ol, table, thead, tbody, tr, blockquote";
  const blocks = `${containers}, p, pre, hr, h1, h2, h3, h4, h5, h6, .katex-display`;
  const leaf = "p, li, th, td, h1, h2, h3, h4, h5, h6";
  const opaque = ".katex-display, [data-mermaid], .raw-html";
  const lineEndings = new WeakMap<ChildNode, ChildNode>();
  const isElement = (node: ChildNode, selector: string): node is HTMLElement =>
    node instanceof HTMLElement && node.matches(selector);

  /** 画面に出る一文字を、結合文字を分断せずに分ける。 */
  function characters(text: string): string[] {
    return graphemes ? Array.from(graphemes.segment(text), ({ segment }) => segment) : Array.from(text);
  }

  /** 版を保持し、削除・追加の区別は本文の最小単位に付ける。 */
  function mark(element: HTMLElement, change: Change, legacy = false): HTMLElement {
    const version = change === "deleted" ? base : target;
    element.classList.add(legacy ? change : `diff-${change}`);
    element.dataset.side = version;
    element.setAttribute("aria-label", `${change === "deleted" ? "変更前" : "変更後"}: ${version === "current" ? "現在の編集内容" : version}`);
    return element;
  }

  /** 表示上の一文字を分け、書式と参照・数式のノードは不可分のまま保持する。 */
  function atoms(nodes: readonly ChildNode[], marks: Element[] = []): Atom[] {
    return nodes.flatMap((node): Atom[] => {
      if (node instanceof Text) {
        return characters(node.data).map((value) => ({ value, marks, key: JSON.stringify(value) }));
      }
      if (!(node instanceof Element) || node.matches(atomic)) return [{ value: node, marks, key: key(node) }];
      const nested = atoms([...node.childNodes], [...marks, node]);
      return nested.length ? nested : [{ value: node, marks, key: key(node) }];
    });
  }

  /** 同じ書式を連続する断片に一度だけ出力し、参照には元のノードを使う。 */
  function appendAtoms(root: ParentNode, parts: readonly Atom[]): void {
    let active: Element[] = [];
    const stack: (ParentNode & Node)[] = [root as ParentNode & Node];
    for (const { value, marks } of parts) {
      let shared = 0;
      while (shared < marks.length && marks[shared] === active[shared]) shared++;
      stack.length = shared + 1;
      for (const mark of marks.slice(shared)) {
        const shell = mark.cloneNode(false) as Element;
        stack.at(-1)!.append(shell);
        stack.push(shell);
      }
      const parent = stack.at(-1)!;
      if (typeof value !== "string") parent.append(value);
      else if (parent.lastChild instanceof Text) parent.lastChild.appendData(value);
      else parent.append(value);
      active = marks;
    }
  }

  /** 参照の対応は既存の照合結果を優先し、別の出現と文字列だけで混同しない。 */
  function inlineKeys(before: readonly Atom[], after: readonly Atom[]): [string[], string[]] {
    const own = new Map(after.map(({ value }, i) => [value, i]));
    const incoming = new Map<ChildNode, number>();
    const old = before.map(({ value, key }, i) => {
      if (typeof value === "string" || !isElement(value, "a[data-ref]")) return key;
      const match = pairs.get(value);
      const j = match === undefined ? undefined : own.get(match);
      if (match && j !== undefined) incoming.set(match, i);
      return `old-reference:${i}`;
    });
    const next = after.map(({ value, key }, j) =>
      typeof value !== "string" && isElement(value, "a[data-ref]")
        ? incoming.has(value) ? `old-reference:${incoming.get(value)}` : `new-reference:${j}`
        : key);
    return [old, next];
  }

  /** 部分差分の共通文字は比較先から取り、削除と追加だけをインラインで囲む。 */
  function inline(result: HTMLElement, before: readonly ChildNode[], after: readonly ChildNode[]): boolean {
    const old = atoms(before);
    const next = atoms(after);
    const [oldKeys, newKeys] = inlineKeys(old, next);
    const shared = new Set(newKeys.filter((item) => item.startsWith("old-reference:")));
    const matches = align(oldKeys, newKeys);
    const common = document.createDocumentFragment();
    let i = 0;
    let j = 0;
    const changed = (start: number, end: number, units: Atom[], change: Change) => {
      const keys = change === "deleted" ? oldKeys : newKeys;
      let run: Atom[] = [];
      const flush = () => {
        if (!run.length) return;
        result.append(common);
        const wrapper = mark(document.createElement(change === "deleted" ? "del" : "ins"), change);
        appendAtoms(wrapper, run);
        result.append(wrapper);
        run = [];
      };
      for (let i = start; i < end; i++) {
        const atom = units[i];
        if (shared.has(keys[i])) {
          // 順序が変わって一致列に入らなかった参照も、比較先に一度だけ出す。
          if (change === "added") { flush(); appendAtoms(common, [atom]); }
        } else if (typeof atom.value !== "string" && isElement(atom.value, ".katex, .katex-error")) {
          flush();
          result.append(common);
          const formula = mark(document.createElement("span"), change);
          formula.classList.add("diff-formula");
          appendAtoms(formula, [atom]);
          result.append(formula);
        } else run.push(atom);
      }
      flush();
    };
    for (let k = 0; k <= matches.length;) {
      const [a, b] = matches[k] ?? [old.length, next.length];
      changed(i, a, old, "deleted");
      changed(j, b, next, "added");
      k++;
      i = a + 1;
      j = b + 1;
      if (b === next.length) break;
      while (matches[k]?.[0] === i && matches[k]?.[1] === j) { k++; i++; j++; }
      appendAtoms(common, next.slice(b, j));
    }
    result.append(common);
    return shared.size > 0 || matches.some(([i]) => {
      const { value } = old[i];
      return typeof value === "string" ? /\S/u.test(value) : !isElement(value, "br");
    });
  }

  /** フェンス・インデントコードを行へ分け、末尾改行を空行と混同しない。 */
  function codeLines(code: Element): string[] {
    const lines = (code.textContent ?? "").split(/(?<=\n)/);
    return lines.filter(Boolean);
  }

  /** コードは一行を不可分に扱い、削除した行に直接装飾を付ける。 */
  function code(result: HTMLElement, before: Element | undefined, after: Element | undefined): void {
    const shell = (after ?? before)!.cloneNode(false) as HTMLElement;
    const old = before ? codeLines(before) : [];
    const next = after ? codeLines(after) : [];
    const append = (line: string, change?: Change) => {
      const span = document.createElement("span");
      span.className = "diff-code-line";
      if (change) mark(span, change);
      span.textContent = line;
      shell.append(span);
    };
    let i = 0;
    let j = 0;
    for (const [a, b] of [...align(old, next), [old.length, next.length]]) {
      while (i < a) append(old[i++], "deleted");
      while (j < b) append(next[j++], "added");
      if (j < next.length) append(next[j]);
      i++;
      j++;
    }
    result.append(shell);
  }

  /** 本文の改行を DOM のテキストと br から取り、リンクと数式は分割しない。 */
  function paragraphLines(root: HTMLElement): { content: HTMLElement; end?: ChildNode }[] {
    const lines: { content: HTMLElement; end?: ChildNode }[] = [{ content: document.createElement("span") }];
    const addLine = (end: ChildNode, marks: Element[]) => {
      lines.at(-1)!.end = end;
      const content = document.createElement("span");
      lines.push({ content });
      return marks.reduce<ParentNode>((parent, element) => {
        const copy = element.cloneNode(false) as Element;
        parent.append(copy);
        return copy;
      }, content);
    };
    /** 行をまたぐ強調などは、次の行で同じ書式を再開する。 */
    function visit(source: ParentNode, parent: ParentNode, marks: Element[]): ParentNode {
      for (const node of [...source.childNodes]) {
        if (node instanceof Text) {
          const parts = node.data.split("\n");
          for (const [i, text] of parts.entries()) {
            if (i) parent = addLine(document.createTextNode("\n"), marks);
            if (text) parent.append(text);
          }
        } else if (isElement(node, "br")) {
          parent = addLine(node, marks);
        } else if (node instanceof Element && !node.matches(atomic)) {
          const copy = node.cloneNode(false) as Element;
          parent.append(copy);
          parent = visit(node, copy, [...marks, node]).parentNode as ParentNode;
        } else parent.append(node);
      }
      return parent;
    }
    visit(root, lines[0].content, []);
    return lines;
  }

  /** マークアップを残したまま、行と項目の位置合わせに使う本文を得る。 */
  function textForMatch(node: ChildNode): string {
    if (!(node instanceof Element)) return node.textContent ?? "";
    const copy = node.cloneNode(true) as Element;
    for (const part of copy.querySelectorAll("a, .katex, .katex-error")) part.remove();
    return copy.textContent ?? "";
  }

  /** 境界で候補が一対一のとき、独立した共通ラベルではなく語の一部の一致を根拠に補う。 */
  function boundedReplacement(left: ChildNode, right: ChildNode): boolean {
    const textItem = "p, li, .diff-line";
    const incompatible = `${blocks}, ${atomic}`;
    if (!words || !isElement(left, textItem) || !isElement(right, textItem) || left.tagName !== right.tagName ||
        left.querySelector(incompatible) || right.querySelector(incompatible)) return false;
    const word = /^[\p{L}\p{N}\p{M}]+$/u;
    const a = left.textContent?.trim() ?? "";
    const b = right.textContent?.trim() ?? "";
    if (!word.test(a) || !word.test(b)) return false;
    const old = characters(a);
    const next = characters(b);
    const oldWords = Array.from(words.segment(a), ({ segment }) => segment);
    const newWords = Array.from(words.segment(b), ({ segment }) => segment);
    // 「旧版」と「現行版」の版は片側で語に含まれる。「廃止枠」と「新設枠」の枠は両側で独立し、
    // それだけでは別項目を置換とみなせない。どちらの場合も文字の表示は同じ inline 差分器が担当する。
    return (old[0] === next[0] && (oldWords[0] !== old[0] || newWords[0] !== next[0])) ||
      (old.at(-1) === next.at(-1) && (oldWords.at(-1) !== old.at(-1) || newWords.at(-1) !== next.at(-1)));
  }

  /** 同じ列に繰り返す値と、行を識別できる値を区別するための索引を作る。 */
  function rowCells(nodes: readonly ChildNode[]) {
    const keys = new Map<HTMLTableCellElement, string>();
    const counts: Map<string, number>[] = [];
    for (const node of nodes) {
      if (!(node instanceof HTMLTableRowElement)) continue;
      for (const [i, cell] of [...node.cells].entries()) {
        const value = key(cell);
        keys.set(cell, value);
        const column = counts[i] ??= new Map();
        column.set(value, (column.get(value) ?? 0) + 1);
      }
    }
    return { keys, counts };
  }

  /** 一意かつ同順の見出しで列を投影し、行の対応も根拠に表の候補を評価する。 */
  function changedColumns(left: HTMLTableElement, right: HTMLTableElement): ChangedTable | undefined {
    const old = Array.from(left.tHead?.rows[0]?.cells ?? [], key);
    const next = Array.from(right.tHead?.rows[0]?.cells ?? [], key);
    if (!old.length || !next.length || old.length === next.length) return undefined;
    const oldPositions = uniquePositions(old);
    const newPositions = uniquePositions(next);
    const anchors: [number, number][] = [];
    for (const [value, i] of oldPositions) {
      const j = newPositions.get(value);
      if (i < 0 || j === undefined || j < 0 ||
          !left.tHead!.rows[0].cells[i].textContent?.trim()) continue;
      if ((anchors.at(-1)?.[1] ?? -1) >= j) return undefined;
      anchors.push([i, j]);
    }
    if (!anchors.length) return undefined;
    const slots: Columns["slots"][number][] = [];
    const matched: [number, number][] = [];
    let a = 0;
    let b = 0;
    for (const [i, j] of [...anchors, [old.length, next.length]]) {
      // 複数の入替候補がある区間は位置で埋めず、同じ幅で見出しまで一致する場合のみ残す。
      if (i - a === j - b && old.slice(a, i).every((value, k) => value === next[b + k])) {
        while (a < i) {
          slots.push([a, b]);
          matched.push([a++, b++]);
        }
      } else {
        while (a < i) slots.push([a++, undefined]);
        while (b < j) slots.push([undefined, b++]);
      }
      if (i < old.length) {
        slots.push([i, j]);
        matched.push([i, j]);
      }
      a = i + 1;
      b = j + 1;
    }
    const columns = { slots, matched };
    const oldRows = Array.from(left.tBodies).flatMap((body) => [...body.rows]);
    const newRows = Array.from(right.tBodies).flatMap((body) => [...body.rows]);
    const score = 2 + matched.length / Math.max(old.length, next.length);
    if (!oldRows.length || !newRows.length) {
      return matched.length === Math.min(old.length, next.length) ? { columns, score } : undefined;
    }
    const oldCells = rowCells(oldRows);
    const newCells = rowCells(newRows);
    // 描画時と同じ照合で確定した行を、その行を識別したセルの得点で評価する。
    // 行を識別するセルと、変更内容を表示するセルは別でよい。
    let evidence = 0;
    for (const [i, j] of correspondence(oldRows, newRows, columns)) {
      const before = oldRows[i];
      const after = newRows[j];
      const exact = matched.every(([a, b]) => oldCells.keys.get(before.cells[a]) === newCells.keys.get(after.cells[b]));
      // 対応列の全体が一致する行は、均衡する反復行も比較に残す。
      // 全体一致しない行は、反復値を除いた通常の行照合の得点だけを使う。
      evidence += exact ? 1 : rowSimilarity(before, after, oldCells, newCells, columns) / matched.length;
    }
    return evidence ? { columns, score: score + evidence / Math.max(oldRows.length, newRows.length) } : undefined;
  }

  /** キーが一度だけ現れる位置を記録し、重複するキーを照合根拠から除く。 */
  function uniquePositions(keys: readonly string[]): Map<string, number> {
    const index = new Map<string, number>();
    for (const [i, value] of keys.entries()) index.set(value, index.has(value) ? -1 : i);
    return index;
  }

  /** 対応列の内容が丸ごと一致する行を、同じ行の出現数も維持できる場合に先に揃える。 */
  function projectedRows(before: readonly ChildNode[], after: readonly ChildNode[], columns: Columns,
    old: string[], next: string[]): [Array<string | undefined>, Array<string | undefined>] {
    const project = (nodes: readonly ChildNode[], side: 0 | 1, keys: string[]) => nodes.map((node, i) => {
      if (!(node instanceof HTMLTableRowElement)) return keys[i];
      const cells = columns.matched.map((column) => node.cells[column[side]]);
      return cells.some((cell) => cell.hasChildNodes()) ? `row:${JSON.stringify(cells.map(key))}` : undefined;
    });
    const left = project(before, 0, old);
    const right = project(after, 1, next);
    const balance = new Map<string, number>();
    for (const value of left) if (value !== undefined) balance.set(value, (balance.get(value) ?? 0) + 1);
    for (const value of right) if (value !== undefined) balance.set(value, (balance.get(value) ?? 0) - 1);
    const stable = (value: string | undefined) => value?.startsWith("row:") && balance.get(value) !== 0 ? undefined : value;
    return [left.map(stable), right.map(stable)];
  }

  /** 対応セルの端にまとまって残る本文の量を、行と表の照合で共通に評価する。 */
  function retainedCellText(left: HTMLTableCellElement, right: HTMLTableCellElement): number {
    const a = characters(textForMatch(left).trim());
    const b = characters(textForMatch(right).trim());
    const size = Math.min(a.length, b.length);
    let start = 0;
    let end = 0;
    while (start < size && a[start] === b[start]) start++;
    while (end < size - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    const retained = start + end;
    return Math.max(start, end) >= 2 && retained * 2 >= size ? 2 * retained / (a.length + b.length) : 0;
  }

  /** 対応列の一意な一致と、変更セルに残る本文を使う。表に共通する列計画があればずれを補う。 */
  function rowSimilarity(left: HTMLTableRowElement, right: HTMLTableRowElement,
    old: ReturnType<typeof rowCells>, next: ReturnType<typeof rowCells>, columns?: Columns): number {
    if (!columns && left.cells.length !== right.cells.length) return 0;
    const matched = columns?.matched ?? Array.from(left.cells, (_, i) => [i, i] as const);
    let score = 0;
    for (const [i, j] of matched) {
      const cell = left.cells[i];
      const other = right.cells[j];
      const value = old.keys.get(cell)!;
      if (value === next.keys.get(other)) {
        if (cell.hasChildNodes() && old.counts[i].get(value) === 1 && next.counts[j].get(value) === 1) score += 1;
        continue;
      }
      score += retainedCellText(cell, other);
    }
    return score;
  }

  /** 置換候補は同種の構造で、本文にも共通部分があるものに限定する。 */
  function similarity(left: ChildNode, right: ChildNode,
    oldRows: ReturnType<typeof rowCells>, newRows: ReturnType<typeof rowCells>, columns?: Columns): number {
    if (!(left instanceof HTMLElement) || !(right instanceof HTMLElement) ||
        left.matches(opaque) || right.matches(opaque)) return 0;
    if (left.hasAttribute("data-heading") && right.hasAttribute("data-heading")) return 2;
    if (left.tagName !== right.tagName) return 0;
    if (left.matches("th, td")) return 1;
    if (left instanceof HTMLTableElement && right instanceof HTMLTableElement &&
        left.tHead?.rows[0]?.cells.length !== right.tHead?.rows[0]?.cells.length) {
      return changedColumns(left, right)?.score ?? 0;
    }
    const container = left.matches(containers) && !left.matches("tr");
    const codeBlock = left.matches("pre") && left.firstElementChild?.matches("code") && right.firstElementChild?.matches("code");
    if (container || codeBlock) {
      // 隣り合う同種ブロックは、共通の見出し行・項目・コード行を同じタグより強い手掛かりとする。
      const old = codeBlock ? codeLines(left.firstElementChild!) : [...left.children].map(key);
      const next = codeBlock ? codeLines(right.firstElementChild!) : [...right.children].map(key);
      const common = align(old, next).length;
      if (common) return 2 + common / Math.max(old.length, next.length);
    }
    if (left instanceof HTMLTableRowElement && right instanceof HTMLTableRowElement) {
      return rowSimilarity(left, right, oldRows, newRows, columns);
    }
    const rightRefs = new Set(right.querySelectorAll("a[data-ref]"));
    if ([...left.querySelectorAll("a[data-ref]")].some((ref) => {
      const match = pairs.get(ref);
      return match instanceof HTMLAnchorElement && rightRefs.has(match);
    })) return 2;
    const leftRefs = [...left.querySelectorAll("a[data-ref]")].map(key);
    if (!container && leftRefs.length &&
        [...right.querySelectorAll("a[data-ref]")].some((ref) => leftRefs.includes(key(ref)))) return 0;
    const oldText = textForMatch(left);
    const newText = textForMatch(right);
    if (left.matches("p") && (oldText.includes("\n") || newText.includes("\n"))) {
      const oldLines = new Set(oldText.split("\n").map((line) => line.trim()).filter(Boolean));
      if (newText.split("\n").some((line) => oldLines.has(line.trim()))) return 1;
    }
    const a = Array.from(oldText.replace(/\s/gu, ""));
    const b = Array.from(newText.replace(/\s/gu, ""));
    const structural = container || codeBlock ? 0.25 : 0;
    if (!a.length || !b.length) return structural;
    const score = align(a, b).length;
    return score >= Math.min(2, a.length, b.length) && score * 2 >= Math.min(a.length, b.length)
      ? structural + score * 2 / (a.length + b.length) : structural;
  }

  /** 一致項目と既存の参照対応を先に固定し、残りの局所的な置換だけを補う。 */
  function correspondence(before: readonly ChildNode[], after: readonly ChildNode[], columns?: Columns): Map<number, number> {
    const old = before.map(key);
    const next = after.map(key);
    const exact = columns ? align(...projectedRows(before, after, columns, old, next)) : align(old, next);
    const result = new Map(exact);
    const used = new Set(result.values());
    const oldRows = rowCells(before);
    const newRows = rowCells(after);
    const afterIndex = new Map(after.map((node, i) => [node, i]));
    const pair = (i: number, j: number) => { result.set(i, j); used.add(j); };
    for (const [i, node] of before.entries()) {
      const match = pairs.get(node);
      const j = match === undefined ? undefined : afterIndex.get(match);
      // 列数変更時の表・行の対応は、参照位置だけでなく列とセルの根拠から判定する。
      if ((columns && node instanceof HTMLTableRowElement) ||
          (node instanceof HTMLTableElement && match instanceof HTMLTableElement &&
            node.tHead?.rows[0]?.cells.length !== match.tHead?.rows[0]?.cells.length)) continue;
      if (j !== undefined && !result.has(i) && !used.has(j) && node.nodeName === after[j].nodeName) pair(i, j);
    }
    // 移動した同一項目も、両側で一意なら比較先の位置で一度だけ表示する。
    const newPositions = uniquePositions(next);
    for (const [key, i] of uniquePositions(old)) {
      const j = newPositions.get(key);
      if (i >= 0 && j !== undefined && j >= 0 && !result.has(i) && !used.has(j)) pair(i, j);
    }
    let a = 0;
    let b = 0;
    for (const [i, j] of [...exact, [before.length, after.length]]) {
      const pendingOld = before.slice(a, i).map((_, k) => a + k).filter((k) => !result.has(k));
      const pendingNew = after.slice(b, j).map((_, k) => b + k).filter((k) => !used.has(k));
      if (pendingOld.length * pendingNew.length <= 1024) {
        const forward = new Map<number, { index: number; score: number }>();
        const reverse = new Map<number, { index: number; score: number }>();
        const record = (map: typeof forward, a: number, b: number, score: number) => {
          const best = map.get(a);
          if (!best || score > best.score) map.set(a, { index: b, score });
          else if (score === best.score) map.set(a, { index: -1, score });
        };
        for (const from of pendingOld) {
          for (const to of pendingNew) {
            const score = similarity(before[from], after[to], oldRows, newRows, columns) ||
              Number(exact.length > 0 && i - a === 1 && j - b === 1 && boundedReplacement(before[from], after[to]));
            if (!score) continue;
            record(forward, from, to, score);
            record(reverse, to, from, score);
          }
        }
        for (const [from, { index: to }] of forward) if (reverse.get(to)?.index === from) pair(from, to);
      }
      a = i + 1;
      b = j + 1;
    }
    return result;
  }

  /** 削除項目も周囲に残し、共通・追加項目は比較先の順序で出力する。 */
  function merge(before: readonly ChildNode[], after: readonly ChildNode[], columns?: Columns): ChildNode[] {
    const matched = correspondence(before, after, columns);
    const oldByNew = new Map([...matched].map(([a, b]) => [b, a]));
    const deletions = new Map<number, ChildNode[]>();
    let position = 0;
    for (let i = 0; i < before.length; i++) {
      const j = matched.get(i);
      if (j !== undefined) position = j + 1;
      else {
        const group = deletions.get(position) ?? [];
        group.push(before[i]);
        deletions.set(position, group);
      }
    }
    const result: ChildNode[] = [];
    for (let j = 0; j <= after.length; j++) {
      const i = oldByNew.get(j);
      result.push(...(deletions.get(j) ?? []).map((node) => whole(node, "deleted", columns)));
      if (j < after.length) result.push(...(i === undefined ? [whole(after[j], "added", columns)] : combine(before[i], after[j], columns)));
    }
    return result;
  }

  /** 整体の追加・削除も、コード行と従来の数式・Mermaid 表示を区別する。 */
  function whole(node: ChildNode, change: Change, columns?: Columns): ChildNode {
    if (!(node instanceof HTMLElement)) {
      const span = mark(document.createElement("span"), change);
      span.append(node);
      return span;
    }
    if (node.matches(opaque)) return mark(node, change, true);
    const body = node.matches("pre") ? node.querySelector("code") : null;
    if (body) {
      node.replaceChildren();
      code(node, change === "deleted" ? body : undefined, change === "added" ? body : undefined);
      return node;
    }
    if (columns && node instanceof HTMLTableRowElement) {
      const cells = [...node.cells];
      const tag = cells[0]?.tagName ?? "td";
      const side = change === "deleted" ? 0 : 1;
      node.replaceChildren(...columns.slots.map((slot) => {
        const index = slot[side];
        return index === undefined ? document.createElement(tag) : cells[index];
      }));
    }
    if (columns && node instanceof HTMLTableSectionElement) {
      for (const row of [...node.rows]) whole(row, change, columns);
      return node;
    }
    return mark(node, change);
  }

  /** 行に差分がある場合だけ黄色にし、属性・書式は比較先のものを使う。 */
  function combine(before: ChildNode, after: ChildNode, columns?: Columns): ChildNode[] {
    if (key(before) === key(after)) return [after];
    if (!(before instanceof HTMLElement) || !(after instanceof HTMLElement) || before.matches(opaque) || after.matches(opaque)) {
      return [whole(before, "deleted"), whole(after, "added")];
    }
    const result = after.cloneNode(false) as HTMLElement;
    if (after.matches("pre") && before.firstElementChild?.matches("code") && after.firstElementChild?.matches("code")) {
      code(result, before.firstElementChild, after.firstElementChild);
    } else if (columns && before instanceof HTMLTableRowElement && after instanceof HTMLTableRowElement) {
      result.append(...columns.slots.flatMap(([i, j]) => {
        if (i === undefined) return [whole(after.cells[j!], "added")];
        if (j === undefined) return [whole(before.cells[i], "deleted")];
        matchCellReferences?.(before.cells[i], after.cells[j]);
        return combine(before.cells[i], after.cells[j]);
      }));
    } else if (after.matches(containers)) {
      const children = (node: HTMLElement) => [...node.childNodes].filter((child) =>
        !(child instanceof Text) || child.data.trim());
      const old = children(before);
      const next = children(after);
      // 同じ幅の行ではセルの内容が同じでも別の列へ移さない。
      const tableColumns = before instanceof HTMLTableElement && after instanceof HTMLTableElement
        ? changedColumns(before, after)?.columns : columns;
      result.append(...(after.matches("tr") && old.length === next.length
        ? next.flatMap((cell, i) => combine(old[i], cell))
        : merge(old, next, tableColumns)));
    } else if (after.matches("p") && (before.textContent?.includes("\n") || after.textContent?.includes("\n") ||
        before.querySelector("br") || after.querySelector("br"))) {
      const old = paragraphLines(before);
      const next = paragraphLines(after);
      for (const { content, end } of [...old, ...next]) {
        content.className = "diff-line";
        if (end) lineEndings.set(content, end);
      }
      const lines = merge(old.map(({ content }) => content), next.map(({ content }) => content));
      for (const [i, line] of lines.entries()) {
        result.append(line);
        if (i < lines.length - 1) result.append(lineEndings.get(line)?.cloneNode() ?? document.createTextNode("\n"));
      }
    } else if (after.matches(leaf) || after.classList.contains("diff-line")) {
      const old = [...before.childNodes];
      const next = [...after.childNodes];
      if (after.matches("th, td") && (!old.length || !next.length)) {
        return [whole(next.length ? after : before, next.length ? "added" : "deleted")];
      }
      if ([...old, ...next].some((node) => isElement(node, blocks))) {
        // 疎なリストの段落・入れ子も、構造を維持して内側で照合する。
        const flow = (nodes: ChildNode[]) => {
          const children: ChildNode[] = [];
          let run: HTMLElement | undefined;
          for (const node of nodes) {
            if (isElement(node, blocks)) { children.push(node); run = undefined; }
            else if (!(node instanceof Text) || node.data.trim() || run) {
              if (!run) {
                run = document.createElement("span");
                run.className = "diff-line";
                children.push(run);
              }
              run.append(node);
            }
          }
          return children;
        };
        result.append(...merge(flow(old), flow(next)));
      } else {
        const partial = inline(result, old, next);
        if (partial) result.classList.add("diff-modified");
        else if (after.matches("th, td")) result.classList.add("diff-cell-replaced");
      }
    } else return [whole(before, "deleted"), whole(after, "added")];
    const end = lineEndings.get(after);
    if (end) lineEndings.set(result, end);
    return [result];
  }

  return { merge, whole };
}
