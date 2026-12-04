import type { StateBlock, StateInline } from "markdown-it";

/** インラインコードとエスケープは標準ルールへ委ね、単独のドル記号の組だけを式にする。 */
export function inlineMath(state: StateInline, silent: boolean): boolean {
  const { pos: start, posMax: end, src } = state;
  if (src[start] !== "$" || src[start + 1] === "$" || src[start - 1] === "$") return false;
  for (let cursor = start + 1; cursor < end; cursor++) {
    const char = src[cursor];
    if (char === "\n" || char === "`") return false;
    if (char === "\\" && /[\\$`]/.test(src[cursor + 1] ?? "")) {
      cursor++;
      continue;
    }
    if (char !== "$") continue;
    if (src[cursor + 1] === "$") return false;
    const content = src.slice(start + 1, cursor);
    if (!content.trim()) return false;
    if (!silent) state.push("math_inline", "math", 0).content = content;
    state.pos = cursor + 1;
    return true;
  }
  return false;
}

/** 行末の二重ドルのうちエスケープされていないものを終端とする。 */
function displayEnd(line: string): number | undefined {
  const end = line.trimEnd().length - 2;
  if (end < 0 || line.slice(end, end + 2) !== "$$" || line[end - 1] === "$") return undefined;
  let backslashes = 0;
  for (let i = end - 1; line[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 0 ? end : undefined;
}

/** 独立式を一行または複数行から得る。コードやコンテナーの外へは範囲を広げない。 */
export function blockMath(state: StateBlock, start: number, end: number, silent: boolean): boolean {
  if (state.sCount[start] - state.blkIndent >= 4) return false;
  const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
  if (!line.startsWith("$$") || line[2] === "$") return false;
  const opening = line.slice(2);
  const sameLineEnd = displayEnd(opening);
  let close = start;
  let content = "";
  if (sameLineEnd !== undefined) {
    content = opening.slice(0, sameLineEnd);
  } else {
    for (close = start + 1; close < end; close++) {
      if (!state.isEmpty(close) && state.sCount[close] < state.blkIndent) return false;
      const current = state.src.slice(state.bMarks[close] + state.tShift[close], state.eMarks[close]);
      if (/^(?:`{3,}|~{3,})/.test(current)) return false;
      const offset = displayEnd(current);
      if (current.startsWith("$$") && offset !== 0) return false;
      if (offset === undefined) continue;
      if (state.sCount[close] - state.blkIndent >= 4) continue;
      content = `${opening}\n${state.getLines(start + 1, close, state.blkIndent, true)}${current.slice(0, offset)}`;
      break;
    }
    if (close === end) return false;
  }
  if (!content.trim()) return false;
  if (!silent) {
    state.line = close + 1;
    const token = state.push("math_block", "math", 0);
    token.block = true;
    token.map = [start, close + 1];
    token.content = content;
  }
  return true;
}
