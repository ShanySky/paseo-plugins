# 移动端性能回归对照与跨平台单测参考

本文档为 `paseo-plugin-dev` 技能的按需参考，提供典型性能坑位对照、Node 可执行跨平台单测骨架与上游改动快速审阅清单。

## 1. 典型卡顿回归对照表

| 典型坑位 | 表现与根因 | 正确做法 |
| --- | --- | --- |
| 移动端无门控挂载 `addHeaderButton` | 启动/重连时 `workspaces.list()` 遍历全量工作区并挂载数百按钮与订阅，切换会话明显卡顿 | 仅在 `Platform.OS === "web"` 执行逐工作区按钮挂载与增量 `workspace_created` 追踪；移动端改用 `addWorkspacePanel`、`/slash`、`addCommandCenterItem` 或 `addComposerPillItem` |
| 移动端使用命令式 `addComposerPill` | 需按 `(workspaceId, agentId)` 逐个追踪与注册，重演全量轮询开销 | 改用声明式 `addComposerPillItem`（仅针对当前可见会话渲染） |
| 非 Web 端执行 Web DOM / 宿主 `<script>` 探测 | `document`/`window` 异常或无效重试，桌面端重复 `fetch` 拆包拖慢首屏 | 严格包裹 `if (Platform.OS === "web")`；桌面端多处解析宿主脚本时共享单次 Promise 缓存并在空闲/卸载时释放 |
| 高频 `addTimelineTransformer` 重注册与无界历史回读 | 切会话或流式输出期间密集重排，低端移动设备卡顿 | 移动端对重注册加尾沿节流（如 `180ms`）；历史回读设页数/条数上限，长对话回填加可取消页间让出（切会话/卸载中止） |
| 面板关闭仍后台重扫 + 缓存无上限 | 每次回合结束后台全量扫描，图片/文本缓存持续涨内存 | 面板与灯箱均关闭时暂停重扫，打开时按需刷新；缓存容器设条数与字节上限并在 `dispose()` 清空 |
| Daemon 启动立即全盘扫描或无缓存探测 | 启动与重连瞬时 I/O 尖峰，多客户端并发放大负载 | 改为启动后空闲延迟扫描或首次请求触发；首次打开秒出磁盘/内存缓存，再后台增量刷新 |

## 2. 跨平台 `contribute` 轻单测骨架（Node + esbuild）

适用场景：验证 `index.client.tsx` 在 `web`、`ios`、`android` 三个平台下的注册、门控与 `dispose()` 清理行为，不依赖真机或特定平台 Hermes 二进制，可在 Windows / macOS / Linux 稳定执行。

> 下方示例按 CommonJS / `tsx` 环境编写；若插件 `package.json` 声明了 `"type": "module"`（ESM），请用 `fileURLToPath(import.meta.url)` 计算入口路径，并用 `createRequire(import.meta.url)` 替代 `require`。

```ts
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import * as esbuild from "esbuild";

async function loadContributeForPlatform(os: "web" | "ios" | "android") {
  const entry = path.resolve(__dirname, "../index.client.tsx");
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    plugins: [
      {
        name: "mock-host-deps",
        setup(build) {
          build.onResolve({ filter: /^react-native$/ }, () => ({
            path: "react-native",
            namespace: "mock",
          }));
          build.onResolve({ filter: /^@getpaseo\/plugin\/client/ }, (args) => ({
            path: args.path,
            namespace: "mock",
          }));
          build.onLoad({ filter: /^react-native$/, namespace: "mock" }, () => ({
            contents: `const os = ${JSON.stringify(os)}; module.exports = { Platform: { OS: os, select: (m) => (os in m ? m[os] : m.default) }, View: () => null, Text: () => null, StyleSheet: { create: (s) => s } };`,
            loader: "js",
          }));
          build.onLoad({ filter: /^@getpaseo\/plugin\/client/, namespace: "mock" }, () => ({
            contents: `module.exports = new Proxy({}, { get: (t, p) => (p in t ? t[p] : p === "__esModule" ? true : () => null) });`,
            loader: "js",
          }));
        },
      },
    ],
  });

  const mod: { exports: { default?: (client: unknown) => () => void } } = { exports: {} };
  const fn = vm.runInThisContext(
    `(function(require, module, exports) {\n${result.outputFiles[0]!.text}\n})`,
  );
  fn(require, mod, mod.exports);
  return mod.exports.default!;
}

async function runForPlatform(os: "web" | "ios" | "android") {
  const contribute = await loadContributeForPlatform(os);
  let workspaceListCalls = 0;
  let subscriptionReleased = false;
  let webDomCalls = 0;
  const headerButtons: string[] = [];
  const removedHeaderButtons: string[] = [];
  const panels: string[] = [];
  const composerPills: string[] = [];

  // 若插件访问 globalThis.document，可在测前挂载计数桩并在 finally 还原
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = new Proxy(
    {},
    {
      get() {
        webDomCalls += 1;
        return () => null;
      },
    },
  );

  try {
    const dispose = contribute({
      addWorkspacePanel: (def: { id: string }) => {
        panels.push(def.id);
        return () => {};
      },
      addComposerPillItem: (def: { id: string }) => {
        composerPills.push(def.id);
        return () => {};
      },
      addHeaderButton: (def: { workspaceId: string }) => {
        headerButtons.push(def.workspaceId);
        return {
          update: () => {},
          remove: () => {
            removedHeaderButtons.push(def.workspaceId);
          },
        };
      },
      paseo: {
        workspaces: {
          list: async () => {
            workspaceListCalls += 1;
            return {
              entries: [{ id: "ws-1" }],
              subscription: {
                subscribe: () => () => {},
                release: async () => {
                  subscriptionReleased = true;
                },
              },
            };
          },
        },
      },
      // 按插件实际使用的其他注册方法补齐桩函数
    });

    await new Promise((r) => setTimeout(r, 0));
    dispose();
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  }

  return {
    workspaceListCalls,
    subscriptionReleased,
    webDomCalls,
    headerButtons,
    removedHeaderButtons,
    panels,
    composerPills,
  };
}

test("mobile skips fan-out and Web DOM while web preserves mount and dispose cleanup", async () => {
  for (const os of ["ios", "android"] as const) {
    const res = await runForPlatform(os);
    assert.equal(res.workspaceListCalls, 0, `${os} must not call workspaces.list on startup`);
    assert.deepEqual(res.headerButtons, [], `${os} must not mount per-workspace header buttons`);
    assert.equal(res.webDomCalls, 0, `${os} must not touch Web DOM globals`);
    // 按插件实际声明式入口补充断言，例如：assert.ok(res.panels.length > 0 || res.composerPills.length > 0);
  }

  const webRes = await runForPlatform("web");
  assert.equal(webRes.workspaceListCalls, 1);
  assert.deepEqual(webRes.headerButtons, ["ws-1"]);
  assert.deepEqual(webRes.removedHeaderButtons, ["ws-1"]);
  assert.equal(webRes.subscriptionReleased, true);
});
```

## 3. 上游同步 / 代码审查 5 项速查清单

审查第三方上游新增改动或自研重构 diff 时，逐条确认：

1. **客户端新增入口**：是否新增了 `addHeaderButton`、`addComposerPill`、`workspaces.list()`、`agents.list()` 或全局事件监听？非 Web 端是否已门控？
2. **Web-only 依赖**：是否新增了 `document` / `window` / `MutationObserver` / CSS 注入 / 宿主脚本读取？非 Web 端是否完全跳过？
3. **生命周期清理**：每个新增的订阅、监听器、定时器、内存缓存是否在 `dispose()` 或组件卸载时释放？
4. **回读与轮询上界**：是否新增了翻页回读、轮询定时器或启动即刻扫描？是否存在页数/间隔/缓存上界与取消机制？
5. **跨平台单测覆盖**：新增行为是否已有 Node 可执行的 `web` + `ios`/`android` 断言覆盖，确保桌面端零回归、移动端零扇出？
