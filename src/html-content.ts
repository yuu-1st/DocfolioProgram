import katex from "katex";
import MarkdownIt, { type Token } from "markdown-it";
import { acceptsReference, buildDocumentIndex } from "./check.js";
import { frontMatterBoundary } from "./document.js";
import { inlineReference, parseMarkdown } from "./markdown.js";
import { compareRevisions } from "./revision-compare.js";
import { indexSpecs, type ComparisonSide, type SpecEntry } from "./spec-content.js";
import { splitLines } from "./source.js";

export const currentHtmlVersion = "current";

export interface HtmlSection {
  readonly id: string;
  readonly shortId: string | undefined;
  readonly depth: number;
}

export interface HtmlDocument {
  readonly key: string;
  readonly path: string;
  readonly title: string;
  readonly html: string;
  readonly sections: readonly HtmlSection[];
}

export interface HtmlSide {
  readonly version: string;
  readonly documents: readonly HtmlDocument[];
}

export interface HtmlChange {
  readonly before?: string;
  readonly after?: string;
  readonly changed: boolean;
  readonly renamed: boolean;
  readonly pathChanged: boolean;
  readonly childChanged: boolean;
}

export interface HtmlComparison {
  readonly from: string;
  readonly to: string;
  readonly changes: readonly HtmlChange[];
}

export interface HtmlContent {
  readonly projectId: string;
  readonly revisions: readonly string[];
  readonly latest: string | undefined;
  readonly sides: readonly HtmlSide[];
  readonly comparisons: readonly HtmlComparison[];
}

const { renderer, utils: { escapeHtml: escape } } = new MarkdownIt();
const reservedLink = /^(?:spec|decisions|questions):/i;
const stockFence = renderer.rules.fence!;

// 共通構文で HTML ブロックとして認識しても、ブラウザーには常に文字列として渡す。
renderer.rules.html_block = (tokens, index) => `<pre class="raw-html">${escape(tokens[index].content)}</pre>\n`;
renderer.rules.html_inline = (tokens, index) => escape(tokens[index].content);
renderer.rules.reference_definition = () => "";

/** 信頼を要するTeX命令は許可せず、不正な式は原文を読める状態にする。 */
function renderMath(content: string, displayMode: boolean): string {
  const markup = katex.renderToString(content, {
    displayMode, trust: false, throwOnError: false, strict: "ignore", maxExpand: 1000, maxSize: 50,
  });
  return displayMode ? `${markup}\n` : markup;
}

renderer.rules.math_inline = (tokens, index) => renderMath(tokens[index].content, false);
renderer.rules.math_block = (tokens, index) => renderMath(tokens[index].content, true);
renderer.rules.fence = (tokens, index, options, env, self) => {
  const token = tokens[index];
  return token.info.trim().split(/\s+/, 1)[0] === "mermaid"
    ? `<pre data-mermaid><code>${escape(token.content)}</code></pre>\n`
    : stockFence(tokens, index, options, env, self);
};

/** 共通構文が認識したリンクだけに、版内の参照解決結果を付ける。 */
function decorateLinks(children: readonly Token[], definitions: ReturnType<typeof buildDocumentIndex>): void {
  let open: Token | undefined;
  for (const token of children) {
    if (token.type === "link_open") {
      open = token;
    } else if (token.type === "link_close" && open) {
      const reference = inlineReference(token);
      if (reference) {
        const definition = definitions.get(reference.target)?.[0];
        open.attrSet("href", "#");
        open.attrSet("data-ref", reference.target);
        open.attrSet("data-kind", reference.kind);
        if (!definition || !acceptsReference(reference, definition)) {
          open.attrSet("class", "broken");
          open.attrSet("data-error", definition ? "参照種別と参照先が一致しません。" : "参照先が存在しません。");
        }
      } else if (reservedLink.test(open.attrGet("href") ?? "")) {
        open.attrs = (open.attrs ?? []).filter(([name]) => name !== "href");
      }
      open = undefined;
    }
  }
}

/** 文書を全体で解析し、表、リスト、定義形式リンクなどの文脈を保つ。 */
function renderDocument(entries: readonly SpecEntry[], definitions: ReturnType<typeof buildDocumentIndex>):
HtmlDocument {
  const { document, heading, id, shortId } = entries[0];
  const lines = splitLines(document.source.text);
  const { bodyLine } = frontMatterBoundary(lines);
  const byLine = new Map(entries.map((entry) => [entry.heading.headingRange.line, entry]));
  const tokens = parseMarkdown(lines, bodyLine, (open, inline) => {
    const entry = byLine.get(bodyLine + open.map![0] + 1);
    if (!entry) return;
    open.attrSet("data-heading", entry.id);
    // 正式IDを Markdown のリンクや装飾として解釈させず、番号とタイトルは通常どおり描画する。
    const { idRange, number, title } = entry.heading;
    if (idRange) inline.content = number ? `${number} ${title}` : title;
  });
  for (const token of tokens) {
    if (token.children) decorateLinks(token.children, definitions);
  }
  const path = document.source.path;
  const attributes = [`配置: ${path}`, `主ID: ${id}`, document.kind && `kind: ${document.kind}`,
    document.attributes.parent_id && `parent_id: ${document.attributes.parent_id.value}`].filter(Boolean).join(" ／ ");
  return {
    key: shortId ?? `id:${id}`, path, title: heading.title,
    html: `<p class="document-attributes">${escape(attributes)}</p>\n` + renderer.render(tokens, {}, {}),
    sections: entries.map(({ id, shortId, heading }) => ({ id, shortId, depth: heading.level })),
  };
}

/** 重複や照合できない見出しの診断を、版番号と入力位置付きで返す。 */
function renderSide(side: ComparisonSide): HtmlSide {
  try {
    const index = indexSpecs(side);
    const definitions = buildDocumentIndex(index.documents);
    const grouped = new Map<string, SpecEntry[]>();
    for (const entry of index.byId.values()) {
      if (entry.heading.form !== "atx") {
        throw new Error(`ATX形式の見出しが必要です: ${entry.document.source.path}:${entry.heading.headingRange.line}`);
      }
      const path = entry.document.source.path;
      const entries = grouped.get(path);
      if (entries) entries.push(entry);
      else grouped.set(path, [entry]);
    }
    return { version: side.version, documents: [...grouped.values()].map((entries) => renderDocument(entries, definitions)) };
  } catch (error) {
    throw new Error(`${side.version === currentHtmlVersion ? "現在の編集内容" : side.version}: ${
      error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** 同じ比較計算で方向別の変更を求め、表示本文の重複はデータに持たない。 */
export function buildHtmlContent(projectId: string, saved: readonly ComparisonSide[], current: ComparisonSide): HtmlContent {
  const all = [...saved, current];
  const sides = all.map(renderSide);
  const comparisons = saved.flatMap((from) => all.filter((to) => to !== from).map((to): HtmlComparison => {
    const result = compareRevisions(from, to);
    return {
      from: result.from, to: result.to,
      changes: result.changes.map(({ before, after, reviewCandidate, renamed, pathChanged, childChanged }) => ({
        before: before?.id, after: after?.id, changed: reviewCandidate, renamed, pathChanged, childChanged,
      })),
    };
  }));
  const revisions = saved.map(({ version }) => version);
  return { projectId, revisions, latest: revisions.at(-1), sides, comparisons };
}
