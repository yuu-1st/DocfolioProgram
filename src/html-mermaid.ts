/** サンドボックス内で、隔離された描画器を親画面からの要求にだけ応答させる。 */
export function mountMermaidWorker(): void {
  interface Engine {
    initialize(config: Record<string, unknown>): void;
    render(id: string, source: string, container: Element): Promise<{ svg: string }>;
    mermaidAPI: { getConfig(): { secure?: string[] } };
  }
  let engine: Engine | undefined;
  let queue = Promise.resolve();
  window.addEventListener("message", (event) => {
    if (event.source !== parent || !event.data) return;
    const request = event.data;
    if (request.type === "docfolio-mermaid-init" && typeof request.bundle === "string" && !engine) {
      try {
        const script = document.createElement("script");
        script.textContent = request.bundle;
        document.head.append(script);
        engine = (globalThis as typeof globalThis & { mermaid?: Engine }).mermaid;
        if (!engine) throw new Error("描画器を読み込めません。");
        const secure = [...(engine.mermaidAPI.getConfig().secure ?? []),
          "securityLevel", "startOnLoad", "secure", "htmlLabels", "suppressErrorRendering"];
        engine.initialize({ securityLevel: "strict", startOnLoad: false, htmlLabels: false,
          suppressErrorRendering: true, secure });
        parent.postMessage({ type: "docfolio-mermaid-ready" }, "*");
      } catch {
        engine = undefined;
        parent.postMessage({ type: "docfolio-mermaid-unavailable" }, "*");
      }
    } else if (request.type === "docfolio-mermaid-render" && engine &&
        Number.isSafeInteger(request.id) && typeof request.source === "string") {
      const { id, source } = request as { id: number; source: string };
      queue = queue.then(async () => {
        const container = document.createElement("div");
        document.body.append(container);
        try {
          // SVGだけを返す。文書由来のリンクやイベントを親画面へ結び付けない。
          const { svg } = await engine!.render(`docfolio-diagram-${id}`, source, container);
          parent.postMessage({ type: "docfolio-mermaid-result", id, svg }, "*");
        } catch {
          parent.postMessage({ type: "docfolio-mermaid-result", id }, "*");
        } finally {
          container.remove();
        }
      });
    }
  });
}

/** サンドボックスと通信し、図は実行能力のない画像としてのみ親画面に追加する。 */
export function connectMermaid(): (root: ParentNode) => void {
  const embedded = document.getElementById("docfolio-mermaid");
  if (!embedded) return () => {};
  const { bundle, worker } = JSON.parse(embedded.textContent!) as { bundle: string; worker: string };
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("aria-hidden", "true");
  iframe.tabIndex = -1;
  iframe.className = "mermaid-sandbox";
  iframe.srcdoc = worker;
  const pending = new Map<number, (svg?: string) => void>();
  const diagrams = new Map<string, Promise<string | undefined>>();
  const scheduled = new WeakSet<HTMLElement>();
  let sequence = 0;
  let finishInitialization: (ready: boolean) => void;
  const ready = new Promise<boolean>((resolve) => { finishInitialization = resolve; });
  const initializationTimer = window.setTimeout(() => finishInitialization(false), 15_000);
  window.addEventListener("message", (event) => {
    if (event.source !== iframe.contentWindow || event.origin !== "null" || !event.data) return;
    const { type, id, svg } = event.data;
    if (type === "docfolio-mermaid-ready" || type === "docfolio-mermaid-unavailable") {
      window.clearTimeout(initializationTimer);
      finishInitialization(type === "docfolio-mermaid-ready");
    } else if (type === "docfolio-mermaid-result" && Number.isSafeInteger(id)) {
      pending.get(id)?.(typeof svg === "string" && svg.startsWith("<svg") ? svg : undefined);
    }
  });
  iframe.addEventListener("load", () => {
    iframe.contentWindow?.postMessage({ type: "docfolio-mermaid-init", bundle }, "*");
  }, { once: true });
  document.body.append(iframe);

  /** 同じ原文は同じ描画結果を使う。エラー時は元のコードを残す。 */
  async function imageSource(source: string): Promise<string | undefined> {
    if (!(await ready)) return undefined;
    const id = ++sequence;
    const svg = await new Promise<string | undefined>((resolve) => {
      const timer = window.setTimeout(() => {
        pending.delete(id);
        resolve(undefined);
      }, 15_000);
      pending.set(id, (value) => {
        window.clearTimeout(timer);
        pending.delete(id);
        resolve(value);
      });
      iframe.contentWindow?.postMessage({ type: "docfolio-mermaid-render", id, source }, "*");
    });
    return svg && `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  return (root) => {
    for (const code of root.querySelectorAll<HTMLElement>("pre[data-mermaid]")) {
      if (scheduled.has(code)) continue;
      scheduled.add(code);
      const source = code.textContent ?? "";
      let result = diagrams.get(source);
      if (!result) {
        result = imageSource(source).catch(() => undefined);
        diagrams.set(source, result);
      }
      void result.then((src) => {
        if (src) {
          const image = document.createElement("img");
          image.className = "mermaid-diagram";
          image.alt = "Mermaid 図";
          image.src = src;
          code.replaceWith(image);
        } else {
          const notice = document.createElement("p");
          notice.className = "mermaid-error";
          notice.textContent = "Mermaid 図を描画できません。原文を表示します。";
          code.before(notice);
        }
      });
    }
  };
}
