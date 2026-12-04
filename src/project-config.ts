import { resolve } from "node:path";
import { decodeText, readBytes } from "./store-files.js";

export const defaultDocumentsPath = "notes/Documents/";

/** CLI と MCP の起動時の cwd 直下だけを調べる。設定がなければ null を返す。 */
export async function readProjectConfig(projectRoot: string): Promise<{ documentsRoot: string } | null> {
  const path = resolve(projectRoot, "docfolio.json");
  const bytes = await readBytes(path);
  if (bytes === null) return null;
  try {
    const config: unknown = JSON.parse(decodeText(bytes));
    if (typeof config !== "object" || config === null || !("documentsPath" in config) ||
        typeof config.documentsPath !== "string" || !config.documentsPath.trim() || config.documentsPath.includes("\0")) {
      throw new Error("documentsPath に空でないパスを指定してください。");
    }
    return { documentsRoot: resolve(projectRoot, config.documentsPath) };
  } catch (error) {
    throw new Error(`設定が不正です: ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** init 以外の操作では、設定が存在しない場合だけ既定の Documents を使う。 */
export async function resolveProjectDocuments(projectRoot: string): Promise<string> {
  return (await readProjectConfig(projectRoot))?.documentsRoot ?? resolve(projectRoot, defaultDocumentsPath);
}
