import MarkdownIt, { type StateBlock, type StateInline, type Token } from "markdown-it";
import { blockMath, inlineMath } from "./markdown-math.js";
import type { SourceLine, SourceRange, TextEdit } from "./source.js";

export type ReferenceKind = "spec" | "decisions" | "questions";

export interface DocumentReference {
  readonly kind: ReferenceKind;
  readonly target: string;
  readonly line: number;
  /** 山括弧やリンクタイトルを除いた、元のリンク先。 */
  readonly destinationRange?: SourceRange;
  readonly linkRange?: SourceRange;
}

export interface HeadingParts {
  readonly number?: string;
  readonly id?: string;
  readonly idRange?: SourceRange;
  readonly title: string;
  readonly spacing: readonly TextEdit[];
}

interface InlineReference {
  readonly kind: ReferenceKind;
  readonly target: string;
  readonly start: number;
  readonly end: number;
  readonly linkStart: number;
  readonly linkEnd: number;
}

type PrepareHeading = (heading: Token, inline: Token) => void;

const markdown = new MarkdownIt({ html: true });
const headingNumber = /^(?:([0-9]+(?:\.[0-9]+)*\.?)([ \t]+))?/;
const itemMarker = /^\[([^\]\n]*)\](?:([ \t]+)|$)/;

/** 標準のルールを置換する前に取得し、Markdown の成否判定を委ねる。 */
function standardRule<T extends { readonly name: string }>(rules: readonly T[], name: string): T {
  const rule = rules.find((candidate) => candidate.name === name);
  if (!rule) throw new Error(`markdown-it の ${name} ルールが見つかりません。`);
  return rule;
}

const stockHeading = standardRule(markdown.block.ruler.getRules(""), "heading");
const stockTable = standardRule(markdown.block.ruler.getRules(""), "table");
const stockReference = standardRule(markdown.block.ruler.getRules(""), "reference");
const stockLink = standardRule(markdown.inline.ruler.getRules(""), "link");

/** コンテナを含む元の行で、ブロック内容が始まる列を得る。 */
function blockColumn(state: StateBlock, line: number): number {
  const start = state.bMarks[line];
  const previousBreak = start === 0 ? -1 : state.src.lastIndexOf("\n", start - 1);
  return start - previousBreak - 1 + state.tShift[line];
}

/** 引用・箇条書きの接頭辞を除いた ATX 記号の列を、map と合わせて記録する。 */
function mappedHeading(state: StateBlock, start: number, end: number, silent: boolean): boolean {
  const index = state.tokens.length;
  const matched = stockHeading(state, start, end, silent);
  if (matched && !silent) {
    const heading = state.tokens[index];
    heading.meta = { column: blockColumn(state, start) };
    const prepare: PrepareHeading | undefined = state.env.prepareHeading;
    prepare?.(heading, state.tokens[index + 1]);
  }
  return matched;
}

/** 表のセルには map がないため、行トークンに元の行内での開始列を補う。 */
function mappedTable(state: StateBlock, start: number, end: number, silent: boolean): boolean {
  const index = state.tokens.length;
  const matched = stockTable(state, start, end, silent);
  if (matched && !silent) {
    for (let i = index; i < state.tokens.length; i++) {
      const token = state.tokens[i];
      if (token.type !== "tr_open" || !token.map) continue;
      token.meta = { column: blockColumn(state, token.map[0]) };
    }
  }
  return matched;
}

/** 参照形式の定義行は参照ではないが、論点本文の構造検証用に位置を保持する。 */
function mappedReference(state: StateBlock, start: number, end: number, silent: boolean): boolean {
  const matched = stockReference(state, start, end, silent);
  if (matched && !silent) {
    state.push("reference_definition", "", 0).map = [start, state.line];
  }
  return matched;
}

/** 実際に受理されたインラインリンクにだけ、解釈済みリンク先と字句位置を付ける。 */
function mappedLink(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  const matched = stockLink(state, silent);
  if (!matched || silent || state.pos <= start + 3) return matched;

  const labelEnd = state.md.helpers.parseLinkLabel(state, start, true);
  const opening = labelEnd + 1;
  if (labelEnd < 0 || state.src[opening] !== "(" || state.pos <= opening + 1) return matched;

  let destinationStart = opening + 1;
  while (/[ \t\n]/.test(state.src[destinationStart] ?? "")) destinationStart++;
  const destination = state.md.helpers.parseLinkDestination(state.src, destinationStart, state.pos - 1);
  if (!destination.ok) return matched;
  const prefix = /^(spec|decisions|questions):/.exec(destination.str);
  if (!prefix) return matched;

  const bracketed = state.src[destinationStart] === "<";
  const reference: InlineReference = {
    kind: prefix[1] as ReferenceKind,
    target: destination.str.slice(prefix[0].length),
    start: destinationStart + Number(bracketed),
    end: destination.pos - Number(bracketed),
    linkStart: start,
    linkEnd: state.pos,
  };
  state.tokens.at(-1)!.meta = reference;
  return matched;
}

markdown.block.ruler.at("heading", mappedHeading, { alt: ["paragraph", "reference", "blockquote"] });
markdown.block.ruler.at("table", mappedTable, { alt: ["paragraph", "reference"] });
markdown.block.ruler.at("reference", mappedReference);
markdown.inline.ruler.at("link", mappedLink);
markdown.block.ruler.before("fence", "math_block", blockMath, { alt: ["paragraph", "reference", "blockquote", "list"] });
markdown.inline.ruler.after("backticks", "math_inline", inlineMath);

/** Front Matter を除いた本文を解析する。HTML用の見出し整形はインライン解析より先に行う。 */
export function parseMarkdown(lines: readonly SourceLine[], bodyLine: number, prepareHeading?: PrepareHeading): Token[] {
  return markdown.parse(lines.slice(bodyLine).map(({ text }) => text).join("\n"), { prepareHeading });
}

/** HTML でも、共通構文が認識したインラインリンクだけを仕様参照にする。 */
export function inlineReference(token: Token): Pick<DocumentReference, "kind" | "target"> | undefined {
  return token.type === "link_close" ? token.meta as InlineReference | undefined : undefined;
}

/** H2 以下の番号・角括弧・タイトルを読み取り、ATX の空白修正位置を同時に得る。 */
export function headingParts(
  heading: Token, inline: Token, lines: readonly SourceLine[], bodyLine: number,
): HeadingParts {
  const content = inline.content;
  const atx = heading.markup.startsWith("#");
  const isItem = heading.tag !== "h1";
  const number = isItem ? headingNumber.exec(content)![0] : "";
  const marker = isItem ? itemMarker.exec(content.slice(number.length)) : null;
  const numberText = number.trimEnd() || undefined;
  if (!marker) return { title: content.slice(number.length), number: numberText, spacing: [] };
  const title = content.slice(number.length + marker[0].length);
  const id = marker[1];
  if (!atx) return { id, title, number: numberText, spacing: [] };

  const index = bodyLine + heading.map![0];
  const line = lines[index];
  const afterMarker = (heading.meta.column as number) + heading.markup.length;
  const leading = /^[ \t]*/.exec(line.text.slice(afterMarker))![0].length;
  const contentStart = line.start + afterMarker + leading;
  const markerStart = contentStart + number.length;
  const spacing: TextEdit[] = [];
  /** 空白を含む場合だけ、構成要素間の区切りを半角空白一つに揃える。 */
  function recordGap(start: number, end: number): void {
    if (start < end && line.text.slice(start - line.start, end - line.start) !== " ") {
      spacing.push({ range: { start, end, line: index + 1 }, text: " " });
    }
  }
  recordGap(line.start + afterMarker, contentStart);
  if (numberText) recordGap(contentStart + numberText.length, markerStart);
  if (title) recordGap(markerStart + id.length + 2, markerStart + marker[0].length);
  return {
    number: numberText,
    id,
    idRange: { start: markerStart + 1, end: markerStart + id.length + 1, line: index + 1 },
    title,
    spacing,
  };
}

/** 表の各セルについて、前後の空白と `\|` のエスケープを除いた列の対応を得る。 */
function projectTableCells(text: string, column: number): number[][] {
  const raw = text.slice(column);
  const start = column + raw.length - raw.trimStart().length;
  const end = column + raw.trimEnd().length;
  const cells: number[][] = [];
  let columns: number[] = [];
  /** セルの前後にある空白はインライントークンの内容に含まれない。 */
  function finishCell(): void {
    let first = 0;
    let last = columns.length;
    while (first < last && /\s/u.test(text[columns[first]])) first++;
    while (last > first && /\s/u.test(text[columns[last - 1]])) last--;
    cells.push(columns.slice(first, last));
    columns = [];
  }
  for (let i = start + Number(text[start] === "|"); i < end; i++) {
    if (text[i] === "\\" && text[i + 1] === "|") {
      columns.push(++i);
    } else if (text[i] === "|") {
      finishCell();
    } else {
      columns.push(i);
    }
  }
  finishCell();
  return cells;
}

/** code_inline・参照形式・自動リンクを含めず、本文内の参照と元の位置を集める。 */
export function collectReferences(
  tokens: readonly Token[], lines: readonly SourceLine[], bodyLine: number,
): DocumentReference[] {
  const references: DocumentReference[] = [];
  let row: { line: number; cells: number[][]; cursor: number } | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "tr_open" && token.map) {
      const line = bodyLine + token.map[0];
      row = { line, cells: projectTableCells(lines[line].text, token.meta.column), cursor: 0 };
    } else if (token.type === "tr_close") {
      row = undefined;
    }
    if (token.type !== "inline") continue;
    const rowLine = row?.line;
    const cell = row?.cells[row.cursor++];
    const fragments = token.content.split("\n");
    const previous = tokens[i - 1];
    const lowerBound = previous?.type === "heading_open" && previous.markup.startsWith("#")
      ? (previous.meta.column as number) + previous.markup.length : 0;
    /** 正規化された文字を、表のセルまたは通常のブロック上の原文位置に戻す。 */
    function locate(offset: number): { line: number; offset?: number } {
      if (rowLine !== undefined) {
        const column = cell?.[offset];
        return { line: rowLine + 1, offset: column === undefined ? undefined : lines[rowLine].start + column };
      }
      let index = 0;
      while (offset > fragments[index].length) offset -= fragments[index++].length + 1;
      const fragment = fragments[index];
      const line = bodyLine + token.map![0] + index + 1;
      const source = lines[line - 1];
      const leading = fragment.length - fragment.trimStart().length;
      // 展開された先頭タブを除き、ブロックの本文が残った位置を使う。
      const column = source.text.replace(/\0/g, "\uFFFD").lastIndexOf(fragment.trim());
      if (column < (index === 0 ? lowerBound : 0) || offset < leading || offset >= fragment.length) return { line };
      return { line, offset: source.start + column + offset - leading };
    }
    /** 範囲の両端が原文に対応する場合のみ、書換え位置として返す。 */
    function mappedRange(start: number, end: number): SourceRange | undefined {
      const first = locate(start);
      const last = locate(end - 1);
      if (first.offset !== undefined && last.offset !== undefined && first.offset <= last.offset) {
        return { line: first.line, start: first.offset, end: last.offset + 1 };
      }
      return undefined;
    }
    for (const child of token.children ?? []) {
      if (child.type !== "link_close" || !child.meta) continue;
      const { kind, target, start, end, linkStart, linkEnd } = child.meta as InlineReference;
      const destinationRange = mappedRange(start, end);
      const linkRange = mappedRange(linkStart, linkEnd);
      references.push({ kind, target, line: destinationRange?.line ?? locate(start).line, destinationRange, linkRange });
    }
  }
  return references;
}
