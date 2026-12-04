import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cli, cliEntry, cliJson, scratch, sharedCommands, snapshot } from "./fixtures/entrypoints.ts";

test("init: 設定なし・未初期化の境界と、設定の照合を副作用なしで扱う", async (t) => {
  const root = await scratch(t);
  const before = await snapshot(root);
  assert.match(cli(root, ["init"], 1).stderr, /対話.*init/i);
  assert.match(cliJson(root, ["init"], 1).reason, /対話.*init/i);
  assert.match(cliJson(root, ["status"], 1).reason, /init/);
  assert.deepEqual(await snapshot(root), before);

  for (const [path, file] of [["Docs/legacy.md", true], ["Docs/unknown", false], ["Docs/Edit/legacy.md", true]] as const) {
    if (file) {
      await mkdir(join(root, "Docs", path.includes("/Edit/") ? "Edit" : ""), { recursive: true });
      await writeFile(join(root, path), "既存文書");
    } else await mkdir(join(root, path), { recursive: true });
    const existing = await snapshot(root);
    cliJson(root, ["init", "--documents-path", "Docs"], 1);
    assert.deepEqual(await snapshot(root), existing, path);
    await rm(join(root, "Docs"), { recursive: true });
  }
  const config = join(root, "docfolio.json");
  for (const content of ["{", "{}"]) {
    await writeFile(config, content);
    const existing = await snapshot(root);
    assert.match(cliJson(root, ["init", "--documents-path", "Docs"], 1).reason, /docfolio\.json/);
    assert.match(cliJson(root, ["status"], 1).reason, /docfolio\.json/);
    assert.deepEqual(await snapshot(root), existing);
  }
  await rm(config);

  await mkdir(join(root, "Docs/Edit"), { recursive: true });
  const initialized = cliJson(root, ["init", "--documents-path", "Docs"]);
  assert.equal(initialized.documentsRoot, join(root, "Docs"));
  assert.ok(initialized.projectId);
  assert.deepEqual((await readdir(join(root, "Docs"))).sort(), ["Draft", "Edit", "History", "Html"]);
  assert.match(await readFile(join(root, "Docs/Draft/revision.md"), "utf8"), /# 変更概要[\s\S]+# 備考\s+（任意）/);
  const status = cliJson(root, ["status"]);
  assert.equal(status.latestRevision, null);
  assert.equal(status.projectId, initialized.projectId);
  const ready = await snapshot(root);
  for (const args of [[], ["--documents-path", "./Docs/"], ["--documents-path", join(root, "Docs")]]) {
    const retry = cliJson(root, ["init", ...args]);
    assert.equal(retry.projectId, initialized.projectId);
    assert.deepEqual(retry.created, []);
    assert.ok(retry.unchanged.includes(config));
  }
  cliJson(root, ["init", "--documents-path", "Elsewhere"], 1);
  assert.deepEqual(await snapshot(root), ready);
});

test("init: 設定ファイル自身とその配下への衝突は作成前に拒否し、正しいパスで再試行できる", async (t) => {
  const root = await scratch(t);
  const before = await snapshot(root);
  for (const path of ["./docfolio.json", "docfolio.json/Docs"]) {
    for (const requested of [path, join(root, path)]) {
      const { reason } = cliJson(root, ["init", "--documents-path", requested], 1);
      assert.ok(reason.includes(join(root, path)), requested);
      assert.deepEqual(await snapshot(root), before, requested);
    }
  }
  const result = cliJson(root, ["init", "--documents-path", "Docs"]);
  assert.equal(result.documentsRoot, join(root, "Docs"));
  assert.equal(cliJson(root, ["status"]).projectId, result.projectId);
});

test("init: 別プロジェクトに別の識別子を発行し、再実行は保存版・編集中の文書・Draft・HTMLを保持する", async (t) => {
  const root = await scratch(t);
  const docs = join(root, "notes/Documents");
  const first = cliJson(root, ["init", "--documents-path", "notes/Documents"]);
  const another = await scratch(t);
  assert.notEqual(cliJson(another, ["init", "--documents-path", "Docs"]).projectId, first.projectId);
  cliJson(root, ["start"]);
  const guide = join(docs, "Edit/guide.md");
  const original = "---\nid: guide\nkind: feature\n---\n# 元の手引き\n";
  await writeFile(guide, original);
  cliJson(root, ["commit", "--summary", "保存版"]);
  cliJson(root, ["start"]);
  await writeFile(guide, original.replace("元の", "編集中の"));
  await writeFile(join(docs, "Draft/revision.md"), "# 変更概要\n\n編集中の概要\n\n# 備考\n\n任意\n");
  const prefix = await snapshot(root);
  const currentStatus = cliJson(root, ["status"]);
  assert.equal(cliJson(root, ["init"]).projectId, first.projectId);
  assert.deepEqual(cliJson(root, ["status"]), currentStatus);
  assert.deepEqual(await snapshot(root), prefix);

  // 設定がなくても既定パスを参照する。上位の設定を探索しない。
  await rm(join(root, "docfolio.json"));
  const beforeDefault = await snapshot(root);
  assert.equal(cliJson(root, ["status"]).projectId, first.projectId);
  assert.deepEqual(await snapshot(root), beforeDefault);
  const nested = join(root, "nested");
  await mkdir(nested);
  cliJson(root, ["init", "--documents-path", "notes/Documents"]);
  assert.match(cliJson(nested, ["status"], 1).reason, /init/);
  assert.deepEqual(await readdir(nested), []);

  // 初期化済みにおける不足補完は、現存するHistoryとEditを作り直さない。
  await rm(join(docs, "Html"), { recursive: true });
  await rm(join(docs, "Draft/revision.md"));
  const history = await snapshot(join(docs, "History"));
  const edit = await snapshot(join(docs, "Edit"));
  assert.equal(cliJson(root, ["init"]).projectId, first.projectId);
  assert.deepEqual(await readdir(join(docs, "Html")), []);
  assert.match(await readFile(join(docs, "Draft/revision.md"), "utf8"), /# 変更概要[\s\S]+# 備考/);
  assert.deepEqual(await snapshot(join(docs, "History")), history);
  assert.deepEqual(await snapshot(join(docs, "Edit")), edit);
});

test("export-skill: プロジェクトに依存せず全公開コマンドを案内し、既存出力を上書きしない", async (t) => {
  const root = await scratch(t);
  const target = "nested/new/skill";
  cliJson(root, ["export-skill", "--output", target]);
  const path = join(root, target, "SKILL.md");
  const bytes = await readFile(path);
  const text = bytes.toString("utf8");
  assert.match(text, /^---\n(?=[\s\S]*?^name: \S)(?=[\s\S]*?^description: \S)[\s\S]+?^---$/m);
  const flags: Record<string, string[]> = {
    init: ["documents-path"], commit: ["summary", "next"], format: ["check"],
    "id-rename": ["from", "to"], "id-map": ["from", "to"],
    read: ["revision", "id", "short-id", "format"], questions: ["revision", "id", "short-id", "format"],
    view: ["from", "to", "id", "from-short-id", "to-short-id", "format"], "export-skill": ["output"],
  };
  for (const command of ["init", ...sharedCommands, "export-skill"]) {
    const usage = text.split("\n").find((line) => line.startsWith(`- \`${command}\``) || line.startsWith(`- \`${command} `));
    assert.ok(usage && /`[^`]+`\s+\S+/.test(usage), `${command}: 用途の記載`);
    for (const flag of flags[command] ?? []) assert.match(usage, new RegExp(`--${flag}(?![\\w-])`), `${command}: ${flag}`);
  }
  assert.match(text, /実行例[\s\S]+docfolio init[\s\S]+docfolio commit/);
  assert.match(text, /失敗時の確認[\s\S]+isError[\s\S]+html[\s\S]+export-skill/);
  const config = join(root, "docfolio.json");
  await writeFile(config, "{");
  cliJson(root, ["export-skill", "--output", "with-bad-config"]);
  assert.deepEqual(await readFile(join(root, "with-bad-config/SKILL.md")), bytes);
  cliJson(root, ["init", "--documents-path", "Docs"], 1);
  await rm(config);
  await mkdir(join(root, "Docs/Edit"), { recursive: true });
  await writeFile(join(root, "Docs/Edit/guide.md"), "fixture 固有の未取込みの本文");
  cliJson(root, ["export-skill", "--output", "with-document"]);
  assert.deepEqual(await readFile(join(root, "with-document/SKILL.md")), bytes);
  const before = await snapshot(root);
  assert.ok(cliJson(root, ["export-skill", "--output", target], 1).reason.includes(path));
  assert.deepEqual(await snapshot(root), before);
});

const scriptVersion = spawnSync("script", ["--version"], { encoding: "utf8", timeout: 1_000 });
const ptyUnavailable = scriptVersion.status !== 0 || !scriptVersion.stdout.includes("util-linux");
const documentsPrompt = /Documents[^\r\n]*\[[^\r\n]*notes\/Documents/;
const skillPrompt = /Skillを作成しますか？/;
const outputPrompt = /Skill[^\r\n]*出力先ディレクトリ:/;

async function terminalInit(cwd: string, mode: "plain" | "path" | "json", answers: [RegExp, string][], status = 0) {
  // コマンド文字列は固定し、パスは環境変数を二重引用符で渡す。
  const command = 'exec "$DOCFOLIO_TEST_NODE" "$DOCFOLIO_TEST_CLI" init' +
    { plain: "", path: " --documents-path explicit/Docs", json: " --format json" }[mode];
  const child = spawn("script", ["-qefc", command, "/dev/null"], {
    cwd, env: { ...process.env, DOCFOLIO_TEST_NODE: process.execPath, DOCFOLIO_TEST_CLI: cliEntry },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let answer = 0;
  let offset = 0;
  let output = "";
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
    const next = answers[answer];
    if (!next) return;
    const match = next[0].exec(output.slice(offset));
    if (!match) return;
    offset += match.index + match[0].length;
    answer++;
    child.stdin.write(`${next[1]}\n`);
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
  try {
    const [code, signal] = await once(child, "close");
    assert.equal(signal, null, output + stderr);
    assert.equal(code, status, output + stderr);
    assert.equal(answer, answers.length, output + stderr);
    return output.replaceAll("\r", "");
  } finally { clearTimeout(timer); }
}

test("擬似端末の init: パスの手入力・既定値・明示値・JSON非対話とSkillの yes/no", {
  skip: ptyUnavailable && "util-linux script が必要", timeout: 50_000,
}, async (t) => {
  const root = await scratch(t);
  const before = await snapshot(root);
  const machine = await terminalInit(root, "json", [], 1);
  assert.match(JSON.parse(machine.trim()).reason, /対話.*init/i);
  assert.deepEqual(await snapshot(root), before);

  await terminalInit(root, "plain", [[documentsPrompt, "custom/Docs"], [skillPrompt, "yes"], [outputPrompt, "nested/skill"]]);
  assert.equal(cliJson(root, ["status"]).latestRevision, null);
  await readFile(join(root, "custom/Docs/Draft/revision.md"));
  cliJson(root, ["export-skill", "--output", "standalone"]);
  assert.deepEqual(await readFile(join(root, "nested/skill/SKILL.md")), await readFile(join(root, "standalone/SKILL.md")));
  const ready = await snapshot(root);
  const no = await terminalInit(root, "plain", [[skillPrompt, "no"]]);
  assert.doesNotMatch(no, documentsPrompt);
  assert.doesNotMatch(no, outputPrompt);
  assert.deepEqual(await snapshot(root), ready);

  const failed = await terminalInit(root, "plain", [[skillPrompt, "yes"], [outputPrompt, "nested/skill"]], 1);
  assert.match(failed, /completed:\s*init/);
  assert.match(failed, /failed:\s*export-skill/);
  assert.match(failed, /retry:\s*export-skill/);
  assert.deepEqual(await snapshot(root), ready);
  const json = await terminalInit(root, "json", []);
  assert.deepEqual(JSON.parse(json.trim()).created, []);
  assert.deepEqual(await snapshot(root), ready);

  const defaults = await scratch(t);
  await terminalInit(defaults, "plain", [[documentsPrompt, ""], [skillPrompt, "no"]]);
  assert.deepEqual(await readdir(join(defaults, "notes/Documents/Edit")), []);
  const explicit = await scratch(t);
  const output = await terminalInit(explicit, "path", [[skillPrompt, "no"]]);
  assert.doesNotMatch(output, documentsPrompt);
  assert.deepEqual(await readdir(join(explicit, "explicit/Docs/Edit")), []);
});
