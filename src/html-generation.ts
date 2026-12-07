import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HtmlGenerator, HtmlGenerationInput } from "./editing.js";
import { buildHtmlContent, currentHtmlVersion, type HtmlContent } from "./html-content.js";
import { createHtmlDiff } from "./html-diff.js";
import { connectMermaid } from "./html-mermaid.js";
import { readRendererAssets, scriptHash } from "./html-renderer-assets.js";
import { mountHtmlViewer } from "./html-viewer.js";
import { SessionLockError } from "./session-lock.js";
import { reason } from "./session-store.js";
import type { ComparisonSide } from "./spec-content.js";
import { fileHash, inspectPath, requireDirectory } from "./store-files.js";
import { collectDocuments } from "./workspace.js";

const style = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; }
  /* 本文表示時だけ、実際のヘッダーの高さを除いた領域を本文欄に割り当てる。 */
  body:has(#columns > article) { display: grid; height: 100dvh; grid-template-rows: auto minmax(0, 1fr); }
  header { position: sticky; top: 0; z-index: 1; background: Canvas; padding: .8rem 1rem; border-bottom: 1px solid GrayText; }
  header label, header a, header button { margin-right: .8rem; }
  header p { margin: .4rem 0 0; }
  #documents { margin: 1rem; }
  #documents:empty { display: none; }
  #columns { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); align-items: start; }
  #columns.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #columns article { box-sizing: border-box; padding: 1rem; overflow: auto; max-height: 100%; overflow-wrap: anywhere; }
  #columns.two article + article { border-inline-start: 1px solid GrayText; }
  article section { margin-block: 1rem; }
  table { border-collapse: collapse; }
  td, th { border: 1px solid GrayText; padding: .25rem .5rem; }
  pre { background: color-mix(in srgb, Canvas, CanvasText 8%); padding: .5rem; overflow: auto; }
  img { max-width: 100%; }
  .mermaid-diagram { display: block; background: white; }
  .mermaid-sandbox { position: fixed; left: -200vw; top: 0; width: 1200px; height: 800px;
    visibility: hidden; pointer-events: none; }
  .document-attributes, .change-note { font-size: .85rem; }
  .added, .deleted { padding: .15rem .5rem; color: #141414; }
  .added { border-inline-start: 4px solid #19713a; background: #e2f5e7; }
  .deleted { border-inline-start: 4px solid #a03745; background: #fce4e7; }
  .added a, .deleted a { color: #123aa0; }
  .added pre, .deleted pre { background: #ffffff70; }
  .diff-modified { background-color: #fff0b3; color: #141414; }
  .diff-added { background-color: #e2f5e7; color: #141414; text-decoration: none; }
  .diff-deleted { background-color: #fce4e7; color: #141414; text-decoration: line-through; }
  :is(.diff-modified, .diff-added, .diff-deleted) a:not(.broken) { color: #123aa0; }
  .diff-code-line { display: block; min-height: 1lh; }
  .diff-line { box-decoration-break: clone; }
  .diff-cell-replaced > :is(del, ins) { display: block; }
  .diff-deleted :is(td, th) { text-decoration: line-through; }
  .diff-deleted.diff-formula { text-decoration: none; }
  .diff-deleted :is(.katex, .katex-error) { display: inline-block; }
  .broken, .added .broken, .deleted .broken { color: #b44247; text-decoration: underline wavy; }
  .heading-check { display: inline-flex; vertical-align: middle; flex-direction: column; align-items: center;
    margin-inline-end: .5rem; }
  .heading-check small, .heading-id { font-size: .62rem; }
  .heading-id { display: block; margin-block-start: 1rem; overflow-wrap: anywhere; }
  .heading-id + [data-heading] { margin-block-start: .2rem; }
  #preview { position: fixed; z-index: 2; width: min(30rem, calc(100vw - 1rem)); max-height: 45vh; overflow: auto;
    box-sizing: border-box; padding: .65rem; border: 1px solid GrayText; background: Canvas; color: CanvasText; cursor: pointer; }
`;

/** JSON を HTML のスクリプトデータ領域から抜け出せない形にする。 */
function embeddedData(data: unknown): string {
  return JSON.stringify(data).replace(/[<>&]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** 版を含むページを単一ファイルにし、外部スクリプトを許可しない。 */
async function renderViewer(data: HtmlContent): Promise<string> {
  const assets = await readRendererAssets(data);
  const script = `(${mountHtmlViewer.toString()})((${connectMermaid.toString()})(),(${createHtmlDiff.toString()}));`.replace(/\r\n?/g, "\n");
  // srcdoc は親の CSP を継承し、フレーム自身のポリシーでさらに制限する。
  const hashes = [scriptHash(script), ...(assets.mermaid?.hashes ?? [])].join(" ");
  const mermaid = assets.mermaid && { bundle: assets.mermaid.bundle, worker: assets.mermaid.worker };
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hashes}; style-src 'unsafe-inline'; img-src 'self' data:; font-src data:; ${assets.mermaid ? "frame-src about:; " : ""}base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Docfolio — 文書の閲覧と比較</title>
<style>${style}${assets.style}</style>
</head>
<body>
<header>
  <button type="button" id="viewer-back" disabled>戻る</button>
  <a id="viewer-index" href="#">文書一覧</a>
  <label>比較元 <select id="viewer-from"></select></label>
  <label>表示・比較先 <select id="viewer-to"></select></label>
  <p id="viewer-status" role="status"></p>
  <p id="storage-status" role="status"></p>
</header>
<noscript>閲覧と比較には JavaScript が必要です。</noscript>
<ul id="documents"></ul>
<main id="columns"></main>
<div id="preview" role="button" tabindex="0" aria-label="参照先を右側に開く" hidden></div>
<script type="application/json" id="docfolio-data">${embeddedData(data)}</script>
${mermaid ? `<script type="application/json" id="docfolio-mermaid">${embeddedData(mermaid)}</script>` : ""}
${assets.notices ? `<script type="application/json" id="docfolio-renderer-notices">${embeddedData(assets.notices)}</script>` : ""}
<script>${script}</script>
</body>
</html>
`;
}

/** 正式IDと仮登録の新ID→旧IDを使い、未割当のIDには番号を発行しない。 */
function currentIds(input: HtmlGenerationInput, latest: ComparisonSide | undefined): ComparisonSide["ids"] {
  const ids = new Map(latest?.ids.map(({ id, shortId }) => [id, shortId]));
  for (const { oldId, newId } of input.pendingRenames) {
    const shortId = latest?.ids.find(({ id }) => id === oldId)?.shortId;
    if (shortId) ids.set(newId, shortId);
    else ids.delete(newId);
  }
  return [...ids].map(([id, shortId]) => ({ id, shortId }));
}

/** 全文を同じディレクトリで書き終えてから一度の rename で既存の入口を置き換える。 */
async function publishHtml(directory: string, page: string, check?: () => Promise<void>): Promise<void> {
  // ページが完成してから、欠落している出力先だけを補う。
  if (!(await inspectPath(directory))) {
    if (check) await check();
    await mkdir(directory);
  }
  await requireDirectory(directory);
  const entry = join(directory, "index.html");
  const previous = await fileHash(entry);
  const mode = (await inspectPath(entry))?.mode;
  const temporary = join(directory, `.docfolio-html-${randomUUID()}.tmp`);
  if (check) await check();
  const handle = await open(temporary, "wx", mode === undefined ? 0o600 : mode & 0o777);
  try {
    try {
      await handle.writeFile(page, "utf8");
      if (mode !== undefined) await handle.chmod(mode & 0o777);
    } finally {
      await handle.close();
    }
    if (await fileHash(entry) !== previous) throw new Error("生成中に既存の index.html が変更されました。");
    if (check) await check();
    await rename(temporary, entry);
  } catch (error) {
    try {
      await rm(temporary, { force: true });
    } catch (cleanup) {
      throw new Error(`${reason(error)}（一時ファイルを削除できません: ${reason(cleanup)}）`, { cause: error });
    }
    throw error;
  }
}

/** EditingSession から前提検査済みの入力を受け取り、HTMLだけを公開する。 */
export const generateHtml: HtmlGenerator = async (input) => {
  try {
    const saved: ComparisonSide[] = [];
    for (const { version } of input.revisions) saved.push(await input.restoreRevision(version));
    const current: ComparisonSide = {
      version: currentHtmlVersion,
      documents: await collectDocuments(input.documentRoot),
      ids: currentIds(input, saved.at(-1)),
    };
    const page = await renderViewer(buildHtmlContent(input.projectId, saved, current));
    await publishHtml(input.htmlRoot, page, input.beforePublish);
    return { ok: true };
  } catch (error) {
    if (error instanceof SessionLockError) throw error;
    return { ok: false, reason: reason(error) };
  }
};
