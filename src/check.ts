import { isFormalId, parseDocument, type DocumentDiagnostic, type DocumentHeading, type ParsedDocument } from "./document.js";
import type { DocumentReference } from "./markdown.js";
import type { DocumentSource, SourceRange } from "./source.js";

export interface IdDefinition {
  readonly id: string;
  readonly path: string;
  readonly type: "main" | "item";
  readonly idRange?: SourceRange;
  readonly sectionRange?: SourceRange;
  readonly heading?: DocumentHeading;
}

export type DocumentIndex = ReadonlyMap<string, readonly IdDefinition[]>;

export interface RenamePair {
  readonly oldId: string;
  readonly newId: string;
}

export interface RenameValidation {
  readonly baseIds: ReadonlySet<string>;
  readonly pairs: readonly RenamePair[];
}

export interface RenameDiagnostic {
  readonly category: "rename";
  readonly code: string;
  readonly message: string;
  readonly pairIndex: number;
  readonly pair: RenamePair;
  readonly id?: string;
  /** 現在の文書内に該当する定義がなければ、組の位置だけを返す。 */
  readonly path: string | null;
  readonly line: number | null;
}

export type CheckDiagnostic = DocumentDiagnostic | RenameDiagnostic;

export interface CheckResult {
  readonly ok: boolean;
  readonly documents: readonly ParsedDocument[];
  readonly index: DocumentIndex;
  readonly diagnostics: readonly CheckDiagnostic[];
}

/** 1 版の正式 ID を索引化する。重複箇所を失わないよう全定義を残す。 */
export function buildDocumentIndex(documents: readonly ParsedDocument[]): DocumentIndex {
  const index = new Map<string, IdDefinition[]>();
  /** 同じ ID の定義を順に蓄積する。 */
  function add(definition: IdDefinition): void {
    const existing = index.get(definition.id);
    if (existing) existing.push(definition);
    else index.set(definition.id, [definition]);
  }
  for (const { source, attributes, headings } of documents) {
    const main = attributes.id;
    if (main && isFormalId(main.value)) {
      const title = headings.find(({ level }) => level === 1);
      add({
        id: main.value, path: source.path, type: "main", idRange: main.range, heading: title,
        sectionRange: title && { ...title.headingRange, end: source.text.length },
      });
    }
    for (const heading of headings) {
      if (heading.level > 1 && heading.id !== undefined && isFormalId(heading.id) && heading.form === "atx") {
        add({
          id: heading.id, path: source.path, type: "item", idRange: heading.idRange,
          sectionRange: heading.sectionRange, heading,
        });
      }
    }
  }
  return index;
}

/** 参照種別の表に従い、領域と記録の違いを区別する。 */
export function acceptsReference(reference: Pick<DocumentReference, "kind">, definition: IdDefinition): boolean {
  if (definition.type === "main") return reference.kind === "spec";
  const heading = definition.heading!;
  switch (reference.kind) {
    case "spec": return !heading.inDecisionArea && !heading.inQuestionArea;
    case "decisions": return heading.isDecisionRecord;
    case "questions": return heading.isQuestion;
  }
}

/** 所属先の違反と、確定できる所属関係の循環を全件報告する。 */
function checkParents(
  documents: readonly ParsedDocument[], index: DocumentIndex, diagnostics: CheckDiagnostic[],
): void {
  const edges = new Map<string, { target: string; path: string; line: number }>();
  for (const doc of documents) {
    const parent = doc.attributes.parent_id;
    if (!parent) continue;
    const id = doc.attributes.id?.value;
    const definitions = index.get(parent.value);
    const main = definitions?.filter(({ type }) => type === "main");
    const path = doc.source.path;
    const line = parent.range.line;
    const subjectId = id !== undefined && isFormalId(id) ? id : undefined;
    if (id === parent.value) {
      diagnostics.push({ category: "parent", code: "self-parent", message: "parent_id は自身を指せません。", path, line, id: subjectId });
    } else if (!main?.length) {
      diagnostics.push({
        category: "parent", code: definitions ? "item-parent" : "missing-parent",
        message: definitions ? `parent_id は項目IDを指せません: ${parent.value}` : `所属先の主IDがありません: ${parent.value}`,
        path, line, id: subjectId,
      });
    } else if (subjectId && main.length === 1 && index.get(subjectId)?.length === 1) {
      edges.set(subjectId, { target: parent.value, path, line });
    }
  }
  const processed = new Set<string>();
  for (const start of edges.keys()) {
    const visited = new Set<string>();
    let cursor = start;
    let edge = edges.get(cursor);
    while (edge && !processed.has(cursor) && !visited.has(cursor)) {
      visited.add(cursor);
      cursor = edge.target;
      edge = edges.get(cursor);
    }
    if (visited.has(cursor)) {
      const first = cursor;
      do {
        const { target, path, line } = edges.get(cursor)!;
        diagnostics.push({ category: "parent", code: "parent-cycle", message: "所属関係が循環しています。", path, line, id: cursor });
        cursor = target;
      } while (cursor !== first);
    }
    for (const id of visited) processed.add(id);
  }
}

/** 改名前は追加する組だけ定義の有無を逆に検証する。重複は既存登録を含めて判定する。 */
export function checkRenameMappings(index: DocumentIndex, input: RenameValidation, plannedFrom?: number): RenameDiagnostic[] {
  const { baseIds, pairs } = input;
  const diagnostics: RenameDiagnostic[] = [];
  const oldCounts = new Map<string, number>();
  const newCounts = new Map<string, number>();
  for (const { oldId, newId } of pairs) {
    oldCounts.set(oldId, (oldCounts.get(oldId) ?? 0) + 1);
    newCounts.set(newId, (newCounts.get(newId) ?? 0) + 1);
  }
  for (const [pairIndex, pair] of pairs.entries()) {
    if (plannedFrom !== undefined && pairIndex < plannedFrom) continue;
    const { oldId, newId } = pair;
    /** 現在の定義がない違反でも、仮登録の対象組を特定できるようにする。 */
    function report(code: string, message: string, affected: string): void {
      const definition = (index.get(affected) ?? index.get(newId) ?? index.get(oldId))?.[0];
      diagnostics.push({
        category: "rename", code, message, pairIndex, pair,
        id: isFormalId(affected) ? affected : undefined,
        path: definition?.path ?? null, line: definition?.idRange?.line ?? null,
      });
    }
    if (!isFormalId(oldId) || !baseIds.has(oldId)) report("old-id-not-in-base", "旧IDは基準版の正式IDである必要があります。", oldId);
    if (!isFormalId(newId)) report("invalid-new-id", "新IDの形式が不正です。", newId);
    if (plannedFrom === undefined) {
      if (index.has(oldId)) report("old-id-in-current", "旧IDが現在の編集内容に残っています。", oldId);
      if (!index.has(newId)) report("new-id-not-in-current", "新IDが現在の編集内容にありません。", newId);
    } else {
      if (!index.has(oldId)) report("old-id-not-in-current", "旧IDが現在の編集内容にありません。", oldId);
      if (index.has(newId)) report("new-id-in-current", "新IDが現在の編集内容に存在します。", newId);
    }
    if (baseIds.has(newId)) report("new-id-in-base", "新IDが基準版に存在します。", newId);
    if (oldCounts.get(oldId)! > 1) report("reused-old-id", "同じ旧IDが複数の組で使われています。", oldId);
    if (newCounts.get(newId)! > 1) report("reused-new-id", "同じ新IDが複数の組で使われています。", newId);
  }
  return diagnostics;
}

/** 同一版の全テキストを検証する。仮登録があるときは基準版 ID の集合と全組を渡す。 */
export function checkDocuments(sources: readonly DocumentSource[], rename?: RenameValidation): CheckResult {
  const documents = sources.map(parseDocument);
  const index = buildDocumentIndex(documents);
  const diagnostics: CheckDiagnostic[] = documents.flatMap(({ diagnostics: local }) => local);
  for (const [id, definitions] of index) {
    if (definitions.length < 2) continue;
    for (const definition of definitions) {
      diagnostics.push({
        category: "id", code: "duplicate-id", message: `正式IDが同じ版で重複しています: ${id}`,
        path: definition.path, line: definition.idRange?.line ?? definition.heading!.headingRange.line, id,
      });
    }
  }
  checkParents(documents, index, diagnostics);
  for (const { source, attributes, references } of documents) {
    for (const reference of references) {
      const { kind, target, line } = reference;
      const where = { category: "reference" as const, path: source.path, line };
      if (!isFormalId(target)) {
        const mainId = attributes.id?.value;
        diagnostics.push({
          ...where, code: "invalid-reference-destination", message: `参照先には正式IDを一つ指定してください: ${kind}:${target}`,
          id: mainId !== undefined && isFormalId(mainId) ? mainId : undefined,
        });
        continue;
      }
      const definitions = index.get(target);
      if (!definitions) {
        diagnostics.push({ ...where, code: "missing-reference-target", message: `参照先がありません: ${kind}:${target}`, id: target });
      } else if (!definitions.some((definition) => acceptsReference(reference, definition))) {
        diagnostics.push({ ...where, code: "wrong-reference-kind", message: `参照種別と参照先が一致しません: ${kind}:${target}`, id: target });
      }
    }
  }
  if (rename) diagnostics.push(...checkRenameMappings(index, rename));
  return { ok: diagnostics.length === 0, documents, index, diagnostics };
}
