import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { HtmlContent } from "./html-content.js";
import { mountMermaidWorker } from "./html-mermaid.js";

interface MermaidAssets {
  readonly bundle: string;
  readonly worker: string;
  readonly hashes: readonly string[];
}

interface RendererAssets {
  readonly style: string;
  readonly notices: string;
  readonly mermaid?: MermaidAssets;
}

/** CSP のハッシュを計算する。呼出側はブラウザーが使う改行に正規化する。 */
export function scriptHash(source: string): string {
  return `'sha256-${createHash("sha256").update(source).digest("base64")}'`;
}

/** 生成物に直接埋め込むため、ブラウザーが読む UTF-8 テキストの改行を揃える。 */
async function assetText(specifier: string): Promise<string> {
  return (await readFile(new URL(import.meta.resolve(specifier)), "utf8")).replace(/\r\n?/g, "\n");
}

/** KaTeXのスタイルと、それが参照する全WOFF2を自己完結するCSSにする。 */
async function katexStyles(): Promise<string> {
  const url = new URL(import.meta.resolve("katex/dist/katex.min.css"));
  const css = await readFile(url, "utf8");
  const rules = [...css.matchAll(/src:url\((fonts\/[\w-]+\.woff2)\) format\("woff2"\)(?:,url\([^)]+\) format\("[^"]+"\))*/g)];
  const fonts = await Promise.all(rules.map(async ([rule, name]) =>
    [rule, (await readFile(new URL(name, url))).toString("base64")] as const));
  let style = css;
  for (const [rule, font] of fonts) style = style.replace(rule, `src:url(data:font/woff2;base64,${font}) format("woff2")`);
  if (!rules.length || /@import|url\((?!data:font\/woff2;base64,)|<\/style/i.test(style)) {
    throw new Error("KaTeXのフォント資材をHTMLに同梱できません。");
  }
  return style;
}

/** Mermaidだけを実行する不透明なオリジンのフレーム用に、ライブラリーとCSPを用意する。 */
async function mermaidAssets(): Promise<MermaidAssets> {
  const bundle = await assetText("mermaid/dist/mermaid.min.js");
  const script = `(${mountMermaidWorker.toString()})();`.replace(/\r\n?/g, "\n");
  const hashes = [scriptHash(script), scriptHash(bundle)];
  const worker = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hashes.join(" ")}; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'">
<script>${script}</script>`;
  return { bundle, worker, hashes };
}

/** 使用する描画資材と配布上の通知だけを読み、失敗時は既存HTMLの公開に進まない。 */
export async function readRendererAssets(data: HtmlContent): Promise<RendererAssets> {
  const documents = data.sides.flatMap(({ documents }) => documents);
  const math = documents.some(({ html }) => /class="katex(?:-display|-error)?"/.test(html));
  const diagrams = documents.some(({ html }) => html.includes("<pre data-mermaid>"));
  const [style, mermaid, notices] = await Promise.all([
    math ? katexStyles() : "",
    diagrams ? mermaidAssets() : undefined,
    Promise.all([
      ...(math ? ["katex/LICENSE"] : []),
      ...(diagrams ? ["mermaid/LICENSE", "mermaid/THIRD_PARTY_NOTICES"] : []),
    ].map(assetText)),
  ]);
  return { style, mermaid, notices: notices.join("\n\n") };
}
