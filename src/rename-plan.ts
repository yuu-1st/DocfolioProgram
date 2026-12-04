import { buildDocumentIndex, checkDocuments, checkRenameMappings, type CheckDiagnostic, type RenamePair } from "./check.js";
import { attributeIdEdit, parseDocument, type ParsedDocument } from "./document.js";
import type { DocumentSource, SourceRange, TextEdit } from "./source.js";

export interface RenameFile {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

export type RenamePlan =
  | { readonly ok: true; readonly files: readonly RenameFile[] }
  | { readonly ok: false; readonly diagnostics: readonly CheckDiagnostic[] };

/** 共通パーサーが定義・所属・参照として認識した場所だけを更新対象にする。 */
function rewrite(parsed: ParsedDocument, replacements: ReadonlyMap<string, string>): string {
  const { text } = parsed.source;
  const edits: TextEdit[] = [];
  for (const attribute of [parsed.attributes.id, parsed.attributes.parent_id]) {
    const newId = attribute && replacements.get(attribute.value);
    if (attribute && newId) edits.push(attributeIdEdit(text, attribute, newId));
  }
  /** 範囲がなければ別の場所を検索して補わず、中止する。 */
  function add(range: SourceRange | undefined, replacement: string, line: number): void {
    if (!range) throw new Error(`改名位置を特定できません: ${parsed.source.path}:${line}`);
    edits.push({ range, text: replacement });
  }
  for (const heading of parsed.headings) {
    const newId = heading.id && replacements.get(heading.id);
    if (newId) add(heading.idRange, newId, heading.headingRange.line);
  }
  for (const reference of parsed.references) {
    const newId = replacements.get(reference.target);
    if (newId) add(reference.destinationRange, `${reference.kind}:${newId}`, reference.line);
  }
  let result = text;
  let limit = text.length;
  for (const edit of edits.sort((a, b) => b.range.start - a.range.start)) {
    const { start, end, line } = edit.range;
    if (start < 0 || start >= end || end > limit) throw new Error(`改名位置が重なっているか不正です: ${parsed.source.path}:${line}`);
    result = result.slice(0, start) + edit.text + result.slice(end);
    limit = start;
  }
  return result;
}

/** 全組の事前条件と、一括適用後の文書・仮登録の整合をメモリ上で確認する。 */
export function planRename(
  sources: readonly DocumentSource[], baseIds: ReadonlySet<string>,
  pending: readonly RenamePair[], changes: readonly RenamePair[],
): RenamePlan {
  const parsed = sources.map(parseDocument);
  const pairs = [...pending, ...changes];
  const diagnostics = [
    ...checkRenameMappings(buildDocumentIndex(parsed), { baseIds, pairs }, pending.length),
    ...parsed.flatMap((doc) => doc.diagnostics.filter(({ code }) => code === "unsupported-yaml-reference")),
  ];
  if (diagnostics.length) return { ok: false, diagnostics };
  const replacements = new Map(changes.map(({ oldId, newId }) => [oldId, newId]));
  const files: RenameFile[] = [];
  const updated = parsed.map((doc) => {
    const after = rewrite(doc, replacements);
    const { path, text: before } = doc.source;
    if (after !== before) files.push({ path, before, after });
    return { path, text: after };
  });
  const checked = checkDocuments(updated, { baseIds, pairs });
  return checked.ok ? { ok: true, files } : { ok: false, diagnostics: checked.diagnostics };
}
