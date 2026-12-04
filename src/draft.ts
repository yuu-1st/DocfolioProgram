import { parseMarkdown } from "./markdown.js";
import { splitLines } from "./source.js";

const example = "（例）編集・保存の処理契約を追加した。";

/** 後続の init が Draft を新規作成するときに使う初期内容。 */
export const initialDraft = `# 変更概要\n\n${example}\n\n# 備考\n\n（任意）\n`;

/** コード内の見出しや、引用・箇条書きの中の H1 は Draft の節を区切らない。 */
function draftHeadings(text: string) {
  const lines = splitLines(text);
  const tokens = parseMarkdown(lines, 0);
  return tokens.flatMap((token, index) => token.type === "heading_open" && token.tag === "h1" &&
    token.level === 0 && token.map
    ? [{ title: tokens[index + 1].content, start: lines[token.map[0]].start, end: lines[token.map[1]]?.start ?? text.length }]
    : []);
}

/** 記入例・空白だけの概要は入力なしとして扱う。 */
export function draftSummary(text: string): string | null {
  const headings = draftHeadings(text);
  const index = headings.findIndex(({ title }) => title === "変更概要");
  if (index < 0) return null;
  const summary = text.slice(headings[index].end, headings[index + 1]?.start).trim();
  return summary && summary !== example ? summary : null;
}

/** 次回メモを失わずに 2 節へ格納できる場合だけ、公開後の Draft を用意する。 */
export function nextDraft(next: string | undefined): Buffer {
  if (next === undefined) return Buffer.from(initialDraft);
  const summarySection = `# 変更概要\n\n${next}\n\n`;
  const text = `${summarySection}# 備考\n\n（任意）\n`;
  const headings = draftHeadings(text);
  if (headings.length !== 2 || headings[1].title !== "備考" || headings[1].start !== summarySection.length) {
    throw new Error("次回メモを Draft の変更概要へそのまま格納できません。H1 や閉じていない Markdown ブロックを確認してください。");
  }
  return Buffer.from(text);
}
