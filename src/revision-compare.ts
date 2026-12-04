import {
  contains, includesDecisions, indexSpecs, projectContent, renderRange, specSource, SpecQueryError, within,
  type ComparisonSide, type SpecEntry, type SpecIndex, type SpecReference, type SpecSource,
} from "./spec-content.js";
import { sourceMarkdown } from "./spec-query.js";

export interface ComparisonSelection {
  readonly id?: string;
  readonly fromShortId?: string;
  readonly toShortId?: string;
}

interface ChangeFlags {
  readonly kind: "added" | "deleted" | "modified" | "context";
  readonly renamed: boolean;
  readonly pathChanged: boolean;
  readonly childChanged: boolean;
  readonly reviewCandidate: boolean;
}

export interface RawComparisonPart {
  readonly version: string;
  readonly id: string;
  readonly shortId: string | undefined;
  readonly path: string;
  readonly heading: string;
  readonly markdown: string | undefined;
}

export interface ComparisonPart {
  readonly source: SpecSource;
  readonly path: string;
  readonly heading: string;
  readonly markdown: string | undefined;
  readonly references: readonly SpecReference[];
}

export interface RevisionChange<T = ComparisonPart> extends ChangeFlags {
  readonly before?: T;
  readonly after?: T;
}

export interface RevisionComparison<T = ComparisonPart> {
  readonly from: string;
  readonly to: string;
  readonly changes: readonly RevisionChange<T>[];
}

interface Pair {
  readonly before?: SpecEntry;
  readonly after?: SpecEntry;
}

interface ComparisonScope extends Pair {
  readonly direct: Pair;
}

/** 入力で解決した範囲と、短縮IDの照合で補った範囲を区別する。 */
function select(from: SpecIndex, to: SpecIndex, selection: ComparisonSelection): ComparisonScope | undefined {
  const { id, fromShortId, toShortId } = selection;
  const inputs = [id, fromShortId, toShortId].filter((value) => value !== undefined);
  if (inputs.length > 1) throw new SpecQueryError("id/fromShortId/toShortId", "範囲の指定は1つまでです。");
  if (!inputs.length) return undefined;
  const before = id !== undefined ? from.byId.get(id) : fromShortId !== undefined ? from.byShortId.get(fromShortId) : undefined;
  const after = id !== undefined ? to.byId.get(id) : toShortId !== undefined ? to.byShortId.get(toShortId) : undefined;
  if (fromShortId !== undefined && !before) throw new SpecQueryError("fromShortId", "比較元に対象がありません。");
  if (toShortId !== undefined && !after) throw new SpecQueryError("toShortId", "比較先に対象がありません。");
  if (!before && !after) throw new SpecQueryError("id", "どちらの版にも対象がありません。");
  return {
    before: before ?? (after?.shortId ? from.byShortId.get(after.shortId) : undefined),
    after: after ?? (before?.shortId ? to.byShortId.get(before.shortId) : undefined),
    direct: { before, after },
  };
}

/** 短縮IDが未割当の編集中の仕様は、既存のどの仕様とも一致させない。 */
function match(from: readonly SpecEntry[], to: readonly SpecEntry[], scope: Pair | undefined): Pair[] {
  const next = new Map(to.filter(({ shortId }) => shortId !== undefined).map((entry) => [entry.shortId, entry]));
  const pairs = from.map((before) => {
    let after = before.shortId === undefined ? undefined : next.get(before.shortId);
    if (scope && after && (before === scope.before) !== (after === scope.after)) after = undefined;
    if (after) next.delete(before.shortId);
    return { before, after };
  });
  return [...pairs, ...to.filter(({ shortId }) => shortId === undefined || next.has(shortId)).map((after) => ({ after }))];
}

/** 比較用の本文と属性を取り出し、必要ならリンク先を短縮IDにそろえる。 */
function comparableText(index: SpecIndex, entry: SpecEntry, normalizeLinks: boolean): string {
  const { document, own, heading } = entry;
  const body = { ...own, start: heading.idRange ? heading.idRange.start - 1 : heading.headingRange.start };
  const edits = normalizeLinks ? document.references.flatMap(({ kind, target, destinationRange }) => {
    if (!destinationRange || !contains(body, destinationRange)) return [];
    const shortId = index.byId.get(target)?.shortId;
    return shortId ? [{ range: destinationRange, text: `${kind}:${shortId}` }] : [];
  }) : [];
  const text = renderRange(document.source.text, body, edits).trimEnd();
  const attributes = entry.main ? [document.kind, document.attributes.parent_id?.value] : [];
  return JSON.stringify([heading.level, attributes, text]);
}

/** 参照元の原文が不変の場合や、同じ仕様への改名でリンク先だけを書き換えた場合を除く。 */
function ownChanged(from: SpecIndex, before: SpecEntry, to: SpecIndex, after: SpecEntry): boolean {
  return comparableText(from, before, false) !== comparableText(to, after, false) &&
    comparableText(from, before, true) !== comparableText(to, after, true);
}

/** 子項目だけの変更を親へ伝え、本文は項目を分けて一度だけ出す。 */
function compare<T>(
  from: SpecIndex, to: SpecIndex, pairs: readonly Pair[],
  render: (index: SpecIndex, entry: SpecEntry, includeText: boolean) => T,
  visibleChange: (before: SpecEntry, after: SpecEntry) => boolean,
): RevisionComparison<T> {
  const changedParents = new Set<SpecEntry>();
  const rows = pairs.map(({ before, after }) => {
    const renamed = Boolean(before && after && before.id !== after.id);
    const pathChanged = Boolean(before && after && before.document.source.path !== after.document.source.path);
    const changed = !before || !after || renamed || visibleChange(before, after);
    if (changed) {
      for (const entry of [before, after]) {
        for (let parent = entry?.parent; parent; parent = parent.parent) changedParents.add(parent);
      }
    }
    return { before, after, renamed, pathChanged, changed };
  });
  const changes = rows.flatMap(({ before, after, renamed, pathChanged, changed }): RevisionChange<T>[] => {
    const childChanged = Boolean((before && changedParents.has(before)) || (after && changedParents.has(after)));
    if (!changed && !pathChanged && !childChanged) return [];
    const kind = !before ? "added" : !after ? "deleted" : changed || pathChanged ? "modified" : "context";
    return [{
      kind, renamed, pathChanged, childChanged, reviewCandidate: changed,
      before: before && render(from, before, changed || pathChanged),
      after: after && render(to, after, changed || pathChanged),
    }];
  });
  return { from: from.version, to: to.version, changes };
}

/** HTML用の比較。設計判断・正式ID・原文を保持し、編集中の比較側も受け取れる。 */
export function compareRevisions(fromSide: ComparisonSide, toSide: ComparisonSide, selection: ComparisonSelection = {}):
RevisionComparison<RawComparisonPart> {
  const from = indexSpecs(fromSide);
  const to = indexSpecs(toSide);
  const scope = select(from, to, selection);
  const pairs = match(entries(from, scope, "before", true), entries(to, scope, "after", true), scope);
  return compare(from, to, pairs, rawPart,
    (before, after) => ownChanged(from, before, to, after));
}

/** 保存版の比較をLLM向けに出力する。正式IDを表示せず、改名は変更フラグで伝える。 */
export function viewRevisions(from: SpecIndex, to: SpecIndex, selection: ComparisonSelection): RevisionComparison {
  const scope = select(from, to, selection);
  const argument = selection.id !== undefined ? "id" : selection.fromShortId !== undefined ? "fromShortId" : "toShortId";
  const direct = scope?.direct;
  const beforeDirect = direct?.before ? includesDecisions(direct.before, argument) : false;
  const afterDirect = direct?.after ? includesDecisions(direct.after, argument) : false;
  // 明示された判断と同一の判断だけ、短縮IDの照合で補った側でも比較する。
  const beforeDecisions = beforeDirect || (!direct?.before && afterDirect && !!scope?.before && includesDecisions(scope.before));
  const afterDecisions = afterDirect || (!direct?.after && beforeDirect && !!scope?.after && includesDecisions(scope.after));
  const pairs = match(entries(from, scope, "before", beforeDecisions), entries(to, scope, "after", afterDecisions), scope);
  return compare(from, to, pairs, outputPart, (before, after) => llmOwnChanged(from, before, to, after));
}

/** 判断の引用だけの差を除き、短縮表示で同じになる所属属性の変更は残す。 */
function llmOwnChanged(from: SpecIndex, before: SpecEntry, to: SpecIndex, after: SpecEntry): boolean {
  if (!ownChanged(from, before, to, after)) return false;
  if (before.main && after.main && before.document.attributes.parent_id?.value !== after.document.attributes.parent_id?.value) {
    return true;
  }
  // 範囲選択で判断領域を除外済みで、ownには下位見出しがない。
  return projectContent(from, before.document, before.own, true).markdown.trimEnd() !==
    projectContent(to, after.document, after.own, true).markdown.trimEnd();
}

/** 範囲未指定なら全件、片側に指定範囲がなければ空とする。 */
function entries(index: SpecIndex, scope: Pair | undefined, side: keyof Pair, decisions: boolean): SpecEntry[] {
  const root = scope?.[side];
  if (scope && !root) return [];
  return [...index.byId.values()].filter((entry) => (!root || within(entry, root)) && (decisions || !entry.heading.inDecisionArea));
}

/** HTMLに渡す原文は、配置・正式IDを含めて加工しない。 */
function rawPart(index: SpecIndex, entry: SpecEntry, includeText: boolean): RawComparisonPart {
  const { document: { source: { path, text } }, heading: { headingRange }, own, id, shortId } = entry;
  return { version: index.version, id, shortId, path,
    heading: text.slice(headingRange.start, headingRange.end).trimEnd(),
    markdown: includeText ? text.slice(own.start, own.end) : undefined };
}

/** LLM向けに見出し・本文・参照を同じ規則で短縮する。 */
function outputPart(index: SpecIndex, entry: SpecEntry, includeText: boolean): ComparisonPart {
  const heading = projectContent(index, entry.document, entry.heading.headingRange, true).markdown.trimEnd();
  const part = includeText ? projectContent(index, entry.document, entry.own, true) : undefined;
  return { source: specSource(index, entry), path: entry.document.source.path, heading,
    markdown: part?.markdown, references: part?.references ?? [] };
}

/** JSONと同じ差分・出典・レビュー候補をMarkdownでも表示する。 */
export function renderComparison({ from, to, changes }: RevisionComparison): string {
  const labels = { added: "追加", deleted: "削除", modified: "変更", context: "子項目のみ変更" };
  const rows = changes.map(({ kind, renamed, childChanged, pathChanged, reviewCandidate, before, after }) => {
    const flags = [renamed && "改名", pathChanged && "配置変更", childChanged && "子項目に変更あり",
      reviewCandidate && "レビュー候補"].filter(Boolean);
    const sides = [before && renderPart("変更前", before), after && renderPart("変更後", after)].filter(Boolean);
    return `## ${[labels[kind], ...flags].join("・")}\n\n${sides.join("\n\n")}`;
  });
  return [`# ${from} → ${to}`, ...rows].join("\n\n") + "\n";
}

/** 親の文脈だけを返す場合は見出しと出典を示し、本文は重ねない。 */
function renderPart(label: string, part: ComparisonPart): string {
  return `${label}: ${sourceMarkdown(part.source)}\n\n配置: ${part.path}\n\n${part.markdown ?? part.heading}`;
}
