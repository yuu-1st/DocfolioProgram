import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { EditingSession, initialDraft, initializeRevisionStore } from "../../dist/index.js";

export async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "docfolio-html-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function workspace(root: string) {
  await Promise.all(["Edit", "History", "Draft", "Html"].map((dir) => mkdir(join(root, dir), { recursive: true })));
  const { projectId } = await initializeRevisionStore(root);
  await writeFile(join(root, "Draft", "revision.md"), initialDraft);
  return { projectId, session: new EditingSession(root), edit: join(root, "Edit"), html: join(root, "Html", "index.html") };
}

export function document(id: string, title: string, body = "") {
  return `---\nid: ${id}\nkind: feature\n---\n# ${title}\n\n${body}\n`;
}

export async function publish(session: EditingSession, summary: string) {
  const result = await session.commit({ summary });
  assert.ok(result.ok && result.kind === "published", JSON.stringify(result));
  return result.revision.version;
}

export async function files(root: string, dirs: readonly string[]) {
  const paths = (await Promise.all(dirs.map(async (dir) => (await readdir(join(root, dir), {
    recursive: true, withFileTypes: true,
  })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))))).flat().sort();
  return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await readFile(path)] as const)));
}
