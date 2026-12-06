import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

/** 外部依存なし。明示的に指定されたローカル Chromium とだけパイプで通信する。 */
export async function chromium(t: TestContext, executable: string) {
  const profile = await mkdtemp(join(tmpdir(), "docfolio-browser-"));
  const process = spawn(executable, ["--headless", "--no-sandbox", "--disable-background-networking",
    "--remote-debugging-pipe", `--user-data-dir=${profile}`, "about:blank"],
  { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let diagnostics = "";
  process.stderr?.setEncoding("utf8").on("data", (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-2000); });
  const done = once(process, "close");
  // exec が失敗した場合も後処理で結果を受け取る。
  void done.catch(() => {});
  t.after(async () => {
    if (process.exitCode === null && process.signalCode === null) process.kill();
    await done.catch(() => {});
    await rm(profile, { recursive: true, force: true });
  });
  const input = process.stdio[3] as Writable;
  const output = process.stdio[4] as Readable;
  const pending = new Map<number, (message: { result: unknown; error?: { message: string } }) => void>();
  const httpRequests: string[] = [];
  let id = 0;
  let buffer = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message);
      if (message.method === "Network.requestWillBeSent" && /^https?:\/\//i.test(message.params.request.url)) {
        httpRequests.push(message.params.request.url);
      }
    }
  });
  async function send<T>(method: string, params = {}, sessionId?: string): Promise<T> {
    const request = ++id;
    const response = new Promise<T>((resolve, reject) => {
      pending.set(request, ({ error, result }) => error ? reject(new Error(`${method}: ${error.message}`)) : resolve(result as T));
      input.write(`${JSON.stringify({ id: request, method, params, sessionId })}\0`, (error) => {
        if (error) reject(error);
      });
    });
    const timer = new AbortController();
    try {
      return await Promise.race([
        response,
        delay(6000, undefined, { signal: timer.signal }).then(() => { throw new Error(`${method}: 応答なし ${diagnostics}`); }),
        done.then(() => { throw new Error(`${method}: Chromium が終了 ${diagnostics}`); }),
      ]);
    } finally {
      timer.abort();
      pending.delete(request);
    }
  }
  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });

  async function evaluate<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await send<{ result: { value: T }; exceptionDetails?: unknown }>(
      "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));
    return result.value;
  }

  let load = 0;
  return {
    evaluate,
    httpRequests,
    async setViewport(width: number, height: number) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
    },
    async hover(selector: string) {
      const { x, y } = await evaluate<{ x: number; y: number }>(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        element.scrollIntoView({ block: "nearest", inline: "nearest" });
        const rect = element.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
    },
    async goOffline() {
      await send("Network.enable", {}, sessionId);
      await send("Network.emulateNetworkConditions", {
        offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
      }, sessionId);
    },
    async platformFonts(selector: string) {
      await send("DOM.enable", {}, sessionId);
      await send("CSS.enable", {}, sessionId);
      const { root } = await send<{ root: { nodeId: number } }>("DOM.getDocument", {}, sessionId);
      const { nodeId } = await send<{ nodeId: number }>("DOM.querySelector", { nodeId: root.nodeId, selector }, sessionId);
      assert.ok(nodeId, `フォント検査対象がない: ${selector}`);
      const { fonts } = await send<{ fonts: { familyName: string; isCustomFont: boolean; glyphCount: number }[] }>(
        "CSS.getPlatformFontsForNode", { nodeId }, sessionId);
      return fonts;
    },
    async open(origin: string, path: string, hash = "") {
      const url = `${origin}${path}?load=${++load}${hash}`;
      const { errorText } = await send<{ errorText?: string }>("Page.navigate", { url }, sessionId);
      assert.equal(errorText, undefined, errorText);
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await evaluate<boolean>(`location.href === ${JSON.stringify(url)} &&
          document.readyState === "complete" && Boolean(document.querySelector("#viewer-to option"))`)) return;
        await delay(25);
      }
      assert.fail(`閲覧画面を読み込めない: ${url}`);
    },
  };
}

export async function serve(t: TestContext, pages: Map<string, string>) {
  const server = createServer(async (req, res) => {
    const path = pages.get(new URL(req.url!, "http://127.0.0.1").pathname);
    if (!path) { res.writeHead(404).end(); return; }
    try {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(await readFile(path));
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
