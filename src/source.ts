export interface DocumentSource {
  readonly path: string;
  readonly text: string;
}

/** 元テキスト上の UTF-16 オフセット（終端を含まない）と 1 始まりの開始行。 */
export interface SourceRange {
  readonly start: number;
  readonly end: number;
  readonly line: number;
}

export interface SourceLine {
  readonly text: string;
  readonly start: number;
  readonly ending: string;
}

export interface TextEdit {
  readonly range: SourceRange;
  readonly text: string;
}

/** 元のオフセットを保って改行を分離し、先頭の BOM は構文の外に置く。 */
export function splitLines(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = text.startsWith("\uFEFF") ? 1 : 0;
  for (const match of text.matchAll(/\r\n?|\n/g)) {
    lines.push({ text: text.slice(start, match.index), start, ending: match[0] });
    start = match.index + match[0].length;
  }
  lines.push({ text: text.slice(start), start, ending: "" });
  return lines;
}

/** 連続する行を、末尾の改行を含む元テキストの範囲として返す。 */
export function lineRange(
  lines: readonly SourceLine[], startLine: number, endLine: number, textLength: number,
): SourceRange {
  return {
    start: lines[startLine].start,
    end: lines[endLine]?.start ?? textLength,
    line: startLine + 1,
  };
}
