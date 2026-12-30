const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { dirname, resolve } = require("node:path");
const { runInThisContext } = require("node:vm");
const test = require("node:test");
const ts = require("typescript");

function createHarness({ language = "zh-CN", platform = "ios" } = {}) {
  const hooksByComponent = new Map();
  let activeKey = "root";
  let cursor = 0;

  function currentSlot() {
    let slots = hooksByComponent.get(activeKey);
    if (!slots) {
      slots = [];
      hooksByComponent.set(activeKey, slots);
    }
    return slots;
  }

  const react = {
    useState(initial) {
      const slots = currentSlot();
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      const key = activeKey;
      return [
        slots[i],
        (value) => {
          const target = hooksByComponent.get(key);
          target[i] = typeof value === "function" ? value(target[i]) : value;
        },
      ];
    },
    useRef(value) {
      const slots = currentSlot();
      const i = cursor++;
      return (slots[i] ??= { current: value });
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect() {},
    useSyncExternalStore(_sub, getSnapshot) {
      return getSnapshot();
    },
  };

  let currentLanguage = language;
  const fs = (n) => n;
  const tokens = new Proxy(
    {
      fs,
      textScale: 1,
      leading: 1,
      isDark: false,
      boxShadow: {},
      fontUi: "Inter",
      fontMono: "Menlo",
      fontCode: "Menlo",
      codeFontSize: 12,
      codeLineHeight: 18,
    },
    { get: (o, k) => (k in o ? o[k] : "#666666") },
  );

  const cache = new Map();
  function resolveModule(base) {
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`]) {
      try {
        readFileSync(candidate, "utf8");
        return candidate;
      } catch {
        // continue
      }
    }
    return base;
  }

  function load(relative) {
    const filename = resolveModule(resolve(__dirname, "..", relative));
    if (cache.has(filename)) return cache.get(filename).exports;
    const mod = { exports: {} };
    cache.set(filename, mod);
    const compiled = ts.transpileModule(readFileSync(filename, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;

    const realRequire = createRequire(filename);
    const localRequire = (id) => {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") {
        return {
          jsx: (type, props) => ({ type, props }),
          jsxs: (type, props) => ({ type, props }),
          Fragment: "Fragment",
        };
      }
      if (id === "react-native") {
        return {
          View: "View",
          Text: "Text",
          Pressable: "Pressable",
          Platform: { OS: platform, select: (m) => (platform in m ? m[platform] : m.default) },
          StyleSheet: { create: (styles) => styles },
          Animated: {
            Value: class {
              constructor(v) {
                this.v = v;
              }
              interpolate() {
                return "0%";
              }
            },
            View: "Animated.View",
            timing: () => ({ start() {}, stop() {} }),
          },
        };
      }
      if (id === "@getpaseo/plugin/client") {
        return { useAgent: () => undefined, usePaseo: () => ({}), useRpc: () => async () => {} };
      }
      if (id === "@getpaseo/plugin/client/react-native") {
        return { useRevealedText: (text) => text };
      }
      if (id === "@getpaseo/plugin/client/ui") {
        return {
          Markdown: ({ children }) => ({ type: "Markdown", props: { children } }),
          useToast: () => ({ show() {}, info() {}, error() {} }),
        };
      }
      if (id.endsWith("/preferences") || id === "./preferences" || id === "../preferences") {
        return {
          useSettingsLanguage: () => currentLanguage,
          useEnhancerPreferences: () => ({ language: currentLanguage }),
        };
      }
      if (id.endsWith("/theme-tokens") || id === "./theme-tokens") {
        return {
          radius: { card: 12, block: 8, chip: 4 },
          useThemeTokens: () => tokens,
          withAlpha: (c) => c,
        };
      }
      if (id.endsWith("/syntax-highlight") || id === "./syntax-highlight") {
        return {
          SyntaxHighlightBlock: ({ code }) => ({ type: "Code", props: { children: code } }),
          renderTerminalOutput: (text) => text,
        };
      }
      if (id.endsWith("/glyph") || id === "./glyph") {
        return { Glyph: ({ name }) => ({ type: "Glyph", props: { name } }) };
      }
      if (id.endsWith("/motion") || id === "./motion") {
        return {
          Rotate: ({ children }) => children,
          Glow: ({ children }) => children,
          Pop: ({ children }) => children,
          usePromptPopIn: () => null,
        };
      }
      if (id.endsWith("/breathe") || id === "./breathe") {
        return { Breathe: ({ children }) => children };
      }
      if (id.endsWith("/pulse-dot") || id === "./pulse-dot") {
        return { PulseDot: () => null };
      }
      if (id.endsWith("/hourglass") || id === "./hourglass") {
        return { HourglassSandVisual: () => null, useElapsedLabel: () => null };
      }
      if (id.endsWith("/shimmer") || id === "./shimmer") {
        return { shimmering: {} };
      }
      if (id.endsWith("/frosted") || id === "./frosted") {
        return { frosted: {} };
      }
      if (id.endsWith("/glow") || id === "./glow") {
        return { glowing: () => ({}) };
      }
      if (id.endsWith("/view-props") || id === "./view-props") {
        return { surfaceProps: () => ({}) };
      }
      if (id.endsWith("/selection-actions") || id === "./selection-actions") {
        return { selectionSurface: {}, selectionCodeText: {} };
      }
      if (id.endsWith("/provider-logo") || id === "./provider-logo") {
        return { ProviderLogo: () => null };
      }
      if (id.endsWith("/file-type-logo") || id === "./file-type-logo") {
        return { FileTypeLogo: () => null };
      }
      if (id.endsWith("/diff-text") || id === "./diff-text") {
        return { DiffView: () => null };
      }
      if (id.endsWith("/image-preview") || id === "./image-preview") {
        return { ImagePreview: () => null };
      }
      if (id.endsWith("/advisor-callout") || id === "./advisor-callout") {
        return { AdvisorCallout: () => null };
      }
      if (id.endsWith("/hub-callout") || id === "./hub-callout") {
        return { HubCallout: () => null };
      }
      if (id.endsWith("/open-link") || id === "./open-link") {
        return { openExternalLink: () => {} };
      }
      if (id.startsWith(".")) {
        return load(resolve(dirname(filename), id));
      }
      return realRequire(id);
    };

    runInThisContext(
      `(function(exports, require, module, __filename, __dirname) {\n${compiled}\n})`,
      { filename },
    )(mod.exports, localRequire, mod, filename, dirname(filename));
    return mod.exports;
  }

  function renderTree(node, path = "root") {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => renderTree(child, `${path}[${idx}]`));
    }
    if (typeof node.type === "function") {
      const prevKey = activeKey;
      const prevCursor = cursor;
      activeKey = `${path}:${node.type.name || "anon"}`;
      cursor = 0;
      const rendered = node.type(node.props);
      activeKey = prevKey;
      cursor = prevCursor;
      return renderTree(rendered, `${path}>${node.type.name || "anon"}`);
    }
    const children = node.props?.children;
    return {
      ...node,
      props: {
        ...node.props,
        children: renderTree(children, `${path}/${String(node.type)}`),
      },
    };
  }

  function findNodes(tree, pred, acc = []) {
    if (!tree || typeof tree !== "object") return acc;
    if (Array.isArray(tree)) {
      for (const item of tree) findNodes(item, pred, acc);
      return acc;
    }
    if (pred(tree)) acc.push(tree);
    if (tree.props?.children !== undefined) findNodes(tree.props.children, pred, acc);
    return acc;
  }

  function collectText(tree, acc = []) {
    if (typeof tree === "string" || typeof tree === "number") {
      acc.push(String(tree));
      return acc;
    }
    if (Array.isArray(tree)) {
      for (const item of tree) collectText(item, acc);
      return acc;
    }
    if (tree && typeof tree === "object" && tree.props?.children !== undefined) {
      collectText(tree.props.children, acc);
    }
    return acc;
  }

  return {
    load,
    renderTree,
    findNodes,
    collectText: (t) => collectText(t).join(" "),
    tokens,
    setLanguage(next) {
      currentLanguage = next;
    },
  };
}

test("ToolCallout renders localized bottom collapse button and collapses when pressed", () => {
  const h = createHarness({ language: "zh-CN" });
  const { ToolCallout } = h.load("client/components/tool-callouts.tsx");
  const el = {
    type: ToolCallout,
    props: {
      data: {
        tool: "shell",
        status: "completed",
        shell: { command: "ls -la", stdout: "file.txt" },
      },
      tokens: h.tokens,
      defaultExpanded: true,
    },
  };

  let tree = h.renderTree(el);
  const btns = h.findNodes(
    tree,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse tool details",
  );
  assert.equal(btns.length, 1);
  assert.ok(h.collectText(btns[0]).includes("收起"));

  // Switch language to English and verify label changes.
  h.setLanguage("en");
  tree = h.renderTree(el);
  const enBtn = h.findNodes(
    tree,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse tool details",
  )[0];
  assert.ok(h.collectText(enBtn).includes("Collapse"));

  // Press bottom collapse button -> body and button disappear.
  enBtn.props.onPress();
  tree = h.renderTree(el);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse tool details").length,
    0,
  );
});

test("nested PaseoToolCallout inside ToolCallout collapses only its own layer and hides button on empty body", () => {
  const h = createHarness({ language: "zh-CN" });
  const { ToolCallout } = h.load("client/components/tool-callouts.tsx");
  const { PaseoToolCallout } = h.load("client/components/paseo-tool-callouts.tsx");

  const emptyTree = h.renderTree({
    type: PaseoToolCallout,
    props: {
      data: { tool: "list_models" },
      tokens: h.tokens,
      defaultExpanded: true,
    },
  });
  assert.equal(
    h.findNodes(emptyTree, (n) => n.type === "Pressable" && String(n.props.accessibilityLabel || "").startsWith("Collapse")).length,
    0,
    "empty PaseoToolCallout body must render zero bottom collapse buttons",
  );

  const nestedEl = {
    type: ToolCallout,
    props: {
      data: {
        tool: "paseo",
        status: "completed",
        paseo: {
          tool: "list_providers",
          providers: { providers: [{ id: "codex", available: true }] },
        },
      },
      tokens: h.tokens,
      defaultExpanded: true,
    },
  };
  let tree = h.renderTree(nestedEl);
  const innerBtn = h.findNodes(
    tree,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse Paseo tool details",
  );
  const outerBtn = h.findNodes(
    tree,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse tool details",
  );
  assert.equal(innerBtn.length, 1);
  assert.equal(outerBtn.length, 1);

  // Pressing inner button collapses only inner Paseo card, keeping outer ToolCallout open.
  innerBtn[0].props.onPress();
  tree = h.renderTree(nestedEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse Paseo tool details").length,
    0,
  );
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse tool details").length,
    1,
  );
});

test("SystemCard, EvalCallout multiStep, WaitCallout notice, GitHubBody request, TaskList blocker, and ReasoningTrace non-active code all support bottom collapse", () => {
  const h = createHarness({ language: "zh-CN" });
  const { SystemCard } = h.load("client/components/system-card.tsx");
  const { EvalCallout } = h.load("client/components/eval-callout.tsx");
  const { WaitCallout } = h.load("client/components/wait-callout.tsx");
  const { GitHubBody } = h.load("client/components/github-body.tsx");
  const { TaskList } = h.load("client/components/task-list.tsx");
  const { ReasoningTrace } = h.load("client/components/reasoning-trace.tsx");

  // 1. SystemCard with body vs empty body
  const sysEmpty = h.renderTree({
    type: SystemCard,
    props: { envelope: { kind: "notice", title: "Empty", body: "", chips: [] }, tokens: h.tokens },
  });
  assert.equal(
    h.findNodes(sysEmpty, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse system card").length,
    0,
  );
  const sysEl = {
    type: SystemCard,
    props: { envelope: { kind: "notice", title: "Hello", body: "Some details", chips: [] }, tokens: h.tokens },
  };
  let tree = h.renderTree(sysEl);
  const sysBtn = h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse system card");
  assert.equal(sysBtn.length, 1);
  sysBtn[0].props.onPress();
  tree = h.renderTree(sysEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse system card").length,
    0,
  );

  // 2. EvalCallout multiStep collapses individual step
  const evalEl = {
    type: EvalCallout,
    props: {
      data: {
        kernel: "node",
        steps: [
          { title: "Step A", code: "1+1", output: "2", status: "completed" },
          { title: "Step B", code: "2+2", output: "4", status: "completed" },
        ],
      },
      tokens: h.tokens,
    },
  };
  tree = h.renderTree(evalEl);
  const step1Btn = h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse step 1");
  assert.equal(step1Btn.length, 1);
  step1Btn[0].props.onPress();
  tree = h.renderTree(evalEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse step 1").length,
    0,
  );
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse step 2").length,
    1,
  );

  // 3. WaitCallout notice toggle + bottom collapse
  const waitEl = {
    type: WaitCallout,
    props: {
      data: { outcome: "settled", jobs: [], notice: "Background notice body" },
      running: false,
      tokens: h.tokens,
    },
  };
  tree = h.renderTree(waitEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse system notice").length,
    0,
  );
  const noticeToggle = h.findNodes(tree, (n) => n.type === "Pressable" && h.collectText(n).includes("system notice"))[0];
  noticeToggle.props.onPress();
  tree = h.renderTree(waitEl);
  const noticeCollapse = h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse system notice");
  assert.equal(noticeCollapse.length, 1);
  noticeCollapse[0].props.onPress();
  tree = h.renderTree(waitEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse system notice").length,
    0,
  );

  // 4. GitHubBody request toggle + bottom collapse
  const ghEl = {
    type: GitHubBody,
    props: { data: { request: '{"ok":true}', text: "done" }, tokens: h.tokens, running: false },
  };
  tree = h.renderTree(ghEl);
  const ghToggle = h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Show the request")[0];
  ghToggle.props.onPress();
  tree = h.renderTree(ghEl);
  const ghCollapse = h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse GitHub request");
  assert.equal(ghCollapse.length, 1);
  ghCollapse[0].props.onPress();
  tree = h.renderTree(ghEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse GitHub request").length,
    0,
  );

  // 5. TaskList blocked reason bottom collapse
  const taskEl = {
    type: TaskList,
    props: {
      data: {
        title: "Tasks",
        tasks: [{ id: "t1", label: "Deploy", status: "blocked", blockerReason: "Waiting approval" }],
      },
      tokens: h.tokens,
    },
  };
  tree = h.renderTree(taskEl);
  const blockedBtn = h.findNodes(tree, (n) => n.type === "Pressable" && h.collectText(n).includes("Blocked"))[0];
  blockedBtn.props.onPress();
  tree = h.renderTree(taskEl);
  const blockerCollapse = h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse blocker reason");
  assert.equal(blockerCollapse.length, 1);
  blockerCollapse[0].props.onPress();
  tree = h.renderTree(taskEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse blocker reason").length,
    0,
  );

  // 6. ReasoningTrace step codeSnippet: active step has NO collapse step button; completed manually opened step HAS one
  const reasoningEl = {
    type: ReasoningTrace,
    props: {
      data: {
        durationMs: 1200,
        totalTokens: 50,
        isThinking: false,
        steps: [
          {
            id: "s-active",
            number: 1,
            title: "Active",
            content: "Running",
            status: "active",
            codeSnippet: { code: "active()", language: "ts" },
          },
          {
            id: "s-done",
            number: 2,
            title: "Done",
            content: "Finished",
            status: "completed",
            codeSnippet: { code: "done()", language: "ts" },
          },
        ],
      },
      tokens: h.tokens,
      defaultExpanded: true,
    },
  };
  tree = h.renderTree(reasoningEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse step code").length,
    0,
    "active forced-open step must not render a no-op Collapse step code button",
  );
  const doneHeader = h.findNodes(tree, (n) => n.type === "Pressable" && h.collectText(n).includes("2. Done"))[0];
  doneHeader.props.onPress();
  tree = h.renderTree(reasoningEl);
  const stepCodeCollapse = h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse step code");
  assert.equal(stepCodeCollapse.length, 1);
  stepCodeCollapse[0].props.onPress();
  tree = h.renderTree(reasoningEl);
  assert.equal(
    h.findNodes(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Collapse step code").length,
    0,
  );
});
