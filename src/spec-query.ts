import {
  contains, includesDecisions, projectContent, specSource, SpecQueryError, within,
  type SpecEntry, type SpecIndex, type SpecReference, type SpecSource,
} from "./spec-content.js";

export type QueryFormat = "json" | "md";

export interface SpecSelection {
  readonly id?: string;
  readonly shortId?: string;
}

export interface SpecReadResult {
  readonly source: SpecSource;
  readonly heading: string;
  readonly markdown: string;
  readonly references: readonly SpecReference[];
}

export interface SpecQuestion {
  readonly source: SpecSource;
  readonly heading: string;
  readonly items: readonly {
    readonly label: "判断が必要な内容" | "影響範囲" | "備考";
    readonly markdown: string;
  }[];
  readonly references: readonly SpecReference[];
}

/** 指定した側だけで解決し、範囲指定の不足・重複を区別する。 */
function select(index: SpecIndex, { id, shortId }: SpecSelection, required: boolean): SpecEntry | undefined {
  if (id !== undefined && shortId !== undefined) throw new SpecQueryError("id/shortId", "どちらか一方だけを指定してください。");
  if (id === undefined && shortId === undefined) {
    if (required) throw new SpecQueryError("id/shortId", "どちらか一方を指定してください。");
    return undefined;
  }
  const entry = id !== undefined ? index.byId.get(id) : index.byShortId.get(shortId!);
  if (!entry) throw new SpecQueryError(id !== undefined ? "id" : "shortId", "指定した版に対象がありません。");
  return entry;
}

/** 保存版から見出しの全範囲を、参照先の本文を埋め込まずに取得する。 */
export function readSpec(index: SpecIndex, selection: SpecSelection): SpecReadResult {
  const entry = select(index, selection, true)!;
  const decisions = includesDecisions(entry, selection.id !== undefined ? "id" : "shortId");
  return {
    source: specSource(index, entry),
    heading: projectContent(index, entry.document, entry.heading.headingRange, decisions).markdown.trimEnd(),
    ...projectContent(index, entry.document, entry.scope, decisions),
  };
}

/** 選択された範囲に入る論点ごとに、検証済みの3項目を取得する。 */
export function readQuestions(index: SpecIndex, selection: SpecSelection): SpecQuestion[] {
  const root = select(index, selection, false);
  const questions: SpecQuestion[] = [];
  for (const document of root ? [root.document] : index.documents) {
    for (const question of document.questions) {
      const entry = index.byId.get(question.heading.id!);
      if (!entry) throw new Error(`論点の範囲を特定できません: ${document.source.path}:${question.heading.headingRange.line}`);
      if (entry.heading.inDecisionArea || (root && !within(entry, root))) continue;
      const items = question.items.map(({ label, range }) => ({
        label, markdown: projectContent(index, document, range, false).markdown.trimEnd(),
      }));
      const { references } = projectContent(index, document, entry.scope, false);
      questions.push({
        source: specSource(index, entry),
        heading: projectContent(index, document, question.heading.headingRange, false).markdown.trimEnd(),
        items, references,
      });
    }
  }
  return questions;
}

/** JSONとMarkdownで同じ見出し・本文・リンク・出典を伝える。 */
export function renderSpecRead(result: SpecReadResult): string {
  return `${sourceMarkdown(result.source)}\n\n${result.markdown}`;
}

/** 論点の見出しと3項目のMarkdownを、版付きの出典とともに並べる。 */
export function renderQuestions(questions: readonly SpecQuestion[]): string {
  return questions.map(({ source, heading, items }) =>
    `${heading}\n\n${sourceMarkdown(source)}\n\n${items.map(({ markdown }) => markdown).join("\n")}\n`).join("\n");
}

/** Markdownでも省略せず、版と短縮IDを併記する。 */
export function sourceMarkdown({ version, shortId }: SpecSource): string {
  return `出典: ${version} / ${shortId}`;
}
