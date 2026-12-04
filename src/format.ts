import { frontMatterBoundary } from "./document.js";
import { headingParts, parseMarkdown } from "./markdown.js";
import { splitLines, type TextEdit } from "./source.js";

export interface FormatResult {
  readonly text: string;
  readonly lines: readonly number[];
}

/** 構文を変えずに LF・末尾改行・ATX 見出しの区切りを揃え、不適合の元の行を返す。 */
export function formatDocument(text: string): FormatResult {
  const lines = splitLines(text);
  const bodyLine = frontMatterBoundary(lines).bodyLine;
  const tokens = parseMarkdown(lines, bodyLine);
  const edits: TextEdit[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "heading_open" && token.tag !== "h1" && token.markup.startsWith("#")) {
      edits.push(...headingParts(token, tokens[i + 1], lines, bodyLine).spacing);
    }
  }
  const affected = new Set(edits.map(({ range }) => range.line));
  lines.forEach(({ ending }, index) => {
    if (ending.startsWith("\r")) affected.add(index + 1);
  });
  if (!text.endsWith("\n") && !text.endsWith("\r")) affected.add(lines.length);
  if (!affected.size) return { text, lines: [] };

  const pieces: string[] = [];
  let offset = 0;
  for (const { range, text: replacement } of edits) {
    pieces.push(text.slice(offset, range.start), replacement);
    offset = range.end;
  }
  pieces.push(text.slice(offset));
  const normalized = pieces.join("").replace(/\r\n?/g, "\n");
  return {
    text: normalized.endsWith("\n") ? normalized : normalized + "\n",
    lines: [...affected].sort((a, b) => a - b),
  };
}
