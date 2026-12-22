import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT_DIR = path.resolve(import.meta.dirname, "..", "..");
const TEST_DIST_DIR = path.join(ROOT_DIR, ".test-dist");

function findBrowserExecutable(): string {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("未在本机找到可用的 Edge 或 Chrome 浏览器可执行文件");
}

function resolveStaticFile(reqUrl: string): { filePath: string; contentType: string } | null {
  const cleanPath = reqUrl.split("?")[0] ?? "/";
  if (cleanPath === "/" || cleanPath === "/harness.html") {
    return {
      filePath: path.join(ROOT_DIR, "tests", "fixtures", "harness.html"),
      contentType: "text/html; charset=utf-8",
    };
  }

  let baseDir: string | null = null;
  let relPath = "";
  if (cleanPath.startsWith("/node_modules/")) {
    baseDir = path.join(ROOT_DIR, "node_modules");
    relPath = cleanPath.slice("/node_modules/".length);
  } else {
    baseDir = TEST_DIST_DIR;
    relPath = cleanPath.replace(/^\/+/, "");
  }

  const candidate = path.resolve(baseDir, relPath);
  if (!candidate.startsWith(baseDir)) return null;

  const tryPaths = existsSync(candidate) && !candidate.endsWith(path.sep)
    ? [candidate]
    : [`${candidate}.js`, path.join(candidate, "index.js")];

  for (const p of tryPaths) {
    if (existsSync(p)) {
      const ext = path.extname(p).toLowerCase();
      const contentType =
        ext === ".html"
          ? "text/html; charset=utf-8"
          : ext === ".js" || ext === ".mjs"
            ? "application/javascript; charset=utf-8"
            : "application/octet-stream";
      return { filePath: p, contentType };
    }
  }
  return null;
}

async function startHarnessServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (url === "/shims/react-native.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(
        'export const Platform = { OS: "web" }; export const Share = { async share() {} };',
      );
      return;
    }
    if (url === "/shims/paseo-plugin.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(
        "export function defineRpc(d) { return d; } export function defineSubscription(d) { return d; } export function defineSettings(d) { return d; }",
      );
      return;
    }

    const resolved = resolveStaticFile(url);
    if (!resolved) {
      res.writeHead(404);
      res.end("Not found: " + url);
      return;
    }

    try {
      const body = await readFile(resolved.filePath);
      res.writeHead(200, { "Content-Type": resolved.contentType });
      res.end(body);
    } catch {
      res.writeHead(500);
      res.end("Read error");
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function launchHeadlessBrowser(): Promise<{
  proc: ChildProcess;
  userDataDir: string;
  cdpPort: number;
}> {
  const exe = findBrowserExecutable();
  const userDataDir = await mkdtemp(path.join(tmpdir(), "civ-e2e-browser-"));
  const proc = spawn(
    exe,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const cdpPort = await new Promise<number>((resolve, reject) => {
    let stderrText = "";
    const timer = setTimeout(() => {
      reject(new Error(`Browser launch timed out. stderr=${stderrText}`));
    }, 10000);
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString();
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrText);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited early with code ${code}: ${stderrText}`));
    });
  });

  return { proc, userDataDir, cdpPort };
}

class CdpSession {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  static async connect(cdpPort: number): Promise<CdpSession> {
    const targetsRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!page?.webSocketDebuggerUrl) {
      throw new Error("未找到可用的 CDP Page target");
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      ws.addEventListener("open", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          reject(new Error("CDP WebSocket 连接失败"));
        }
      });
    });
    return new CdpSession(ws);
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalAsync<T = unknown>(expression: string): Promise<T> {
    const res = await this.call<{
      result?: { value?: T; description?: string; subtype?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "Browser evaluation failed",
      );
    }
    return res.result?.value as T;
  }

  close() {
    this.ws.close();
  }
}

test("web-e2e: middle user-message 3 blob images navigate left/right properly & settings hot-sync in real browser", async () => {
  const { server, baseUrl } = await startHarnessServer();
  const browser = await launchHeadlessBrowser();
  let cdp: CdpSession | null = null;

  try {
    cdp = await CdpSession.connect(browser.cdpPort);
    await cdp.call("Page.enable");
    await cdp.call("Runtime.enable");
    await cdp.call("Page.navigate", { url: `${baseUrl}/harness.html` });
    await new Promise((r) => setTimeout(r, 400));

    const browserResult = await cdp.evalAsync<{
      scenarioA1: { counter: string; leftDisabled: boolean; sideLeftVisible: boolean; afterLeft: string; afterRight: string; closed: boolean };
      scenarioA2: { counter: string; afterLeft: string };
      scenarioB: {
        hasHeaderActions: boolean;
        hasNativeBadge: boolean;
        iconOnlyCssOk: boolean;
        hiddenHeaderCssOk: boolean;
        hoverBadgeCssOk: boolean;
        pillAccentGhostCssOk: boolean;
        wrapAroundCounter: string;
        sideArrowsHidden: boolean;
        splitTriggeredOnDefaultClick: boolean;
        lightboxOpenedOnAltClick: boolean;
      };
      scenarioC: {
        pathSlotMarked: boolean;
        pathHasTitle: boolean;
        pathTruncated: boolean;
        compactAutoEnabled: boolean;
        shortCardNotCompact: boolean;
        buttonsNotClipped: boolean;
        cleanedUpHeaderAttrs: boolean;
      };
      scenarioD: {
        tasksCardHasNoBadge: boolean;
        tasksCardHasNoHost: boolean;
        tasksCardClickNotIntercepted: boolean;
        tasksCardNativeClicked: boolean;
        settingsPreviewHasNoHeaderActions: boolean;
        scrollHeaderImgHasNoBadge: boolean;
        composerImgHasNoBadge: boolean;
        inRowComposerImgHasNoBadge: boolean;
        syncOutsideClickNotIntercepted: boolean;
        syncExcludedContainerEnterNotIntercepted: boolean;
        reconcileExcludedContainerCleanedBadge: boolean;
        syncBcSpaceNotIntercepted: boolean;
        bcHeaderAttrsCleanedOnMove: boolean;
        scrollAttrRemovalCleanedHeader: boolean;
      };
    }>(`(async () => {
      const store = await import("/client/store");
      const web = await import("/client/web");
      const settingsMod = await import("/shared/settings");

      // 3 distinct tiny valid PNGs (red, green, blue) so blob content matching is unambiguous
      const PNG_B64 = {
        red: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        green: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        blue: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
        early1: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQz0AEYBxVSF8AAK74AwL4c09WAAAAAElFTkSuQmCC",
        early2: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9Qz0AEYBxVSF8AABzMAv8v65h2AAAAAElFTkSuQmCC",
        tail: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNkYPj/n4EIwDiqkL4AACsHAwB6iD2kAAAAAElFTkSuQmCC",
      };

      const b64ToBlobUrl = (b64) => {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        return URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      };

      const PATH_MAP = new Map([
        ["/tmp/early1.png", PNG_B64.early1],
        ["/tmp/early2.png", PNG_B64.early2],
        ["C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u1\\\\image.png", PNG_B64.red],
        ["C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u2\\\\image.png", PNG_B64.green],
        ["C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u3\\\\image.png", PNG_B64.blue],
        ["/tmp/tail.png", PNG_B64.tail],
      ]);

      const TIMELINE_ITEMS = [
        { id: "1", agentId: "ag-1", agentTitle: "Chat", cwd: "/tmp", kind: "file", src: "/tmp/early1.png", filePath: "/tmp/early1.png", label: "early1.png", source: "assistant", timestamp: "2026-12-06T10:00:00Z", messageId: "msg-early-1", messageImageIndex: 0 },
        { id: "2", agentId: "ag-1", agentTitle: "Chat", cwd: "/tmp", kind: "file", src: "/tmp/early2.png", filePath: "/tmp/early2.png", label: "early2.png", source: "assistant", timestamp: "2026-12-06T10:01:00Z", messageId: "msg-early-2", messageImageIndex: 0 },
        { id: "3", agentId: "ag-1", agentTitle: "Chat", cwd: "/tmp", kind: "file", src: "C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u1\\\\image.png", filePath: "C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u1\\\\image.png", label: "image.png", source: "user", timestamp: "2026-12-06T10:02:00Z", messageId: "msg-user-3pics", messageImageIndex: 0 },
        { id: "4", agentId: "ag-1", agentTitle: "Chat", cwd: "/tmp", kind: "file", src: "C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u2\\\\image.png", filePath: "C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u2\\\\image.png", label: "image.png", source: "user", timestamp: "2026-12-06T10:02:00Z", messageId: "msg-user-3pics", messageImageIndex: 1 },
        { id: "5", agentId: "ag-1", agentTitle: "Chat", cwd: "/tmp", kind: "file", src: "C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u3\\\\image.png", filePath: "C:\\\\Users\\\\example\\\\.paseo\\\\uploads\\\\u3\\\\image.png", label: "image.png", source: "user", timestamp: "2026-12-06T10:02:00Z", messageId: "msg-user-3pics", messageImageIndex: 2 },
        { id: "6", agentId: "ag-1", agentTitle: "Chat", cwd: "/tmp", kind: "file", src: "/tmp/tail.png", filePath: "/tmp/tail.png", label: "tail.png", source: "assistant", timestamp: "2026-12-06T10:03:00Z", messageId: "msg-tail", messageImageIndex: 0 },
      ];

      store.bindPluginClient({
        async rpc(contract, input) {
          if (contract.name === "images.scan-workspace") {
            return { images: TIMELINE_ITEMS };
          }
          if (contract.name === "images.read-file") {
            const b64 = PATH_MAP.get(input.path);
            if (!b64) throw new Error("Not found: " + input.path);
            return { dataUri: "data:image/png;base64," + b64, mime: "image/png", width: 1, height: 1, bytes: 70 };
          }
          throw new Error("Unexpected RPC: " + contract.name);
        },
      });

      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitUntil = async (fn, label, timeoutMs = 3000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const val = fn();
          if (val) return val;
          await sleep(25);
        }
        const lb = document.querySelector("[data-civ-lightbox='1']");
        throw new Error("waitUntil timeout (" + label + "): lb=" + (lb ? lb.textContent : "none") + ", cacheLen=" + store.getWorkspaceImagesCache("wks-1").length);
      };

      const splitCalls = [];
      const stopBridge = web.installWebImageBridge({
        getActiveContext: () => ({ workspaceId: "wks-1", agentId: "ag-1" }),
        onOpenSplit: (payload) => splitCalls.push(payload),
      });

      const chatRoot = document.getElementById("chat-root");
      const blobUrls = [b64ToBlobUrl(PNG_B64.red), b64ToBlobUrl(PNG_B64.green), b64ToBlobUrl(PNG_B64.blue)];

      // Virtualized DOM: earlier 2 images (msg-early-1, msg-early-2) are NOT mounted in DOM!
      // Only middle user reply (data-index="5") with 3 blob images + later beautiful-chat card + native AI image are mounted
      // inside Paseo's conversation container [data-testid="agent-chat-scroll"], alongside non-conversation UI outside it.
      chatRoot.innerHTML = \`
        <div id="tasks-board" style="padding:12px;">
          <div id="tasks-board-card" role="button" style="position:relative;width:260px;height:120px;">
            <div role="img" style="width:96px;height:64px;">
              <img id="tasks-board-img" src="data:image/png;base64,\${PNG_B64.early1}" alt="task-icon" style="width:96px;height:64px;" />
            </div>
            <span>运行中任务卡片</span>
          </div>
        </div>
        <div id="settings-preview-host">
          <div id="settings-bc-card">
            <div id="settings-bc-header" style="display:flex;align-items:center;width:480px;">
              <span>preview.png</span>
              <span>2 × 2</span>
              <div id="settings-bc-spacer" style="flex:1;"></div>
              <span>200 B</span>
            </div>
            <div id="settings-bc-body">
              <img id="settings-bc-img" src="data:image/png;base64,\${PNG_B64.tail}" alt="preview.png" style="width:120px;height:120px;" />
            </div>
          </div>
        </div>
        <div id="chat-scroll" data-testid="agent-chat-scroll">
          <div id="scroll-non-row-header">
            <img id="scroll-header-img" src="data:image/png;base64,\${PNG_B64.early2}" alt="header-banner" style="width:120px;height:80px;" />
          </div>
          <div data-index="5" data-history-row-id="row-5" data-message-id="msg-user-3pics">
            <div data-umd-images="1" data-umd-img-count="3">
              <button type="button" class="umd-ext-img-btn" data-umd-ext-img-idx="0">
                <img id="mid-left" class="umd-ext-img" src="\${blobUrls[0]}" alt="Attached image" style="width:96px;height:96px;" />
              </button>
              <button type="button" class="umd-ext-img-btn" data-umd-ext-img-idx="1">
                <img id="mid-center" class="umd-ext-img" src="\${blobUrls[1]}" alt="Attached image" style="width:96px;height:96px;" />
              </button>
              <button type="button" class="umd-ext-img-btn" data-umd-ext-img-idx="2">
                <img id="mid-right" class="umd-ext-img" src="\${blobUrls[2]}" alt="Attached image" style="width:96px;height:96px;" />
              </button>
            </div>
            <div data-testid="user-message">中间回复三张图</div>
          </div>
          <div data-index="6" data-history-row-id="row-6" data-message-id="msg-tail" id="bc-card">
            <div id="bc-header" style="display:flex;align-items:center;width:480px;">
              <span>tail.png</span>
              <span>2 × 2</span>
              <div id="bc-spacer" style="flex:1;"></div>
              <span>200 B</span>
            </div>
            <div id="bc-body">
              <img id="bc-img" src="data:image/png;base64,\${PNG_B64.tail}" alt="tail.png" style="width:120px;height:120px;" />
            </div>
          </div>
          <div data-index="7" data-history-row-id="row-7" data-message-id="msg-long">
            <div id="bc-long-card" style="width:480px;border:1px solid #ccc;overflow:hidden;">
              <div id="bc-long-header" style="display:flex;align-items:center;gap:8px;padding:7px 10px;">
                <span style="flex-shrink:0;">IMG</span>
                <div id="bc-long-pressable" role="link" style="display:flex;flex-direction:column;flex-shrink:0;">
                  <div id="bc-long-text" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;">e0e5dbb2cb6979c5faee6b654afd9380b5ac94dc5dd1c94ec5f45c8020959bfc.png</div>
                </div>
                <div id="bc-long-spacer" style="flex:1;min-width:8px;"></div>
                <div id="bc-long-chips" style="display:flex;gap:6px;flex-shrink:0;white-space:nowrap;">
                  <span>287 × 231</span>
                  <span>9 KB</span>
                </div>
                <span id="bc-long-eye" style="flex-shrink:0;white-space:nowrap;">Hide</span>
              </div>
              <div id="bc-long-body">
                <img id="bc-long-img" src="data:image/png;base64,\${PNG_B64.tail}" alt="long.png" style="width:120px;height:120px;" />
              </div>
            </div>
          </div>
          <div data-index="8" data-history-row-id="row-8" data-message-id="msg-native-ai" id="native-ai-row">
            <div id="native-ai-wrap" style="position:relative;width:160px;height:120px;">
              <img id="native-ai-img" src="data:image/png;base64,\${PNG_B64.early1}" alt="native" style="width:140px;height:100px;" />
            </div>
            <div id="native-ai-wrap-2" style="position:relative;width:160px;height:120px;">
              <img id="native-ai-img-2" src="data:image/png;base64,\${PNG_B64.early1}" alt="native-2" style="width:140px;height:100px;" />
            </div>
            <div id="native-ai-wrap-3" style="position:relative;width:160px;height:120px;">
              <img id="native-ai-img-3" src="data:image/png;base64,\${PNG_B64.early1}" alt="native-3" style="width:140px;height:100px;" />
            </div>
            <div data-testid="message-input-root" id="in-row-composer">
              <img id="in-row-composer-img" src="data:image/png;base64,\${PNG_B64.early1}" alt="in-row-draft" style="width:96px;height:96px;" />
            </div>
          </div>
        </div>
        <div data-testid="message-input-root" id="composer-root">
          <img id="composer-img" src="data:image/png;base64,\${PNG_B64.early1}" alt="draft" style="width:96px;height:96px;" />
        </div>
        <div id="outside-drop-zone"></div>
      \`;

      await sleep(160);

      // Scenario A1: with data-message-id, clicking leftmost image in middle 3-image user reply
      document.getElementById("mid-left").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      await waitUntil(() => {
        const lb = document.querySelector("[data-civ-lightbox='1']");
        return lb && lb.textContent.includes("3 / 6");
      }, "A1");

      const lb1 = document.querySelector("[data-civ-lightbox='1']");
      const prevBtn1 = lb1.querySelector("button[title='上一张 (←)']");
      const sidePrev1 = Array.from(lb1.querySelectorAll("button")).find((b) => b.title === "上一张 (←)" && b.style.position === "absolute");
      const counter1 = Array.from(lb1.querySelectorAll("span")).find((s) => /\\d+\\s*\\/\\s*\\d+/.test(s.textContent || ""))?.textContent || "";

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      await sleep(30);
      const afterLeft1 = Array.from(lb1.querySelectorAll("span")).find((s) => /\\d+\\s*\\/\\s*\\d+/.test(s.textContent || ""))?.textContent || "";

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      await sleep(30);
      const afterRight1 = Array.from(lb1.querySelectorAll("span")).find((s) => /\\d+\\s*\\/\\s*\\d+/.test(s.textContent || ""))?.textContent || "";

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await sleep(20);
      const closed1 = !document.querySelector("[data-civ-lightbox='1']");

      const scenarioA1 = {
        counter: counter1,
        leftDisabled: Boolean(prevBtn1?.disabled),
        sideLeftVisible: sidePrev1?.style.display === "flex",
        afterLeft: afterLeft1,
        afterRight: afterRight1,
        closed: closed1,
      };

      // Scenario A2: NO data-message-id AND NO workspace cache (pure blob byte-probe fallback)
      store.setWorkspaceImagesCache("wks-1", []);
      const row5 = document.querySelector("[data-history-row-id='row-5']");
      row5.removeAttribute("data-message-id");
      document.getElementById("mid-left").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      await waitUntil(() => {
        const lb = document.querySelector("[data-civ-lightbox='1']");
        return lb && lb.textContent.includes("3 / 6");
      }, "A2");
      const lb2 = document.querySelector("[data-civ-lightbox='1']");
      const counter2 = Array.from(lb2.querySelectorAll("span")).find((s) => /\\d+\\s*\\/\\s*\\d+/.test(s.textContent || ""))?.textContent || "";
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      await sleep(30);
      const afterLeft2 = Array.from(lb2.querySelectorAll("span")).find((s) => /\\d+\\s*\\/\\s*\\d+/.test(s.textContent || ""))?.textContent || "";
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const scenarioA2 = { counter: counter2, afterLeft: afterLeft2 };

      // Scenario B: Settings hot-sync & interaction preferences
      const hasHeaderActions = Boolean(document.querySelector("#bc-spacer [data-civ-header-actions='1']"));
      const hasNativeBadge = Boolean(document.querySelector("#native-ai-wrap [data-civ-badge='1']"));

      store.setCurrentPreferences({ ...settingsMod.CHAT_IMAGE_VIEWER_DEFAULTS, headerButtonMode: "icon-only" });
      await sleep(20);
      const styleIconOnly = document.getElementById("paseo-chat-image-viewer-style")?.textContent || "";
      const iconOnlyCssOk = styleIconOnly.includes("padding: 0 5px") && /\\.civ-hdr-label\\s*\\{\\s*display:\\s*none/.test(styleIconOnly);

      store.setCurrentPreferences({ ...settingsMod.CHAT_IMAGE_VIEWER_DEFAULTS, headerButtonMode: "hidden" });
      await sleep(20);
      const styleHiddenHdr = document.getElementById("paseo-chat-image-viewer-style")?.textContent || "";
      const hiddenHeaderCssOk = /\\[data-civ-header-actions="1"\\]\\s*\\{\\s*display:\\s*none/.test(styleHiddenHdr);

      store.setCurrentPreferences({ ...settingsMod.CHAT_IMAGE_VIEWER_DEFAULTS, nativeBadgeMode: "hover" });
      await sleep(20);
      const styleHoverBadge = document.getElementById("paseo-chat-image-viewer-style")?.textContent || "";
      const hoverBadgeCssOk = styleHoverBadge.includes("opacity: 0;") && styleHoverBadge.includes("pointer-events: none;");

      store.setCurrentPreferences({
        ...settingsMod.CHAT_IMAGE_VIEWER_DEFAULTS,
        uiStyle: "pill",
        customAccentHex: "#ff5500",
        buttonTone: "ghost",
      });
      await sleep(20);
      const stylePill = document.getElementById("paseo-chat-image-viewer-style")?.textContent || "";
      const pillAccentGhostCssOk =
        stylePill.includes("border-radius: 999px") &&
        stylePill.includes("#ff5500") &&
        stylePill.includes("background: transparent") &&
        stylePill.includes("rgba(128, 136, 156, 0.16)");

      // Test lightboxBackdrop, lightboxShowSideArrows, lightboxWrapAround
      store.setCurrentPreferences({
        ...settingsMod.CHAT_IMAGE_VIEWER_DEFAULTS,
        lightboxBackdrop: "black",
        lightboxShowSideArrows: false,
        lightboxWrapAround: true,
      });
      await sleep(20);
      // Open via galleryItems at index 0 directly to test wrap-around and hidden side arrows
      web.openWebLightbox({
        uri: "data:image/png;base64," + PNG_B64.early1,
        label: "early1.png",
        galleryItems: TIMELINE_ITEMS,
        initialIndex: 0,
      });
      await sleep(20);
      const lb3 = document.querySelector("[data-civ-lightbox='1']");
      const sideArrows = Array.from(lb3.querySelectorAll("button")).filter((b) => b.style.position === "absolute");
      const sideArrowsHidden = sideArrows.length === 2 && sideArrows.every((b) => b.style.display === "none");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      await sleep(20);
      const wrapAroundCounter = Array.from(lb3.querySelectorAll("span")).find((s) => /\\d+\\s*\\/\\s*\\d+/.test(s.textContent || ""))?.textContent || "";
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

      // Test defaultClickAction: "split" + Alt inverse
      store.setCurrentPreferences({
        ...settingsMod.CHAT_IMAGE_VIEWER_DEFAULTS,
        defaultClickAction: "split",
      });
      await sleep(20);
      document.getElementById("mid-left").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      await sleep(20);
      const splitTriggeredOnDefaultClick = splitCalls.length === 1 && !document.querySelector("[data-civ-lightbox='1']");

      document.getElementById("mid-left").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, altKey: true }));
      await sleep(20);
      const lightboxOpenedOnAltClick = Boolean(document.querySelector("[data-civ-lightbox='1']"));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

      // Scenario C: Long filename in beautiful-chat header should truncate without clipping/overlapping buttons
      store.setCurrentPreferences({ ...settingsMod.CHAT_IMAGE_VIEWER_DEFAULTS });
      await sleep(140);
      const longPressable = document.getElementById("bc-long-pressable");
      const longText = document.getElementById("bc-long-text");
      const longActions = document.querySelector("#bc-long-spacer [data-civ-header-actions='1']");
      const longZoom = longActions?.querySelector("[data-civ-action='zoom']");
      const longSplit = longActions?.querySelector("[data-civ-action='split']");
      const longChips = document.getElementById("bc-long-chips");
      const shortActions = document.querySelector("#bc-spacer [data-civ-header-actions='1']");

      const pathRect = longPressable.getBoundingClientRect();
      const zoomRect = longZoom.getBoundingClientRect();
      const splitRect = longSplit.getBoundingClientRect();
      const chipsRect = longChips.getBoundingClientRect();

      const scenarioC = {
        pathSlotMarked: longPressable.getAttribute("data-civ-path-slot") === "1",
        pathHasTitle: longPressable.getAttribute("title") === "e0e5dbb2cb6979c5faee6b654afd9380b5ac94dc5dd1c94ec5f45c8020959bfc.png",
        pathTruncated: pathRect.width > 40 && pathRect.width < longText.scrollWidth,
        compactAutoEnabled: longActions?.getAttribute("data-civ-compact") === "1",
        shortCardNotCompact: Boolean(shortActions && !shortActions.hasAttribute("data-civ-compact")),
        buttonsNotClipped:
          zoomRect.width >= 20 &&
          splitRect.width >= 20 &&
          zoomRect.left >= pathRect.right - 1 &&
          zoomRect.right <= splitRect.left + 1 &&
          splitRect.right <= chipsRect.left + 1,
      };

      // Scenario D: Non-conversation images (Tasks board, settings preview, scroll header outside rows, composer) must stay untouched
      const tasksCard = document.getElementById("tasks-board-card");
      const tasksImg = document.getElementById("tasks-board-img");
      let tasksNativeClicked = false;
      tasksCard.addEventListener("click", () => {
        tasksNativeClicked = true;
      });
      const splitBeforeD = splitCalls.length;
      const taskClickEvt = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      const tasksNotDefaultPrevented = tasksImg.dispatchEvent(taskClickEvt);
      await sleep(30);
      const tasksCardClickNotIntercepted =
        tasksNotDefaultPrevented &&
        !taskClickEvt.defaultPrevented &&
        !document.querySelector("[data-civ-lightbox='1']") &&
        splitCalls.length === splitBeforeD;

      const tasksCardHasNoBadge = !document.querySelector("#tasks-board [data-civ-badge='1']");
      const tasksCardHasNoHost = !document.querySelector("#tasks-board [data-civ-host='1']");
      const settingsPreviewHasNoHeaderActions = !document.querySelector("#settings-preview-host [data-civ-header-actions='1']");
      const scrollHeaderImgHasNoBadge = !document.querySelector("#scroll-non-row-header [data-civ-badge='1']");
      const composerImgHasNoBadge = !document.querySelector("#composer-root [data-civ-badge='1']");
      const inRowComposerImgHasNoBadge = !document.querySelector("#in-row-composer [data-civ-badge='1']");

      // 1) Move native-ai-wrap outside conversation context & click split synchronously before 80ms reconcile
      const nativeAiWrap = document.getElementById("native-ai-wrap");
      const staleSplitBtn = nativeAiWrap.querySelector("[data-civ-action='split']");
      const outsideDropZone = document.getElementById("outside-drop-zone");
      outsideDropZone.appendChild(nativeAiWrap);
      const splitBeforeSync = splitCalls.length;
      const syncOutEvt = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      const syncOutAllowed = staleSplitBtn.dispatchEvent(syncOutEvt);
      const syncOutsideClickNotIntercepted =
        syncOutAllowed &&
        !syncOutEvt.defaultPrevented &&
        splitCalls.length === splitBeforeSync &&
        !document.querySelector("[data-civ-lightbox='1']") &&
        !nativeAiWrap.querySelector("[data-civ-badge='1']");

      // 2) Move native-ai-wrap-2 into excluded container INSIDE row-8 & press Enter synchronously
      const nativeAiWrap2 = document.getElementById("native-ai-wrap-2");
      const staleZoomBtn2 = nativeAiWrap2.querySelector("[data-civ-action='zoom']");
      const inRowComposer = document.getElementById("in-row-composer");
      inRowComposer.appendChild(nativeAiWrap2);
      const syncEnterEvt = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      const syncEnterAllowed = staleZoomBtn2.dispatchEvent(syncEnterEvt);
      const syncExcludedContainerEnterNotIntercepted =
        syncEnterAllowed &&
        !syncEnterEvt.defaultPrevented &&
        !document.querySelector("[data-civ-lightbox='1']") &&
        !nativeAiWrap2.querySelector("[data-civ-badge='1']");

      // 3) Move native-ai-wrap-3 into excluded container INSIDE row-8 without clicking; reconcile must clean it
      const nativeAiWrap3 = document.getElementById("native-ai-wrap-3");
      inRowComposer.appendChild(nativeAiWrap3);

      // 4) Move beautiful-chat card outside conversation context & press Space synchronously on split button
      const bcCard = document.getElementById("bc-card");
      const bcHeader = document.getElementById("bc-header");
      const bcSpacer = document.getElementById("bc-spacer");
      const bcSplitBtn = bcCard.querySelector("[data-civ-action='split']");
      outsideDropZone.appendChild(bcCard);
      const splitBeforeBc = splitCalls.length;
      const syncSpaceEvt = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
      const syncSpaceAllowed = bcSplitBtn.dispatchEvent(syncSpaceEvt);
      const syncBcSpaceNotIntercepted =
        syncSpaceAllowed &&
        !syncSpaceEvt.defaultPrevented &&
        splitCalls.length === splitBeforeBc &&
        !document.querySelector("[data-civ-lightbox='1']");

      await sleep(160);
      const reconcileExcludedContainerCleanedBadge =
        !nativeAiWrap3.querySelector("[data-civ-badge='1']") &&
        !nativeAiWrap3.hasAttribute("data-civ-host");
      const bcHeaderAttrsCleanedOnMove =
        !bcCard.querySelector("[data-civ-header-actions='1']") &&
        !bcHeader.hasAttribute("data-civ-header") &&
        !bcSpacer.hasAttribute("data-civ-spacer");

      // 5) Remove data-testid="agent-chat-scroll" dynamically & confirm MutationObserver triggers header cleanup
      const chatScroll = document.getElementById("chat-scroll");
      chatScroll.removeAttribute("data-testid");
      await sleep(160);
      const scrollAttrRemovalCleanedHeader =
        !document.querySelector("#bc-long-card [data-civ-header-actions='1']") &&
        !document.getElementById("bc-long-header").hasAttribute("data-civ-header") &&
        !document.getElementById("bc-long-spacer").hasAttribute("data-civ-spacer") &&
        !longPressable.hasAttribute("data-civ-path-slot") &&
        !longPressable.hasAttribute("title");

      const scenarioD = {
        tasksCardHasNoBadge,
        tasksCardHasNoHost,
        tasksCardClickNotIntercepted,
        tasksCardNativeClicked: tasksNativeClicked,
        settingsPreviewHasNoHeaderActions,
        scrollHeaderImgHasNoBadge,
        composerImgHasNoBadge,
        inRowComposerImgHasNoBadge,
        syncOutsideClickNotIntercepted,
        syncExcludedContainerEnterNotIntercepted,
        reconcileExcludedContainerCleanedBadge,
        syncBcSpaceNotIntercepted,
        bcHeaderAttrsCleanedOnMove,
        scrollAttrRemovalCleanedHeader,
      };

      stopBridge();
      const cleanedUpHeaderAttrs =
        !document.querySelector("[data-civ-header]") &&
        !document.querySelector("[data-civ-path-slot]") &&
        !longPressable.hasAttribute("title");
      for (const u of blobUrls) URL.revokeObjectURL(u);

      return {
        scenarioA1,
        scenarioA2,
        scenarioB: {
          hasHeaderActions,
          hasNativeBadge,
          iconOnlyCssOk,
          hiddenHeaderCssOk,
          hoverBadgeCssOk,
          pillAccentGhostCssOk,
          wrapAroundCounter,
          sideArrowsHidden,
          splitTriggeredOnDefaultClick,
          lightboxOpenedOnAltClick,
        },
        scenarioC: {
          ...scenarioC,
          cleanedUpHeaderAttrs,
        },
        scenarioD,
      };
    })()`);

    assert.deepEqual(browserResult.scenarioA1, {
      counter: "3 / 6",
      leftDisabled: false,
      sideLeftVisible: true,
      afterLeft: "2 / 6",
      afterRight: "3 / 6",
      closed: true,
    });
    assert.deepEqual(browserResult.scenarioA2, {
      counter: "3 / 6",
      afterLeft: "2 / 6",
    });
    assert.deepEqual(browserResult.scenarioB, {
      hasHeaderActions: true,
      hasNativeBadge: true,
      iconOnlyCssOk: true,
      hiddenHeaderCssOk: true,
      hoverBadgeCssOk: true,
      pillAccentGhostCssOk: true,
      wrapAroundCounter: "6 / 6",
      sideArrowsHidden: true,
      splitTriggeredOnDefaultClick: true,
      lightboxOpenedOnAltClick: true,
    });
    assert.deepEqual(browserResult.scenarioC, {
      pathSlotMarked: true,
      pathHasTitle: true,
      pathTruncated: true,
      compactAutoEnabled: true,
      shortCardNotCompact: true,
      buttonsNotClipped: true,
      cleanedUpHeaderAttrs: true,
    });
    assert.deepEqual(browserResult.scenarioD, {
      tasksCardHasNoBadge: true,
      tasksCardHasNoHost: true,
      tasksCardClickNotIntercepted: true,
      tasksCardNativeClicked: true,
      settingsPreviewHasNoHeaderActions: true,
      scrollHeaderImgHasNoBadge: true,
      composerImgHasNoBadge: true,
      inRowComposerImgHasNoBadge: true,
      syncOutsideClickNotIntercepted: true,
      syncExcludedContainerEnterNotIntercepted: true,
      reconcileExcludedContainerCleanedBadge: true,
      syncBcSpaceNotIntercepted: true,
      bcHeaderAttrsCleanedOnMove: true,
      scrollAttrRemovalCleanedHeader: true,
    });
  } finally {
    cdp?.close();
    browser.proc.kill();
    await rm(browser.userDataDir, { recursive: true, force: true }).catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
