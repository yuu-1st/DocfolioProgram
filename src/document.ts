import type { Token } from "markdown-it";
import { CST, isAlias, isMap, isNode, isScalar, LineCounter, parseDocument as parseYaml, Parser } from "yaml";
import { collectReferences, headingParts, parseMarkdown, type DocumentReference } from "./markdown.js";
import { lineRange, splitLines, type DocumentSource, type SourceLine, type SourceRange, type TextEdit } from "./source.js";

const kinds = ["overview", "feature", "ui", "flow", "data", "rule", "decision"] as const;
const attributes = ["id", "kind", "parent_id"] as const;
const questionLabels = ["判断が必要な内容", "影響範囲", "備考"] as const;
type Attribute = typeof attributes[number];
type QuestionLabel = typeof questionLabels[number];

export type DocumentKind = typeof kinds[number];
export type DiagnosticCategory = "front-matter" | "heading" | "id" | "parent" | "reference" | "question" | "rename";

export interface DocumentDiagnostic {
  readonly category: Exclude<DiagnosticCategory, "rename">;
  readonly code: string;
  readonly message: string;
  readonly path: string;
  readonly line: number;
  readonly id?: string;
}

export interface AttributeValue {
  readonly value: string;
  /** 引用符・ブロック文字列などを含む、YAML の値の字句範囲。 */
  readonly range: SourceRange;
  /** ブロック文字列で値全体の崩しが不要な場合の、ID 本体だけの範囲。 */
  readonly blockIdRange?: SourceRange;
}

/** ID属性を書き換えても、YAMLの引用形式やブロック値の字下げを残す。 */
export function attributeIdEdit(source: string, value: AttributeValue, id: string): TextEdit {
  if (value.blockIdRange) return { range: value.blockIdRange, text: id };
  const first = source[value.range.start];
  const text = first === "'" || first === "\"" ? `${first}${id}${first}`
    : /^(?:true|false|null)$/.test(id) ? JSON.stringify(id) : id;
  return { range: value.range, text };
}

export interface DocumentHeading {
  readonly level: number;
  readonly form: "atx" | "setext";
  readonly title: string;
  readonly number?: string;
  readonly id?: string;
  readonly idRange?: SourceRange;
  readonly headingRange: SourceRange;
  readonly sectionRange: SourceRange;
  readonly inDecisionArea: boolean;
  readonly isDecisionRecord: boolean;
  readonly inQuestionArea: boolean;
  readonly isQuestion: boolean;
}

export interface DocumentQuestion {
  readonly heading: DocumentHeading;
  readonly items: readonly { readonly label: QuestionLabel; readonly range: SourceRange }[];
}

export interface ParsedDocument {
  readonly source: DocumentSource;
  readonly attributes: Readonly<Partial<Record<Attribute, AttributeValue>>>;
  readonly kind?: DocumentKind;
  readonly headings: readonly DocumentHeading[];
  readonly references: readonly DocumentReference[];
  readonly questions: readonly DocumentQuestion[];
  readonly diagnostics: readonly DocumentDiagnostic[];
}

type Report = (category: DocumentDiagnostic["category"], code: string, message: string, line: number, id?: string) => void;

/** 正式 ID の形だけを判定し、語の意味や命名規則は補わない。 */
export function isFormalId(value: string): boolean {
  return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
}

/** 文書先頭の YAML 境界を見つけ、解析と書式整形で同じ行を本文として扱う。 */
export function frontMatterBoundary(lines: readonly SourceLine[]): {
  bodyLine: number;
  endLine?: number;
  unclosed?: boolean;
} {
  if (!/^---[ \t]*$/.test(lines[0].text)) return { bodyLine: 0 };
  const endLine = lines.findIndex(({ text }, index) => index > 0 && /^---[ \t]*$/.test(text));
  return endLine < 0 ? { bodyLine: 0, unclosed: true } : { endLine, bodyLine: endLine + 1 };
}

/** YAML の文字列と字句位置を取得し、変換不能・未知属性・必須違反を報告する。 */
function readAttributes(
  lines: readonly SourceLine[], boundary: ReturnType<typeof frontMatterBoundary>, report: Report,
): Partial<Record<Attribute, AttributeValue>> {
  const result: Partial<Record<Attribute, AttributeValue>> = {};
  if (boundary.endLine === undefined) {
    report("front-matter", boundary.unclosed ? "unclosed-front-matter" : "missing-front-matter",
      boundary.unclosed ? "Front Matter が閉じられていません。" : "Front Matter がありません。", 1);
    return result;
  }
  const counter = new LineCounter();
  const frontMatter = lines.slice(1, boundary.endLine).map(({ text }) => `${text}\n`).join("");
  const yaml = parseYaml(frontMatter, {
    lineCounter: counter, strict: true, uniqueKeys: true,
  });
  /** 正規化した YAML のオフセットを元の改行・行位置に戻す。 */
  function position(offset: number): { offset: number; line: number } {
    const { line, col } = counter.linePos(offset);
    return line === 0 ? { offset: lines[1].start, line: 2 } : { offset: lines[line].start + col - 1, line: line + 1 };
  }
  for (const problem of [...yaml.errors, ...yaml.warnings]) {
    report("front-matter", "invalid-yaml", problem.message, position(problem.pos[0]).line);
  }
  // アンカーは値とは別の字句にあるため、YAML の構文トークンから実際の行を特定する。
  for (const token of new Parser().parse(frontMatter)) {
    if (token.type !== "document") continue;
    CST.visit(token, ({ start, sep, key, value }) => {
      for (const part of [...start, ...(sep ?? []), key, value]) {
        if (part?.type === "anchor" || part?.type === "alias") {
          report("front-matter", "unsupported-yaml-reference",
            "Front Matter では YAML のアンカー・エイリアスは使えません。独立した値を記述してください。",
            position(part.offset).line);
        }
      }
    });
  }
  if (yaml.contents != null && !isMap(yaml.contents)) {
    report("front-matter", "invalid-attributes", "Front Matter は YAML のマッピングで記述してください。", 2);
  }
  const present = new Set<string>();
  if (isMap(yaml.contents)) {
    for (const { key, value } of yaml.contents.items) {
      if (isAlias(key)) continue;
      const name = isScalar(key) ? key.value : undefined;
      const keyPos = position((isNode(key) && key.range?.[0]) || 0);
      if (typeof name !== "string" || !attributes.some((attribute) => attribute === name)) {
        report("front-matter", "unknown-attribute", `認められていない文書属性です${typeof name === "string" ? `: ${name}` : "。"}`, keyPos.line);
        continue;
      }
      const attribute = name as Attribute;
      if (present.has(name) && !yaml.errors.some(({ code }) => code === "DUPLICATE_KEY")) {
        report("front-matter", "duplicate-attribute", `文書属性 ${name} が重複しています。`, keyPos.line);
      }
      present.add(name);
      if (isAlias(value)) continue;
      const node = value;
      const valueRange = isNode(value) ? value.range : undefined;
      const start = valueRange ? position(valueRange[0]) : keyPos;
      if (!isScalar(node) || typeof node.value !== "string" || !valueRange) {
        report("front-matter", "non-string-attribute", `文書属性 ${name} は文字列で記述してください。`, start.line);
        continue;
      }
      result[attribute] ??= {
        value: node.value,
        range: { start: start.offset, end: position(valueRange[1]).offset, line: start.line },
        blockIdRange: (node.type === "BLOCK_FOLDED" || node.type === "BLOCK_LITERAL") &&
          isFormalId(node.value) ? blockIdRange(lines, start.line, position(valueRange[1]).line, node.value) : undefined,
      };
    }
  }
  for (const key of ["id", "kind"]) {
    if (!present.has(key)) report("front-matter", "missing-attribute", `必須属性 ${key} がありません。`, 1);
  }
  return result;
}

/** 正式 ID として読めるブロック値では、字句ではなく内容の行だけを更新する。 */
function blockIdRange(lines: readonly SourceLine[], headerLine: number, lastLine: number, id: string): SourceRange | undefined {
  for (let index = headerLine; index < lastLine; index++) {
    const line = lines[index];
    if (line.text.trim() !== id) continue;
    const start = line.start + line.text.indexOf(id);
    return { start, end: start + id.length, line: index + 1 };
  }
}

interface HeadingEntry {
  readonly heading: DocumentHeading;
  readonly index: number;
}

/** 見出しの map と階層から、ID の範囲・補足領域・文書の局所診断を得る。 */
function readHeadings(
  tokens: readonly Token[], lines: readonly SourceLine[], bodyLine: number, textLength: number,
  kind: DocumentKind | undefined, report: Report,
): HeadingEntry[] {
  const entries: HeadingEntry[] = [];
  const stack: { heading: DocumentHeading; questionSection: boolean; sectionRange: { end: number } }[] = [];
  let h1 = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type !== "heading_open" || !token.map) continue;
    const level = Number(token.tag.slice(1));
    const start = bodyLine + token.map[0];
    const end = bodyLine + token.map[1];
    const form = token.markup.startsWith("#") ? "atx" : "setext";
    const inline = tokens[index + 1];
    const { number, id, idRange, title } = headingParts(token, inline, lines, bodyLine);
    const formalId = id !== undefined && isFormalId(id) ? id : undefined;
    if (form === "setext") report("heading", "setext-heading", "Setext 形式の見出しは使えません。", start + 1, formalId);
    if (level === 1) {
      if (++h1 > 1) report("heading", "multiple-h1", "H1 が複数あります。", start + 1);
      if (h1 === 1 && entries.length) report("heading", "h1-not-first", "H1 は最初の見出しに置いてください。", start + 1);
      if (inline.children?.some((child) => child.type === "text" && /\[[a-z][a-z0-9-]*\]/.test(child.content))) {
        report("heading", "h1-item-id", "H1 に [ID] は置けません。", start + 1);
      }
    } else if (id === undefined) {
      report("heading", "missing-item-id", "H2 以下の見出しには [項目ID] が必要です。", start + 1);
    } else {
      if (formalId === undefined) report("id", "invalid-item-id", `項目IDの形式が不正です: ${id}`, start + 1);
      if (!title) report("heading", "missing-item-title", "項目IDの後に見出しタイトルが必要です。", start + 1, formalId);
    }

    while (stack.length && stack.at(-1)!.heading.level >= level) {
      // 後続の同階層・上位の見出しが現れた時点で範囲を確定する。
      stack.pop()!.sectionRange.end = lines[start].start;
    }
    const parent = stack.at(-1);
    const questionSection = title === "未決定事項";
    const isQuestion = Boolean(parent?.questionSection);
    const remarks = number === undefined && title === "備考：設計判断";
    const decisionAncestor = Boolean(parent?.heading.inDecisionArea);
    const decisionKind = level > 1 && kind === "decision";
    if (parent?.heading.isQuestion) {
      report("question", "question-with-subheading", "論点に下位の見出しは置けません。", start + 1, parent.heading.id);
    }
    const sectionRange = { start: lines[start].start, end: textLength, line: start + 1 };
    const heading: DocumentHeading = {
      level,
      form,
      title,
      number,
      id,
      idRange,
      headingRange: lineRange(lines, start, end, textLength),
      sectionRange,
      inDecisionArea: decisionKind || remarks || decisionAncestor,
      isDecisionRecord: decisionKind || decisionAncestor,
      inQuestionArea: questionSection || isQuestion || Boolean(parent?.heading.inQuestionArea),
      isQuestion,
    };
    stack.push({ heading, questionSection, sectionRange });
    entries.push({ heading, index });
  }
  if (!h1) report("heading", "missing-h1", "H1 がありません。", bodyLine + 1);
  return entries;
}

/** 項目の最初の段落にある太字ラベルを、Markdown のトークンで識別する。 */
function readLabel(tokens: readonly Token[], index: number): QuestionLabel | undefined {
  if (tokens[index + 1]?.type !== "paragraph_open" || tokens[index + 2]?.type !== "inline") return;
  const children = tokens[index + 2].children?.filter(({ type, content }) => type !== "text" || content !== "");
  if (children?.[0]?.type !== "strong_open" || children[1]?.type !== "text" || children[2]?.type !== "strong_close") return;
  const label = children[1].content.replace(/[：:]$/, "");
  return questionLabels.find((candidate) => candidate === label);
}

/** 論点本文を調べ、ラベルの欠落・重複とリスト以外の本文を報告する。 */
function readQuestions(
  entries: readonly HeadingEntry[], tokens: readonly Token[], lines: readonly SourceLine[],
  bodyLine: number, textLength: number, report: Report,
): DocumentQuestion[] {
  const questions: DocumentQuestion[] = [];
  for (let index = 0; index < entries.length; index++) {
    const { heading, index: headingToken } = entries[index];
    if (!heading.isQuestion) continue;
    const items: DocumentQuestion["items"][number][] = [];
    const seen = new Set<QuestionLabel>();
    const stop = entries[index + 1]?.index ?? tokens.length;
    let listLevel: number | undefined;
    let skipDepth: number | undefined;
    for (let i = headingToken + 3; i < stop; i++) {
      const token = tokens[i];
      if (skipDepth !== undefined) {
        if (token.nesting === -1 && token.level === skipDepth) skipDepth = undefined;
        continue;
      }
      if (listLevel === undefined) {
        if (token.type === "bullet_list_open") {
          listLevel = token.level;
        } else if (token.map && token.nesting >= 0) {
          report("question", "extra-question-body", "論点の本文はラベル付きの箇条書きだけで記述してください。",
            bodyLine + token.map[0] + 1, heading.id);
          if (token.nesting === 1) skipDepth = token.level;
        }
        continue;
      }
      if (token.type === "bullet_list_close" && token.level === listLevel) {
        listLevel = undefined;
      } else if (token.type === "list_item_open" && token.map) {
        const range = lineRange(lines, bodyLine + token.map[0], bodyLine + token.map[1], textLength);
        const label = token.level === listLevel + 1 ? readLabel(tokens, i) : undefined;
        if (!label) {
          report("question", "extra-question-item", "論点にラベルのない項目または入れ子の項目があります。", range.line, heading.id);
        } else {
          if (seen.has(label)) report("question", "duplicate-question-label", `論点のラベル「${label}」が重複しています。`, range.line, heading.id);
          seen.add(label);
          items.push({ label, range });
        }
      }
    }
    for (const label of questionLabels) {
      if (!seen.has(label)) report("question", "missing-question-label", `論点にラベル「${label}」がありません。`,
        heading.headingRange.line, heading.id);
    }
    questions.push({ heading, items });
  }
  return questions;
}

/** 文書 1 件を副作用なしで解析する。所属・参照の解決には同じ版の索引が別途必要。 */
export function parseDocument(source: DocumentSource): ParsedDocument {
  const diagnostics: DocumentDiagnostic[] = [];
  const report: Report = (category, code, message, line, id) => {
    diagnostics.push({ category, code, message, path: source.path, line, id: id && isFormalId(id) ? id : undefined });
  };
  const lines = splitLines(source.text);
  const boundary = frontMatterBoundary(lines);
  const properties = readAttributes(lines, boundary, report);
  const kind = kinds.find((candidate) => candidate === properties.kind?.value);
  if (kind === undefined && properties.kind) {
    report("front-matter", "invalid-kind", `文書属性 kind が既定の値ではありません: ${properties.kind.value}`, properties.kind.range.line);
  }
  const mainId = properties.id?.value;
  if (mainId !== undefined && !isFormalId(mainId)) {
    report("id", "invalid-main-id", `主IDの形式が不正です: ${mainId}`, properties.id!.range.line);
  }
  const tokens = parseMarkdown(lines, boundary.bodyLine);
  const headings = readHeadings(tokens, lines, boundary.bodyLine, source.text.length, kind, report);
  const questions = readQuestions(headings, tokens, lines, boundary.bodyLine, source.text.length, report);
  return {
    source,
    kind,
    attributes: properties,
    headings: headings.map(({ heading }) => heading),
    references: collectReferences(tokens, lines, boundary.bodyLine),
    questions,
    diagnostics: mainId !== undefined && isFormalId(mainId)
      ? diagnostics.map((diagnostic) => diagnostic.id ? diagnostic : { ...diagnostic, id: mainId })
      : diagnostics,
  };
}
