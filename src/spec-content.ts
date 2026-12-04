import { attributeIdEdit, isFormalId, parseDocument, type DocumentHeading, type ParsedDocument } from "./document.js";
import type { DocumentReference } from "./markdown.js";
import type { RevisionId } from "./revision-data.js";
import { splitLines, type DocumentSource, type SourceRange, type TextEdit } from "./source.js";

export interface ComparisonSide {
  readonly version: string;
  readonly documents: readonly DocumentSource[];
  /** 編集中の比較側では、公開版と対応付けられる ID だけを渡す。 */
  readonly ids: readonly Pick<RevisionId, "id" | "shortId">[];
}

export interface SpecEntry {
  readonly id: string;
  readonly shortId: string | undefined;
  readonly document: ParsedDocument;
  readonly heading: DocumentHeading;
  readonly main: boolean;
  readonly parent: SpecEntry | undefined;
  readonly scope: SourceRange;
  readonly own: SourceRange;
}

export interface SpecIndex {
  readonly version: string;
  readonly documents: readonly ParsedDocument[];
  readonly byId: ReadonlyMap<string, SpecEntry>;
  readonly byShortId: ReadonlyMap<string, SpecEntry>;
  readonly referenced: ReadonlySet<string>;
}

export class SpecQueryError extends Error {
  /** 未解決や対象外の指定は、正式IDを出さずに引数名で示す。 */
  constructor(readonly argument: string, message: string) {
    super(`${argument}: ${message}`);
    this.name = "SpecQueryError";
  }
}

/** 復元されたID索引と、文書内の見出しの範囲を結び付ける。 */
export function indexSpecs(side: ComparisonSide): SpecIndex {
  const documents = side.documents.map(parseDocument);
  const shortIds = new Map(side.ids.map(({ id, shortId }) => [id, shortId]));
  const byId = new Map<string, SpecEntry>();
  const byShortId = new Map<string, SpecEntry>();
  const referenced = new Set<string>();
  for (const document of documents) {
    if (document.headings[0]?.level !== 1) throw new Error(`文書のH1を特定できません: ${document.source.path}:1`);
    const stack: SpecEntry[] = [];
    for (const [i, heading] of document.headings.entries()) {
      const main = heading.level === 1;
      const id = main ? document.attributes.id?.value : heading.id;
      if (!id || !isFormalId(id) || (main && i !== 0)) {
        throw new Error(`仕様の範囲を特定できません: ${document.source.path}:${heading.headingRange.line}`);
      }
      const duplicate = byId.get(id);
      if (duplicate) {
        throw new Error(`正式IDが重複しています: ${id} (${duplicate.document.source.path}:${duplicate.heading.headingRange.line}, ${
          document.source.path}:${heading.headingRange.line})`);
      }
      while (stack.length && stack.at(-1)!.heading.level >= heading.level) stack.pop();
      const scope = heading.sectionRange;
      const own = main ? { start: 0, end: scope.end, line: 1 } : scope;
      const next = document.headings[i + 1];
      const entry: SpecEntry = {
        id, shortId: shortIds.get(id), document, heading, main, parent: stack.at(-1), scope,
        own: { ...own, end: Math.min(own.end, next?.headingRange.start ?? own.end) },
      };
      byId.set(id, entry);
      if (entry.shortId) {
        if (byShortId.has(entry.shortId)) throw new Error(`短縮IDが重複しています: ${entry.shortId}`);
        byShortId.set(entry.shortId, entry);
      }
      stack.push(entry);
    }
    for (const { kind, target } of document.references) {
      if (kind !== "decisions") referenced.add(target);
    }
  }
  return { version: side.version, documents, byId, byShortId, referenced };
}

/** 項目自身と、その文書内の下位項目を判定する。 */
export function within(entry: SpecEntry, root: SpecEntry): boolean {
  return entry.document === root.document && contains(root.scope, entry.scope);
}

/** 両端を含む側の範囲に収まる編集だけを使う。 */
export function contains(outer: SourceRange, inner: SourceRange): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

/** 位置が検証済みの編集を、範囲をずらさずに原文へ反映する。 */
export function renderRange(text: string, range: SourceRange, edits: readonly TextEdit[]): string {
  let cursor = range.start;
  let rendered = "";
  for (const edit of edits.filter(({ range: part }) => contains(range, part)).sort((a, b) => a.range.start - b.range.start)) {
    if (edit.range.start < cursor) throw new Error(`Markdownの変換範囲が重複しています: ${edit.range.line}行目`);
    rendered += text.slice(cursor, edit.range.start) + edit.text;
    cursor = edit.range.end;
  }
  return rendered + text.slice(cursor, range.end);
}

/** 保存版出力は必ず版と短縮IDを組にする。 */
export function specSource(index: SpecIndex, entry: SpecEntry): SpecSource {
  if (!entry.shortId) throw new Error(`短縮IDを確認できません: ${entry.document.source.path}:${entry.scope.line}`);
  return { version: index.version, shortId: entry.shortId };
}

export interface SpecSource {
  readonly version: string;
  readonly shortId: string;
}

/** 個別の判断または判断文書だけを許可する。引数名を渡した明示指定では備考のコンテナを拒否する。 */
export function includesDecisions(entry: SpecEntry, argument?: string): boolean {
  const { heading } = entry;
  if (heading.level > 1 && heading.number === undefined && heading.title === "備考：設計判断") {
    if (argument !== undefined) {
      throw new SpecQueryError(argument, "備考の節は対象外です。設計判断の個別の記録の項目ID、または decision 文書の主IDを指定してください。");
    }
    return false;
  }
  return heading.isDecisionRecord || (entry.main && entry.document.kind === "decision");
}

/** 出力対象の参照の位置を取得し、位置不明のまま正式IDを出さない。 */
function referenceRange(reference: DocumentReference, document: ParsedDocument): SourceRange {
  if (!reference.linkRange) throw new Error(`参照の範囲を特定できません: ${document.source.path}:${reference.line}`);
  return reference.linkRange;
}

export interface SpecReference {
  readonly kind: Exclude<DocumentReference["kind"], "decisions">;
  readonly target: SpecSource;
}

/** 同じ版の短縮IDでMarkdownの対象範囲を射影し、リンクと出典を揃える。 */
export function projectContent(index: SpecIndex, document: ParsedDocument, scope: SourceRange, decisions: boolean): {
  markdown: string; references: SpecReference[];
} {
  const { text } = document.source;
  const removed: SourceRange[] = [];
  const edits: TextEdit[] = [];
  const references: SpecReference[] = [];
  if (!decisions) {
    for (const heading of document.headings) {
      if (heading.inDecisionArea && contains(scope, heading.sectionRange) &&
          !removed.some((range) => contains(range, heading.sectionRange))) removed.push(heading.sectionRange);
    }
    for (const range of removed) edits.push({ range, text: "" });
  }
  for (const attribute of [document.attributes.id, document.attributes.parent_id]) {
    if (!attribute || !contains(scope, attribute.range)) continue;
    const target = index.byId.get(attribute.value);
    if (!target) throw new Error(`属性の参照先を特定できません: ${document.source.path}:${attribute.range.line}`);
    edits.push(attributeIdEdit(text, attribute, specSource(index, target).shortId));
  }
  for (const heading of document.headings) {
    const marker = heading.idRange;
    if (!marker || !heading.id || !contains(scope, marker) || removed.some((range) => contains(range, marker))) continue;
    if (index.referenced.has(heading.id)) {
      edits.push({ range: marker, text: specSource(index, index.byId.get(heading.id)!).shortId });
    } else {
      const end = marker.end + 1;
      const spacing = /^[ \t]*/.exec(text.slice(end))![0].length;
      edits.push({ range: { ...marker, start: marker.start - 1, end: end + spacing }, text: "" });
    }
  }
  for (const reference of document.references) {
    const range = reference.destinationRange ?? reference.linkRange;
    if (!range) {
      const { start } = splitLines(text)[reference.line - 1];
      if (scope.start <= start && start < scope.end && !removed.some((part) => part.start <= start && start < part.end)) {
        throw new Error(`参照の位置を特定できません: ${document.source.path}:${reference.line}`);
      }
      continue;
    }
    if (!contains(scope, range) || removed.some((part) => contains(part, range))) continue;
    if (reference.kind === "decisions") {
      edits.push({ range: referenceRange(reference, document), text: "" });
    } else {
      const target = index.byId.get(reference.target);
      if (!target || !reference.destinationRange) throw new Error(`参照先を特定できません: ${document.source.path}:${reference.line}`);
      const source = specSource(index, target);
      edits.push({ range: reference.destinationRange, text: `${reference.kind}:${source.shortId}` });
      references.push({ kind: reference.kind, target: source });
    }
  }
  return { markdown: renderRange(text, scope, edits), references };
}
