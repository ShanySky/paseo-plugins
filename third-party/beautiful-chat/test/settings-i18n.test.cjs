const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { dirname, resolve } = require("node:path");
const test = require("node:test");
const { runInThisContext } = require("node:vm");
const ts = require("typescript");

function loadI18n(fakeGlobal = {}) {
  const filename = resolve(__dirname, "..", "client/settings-i18n.ts");
  const compiled = ts.transpileModule(readFileSync(filename, "utf8"), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText;
  const mod = { exports: {} };
  const realRequire = createRequire(filename);
  runInThisContext(`(function(require,module,exports,globalThis,Intl){${compiled}\n})`, { filename })(
    realRequire,
    mod,
    mod.exports,
    fakeGlobal,
    fakeGlobal.Intl ?? Intl,
  );
  return mod.exports;
}

function renderSettingsPage(preferencesOverrides, systemLocale) {
  const react = {
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect() {},
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (_sub, get) => get(),
  };
  const reactJsx = {
    Fragment: Symbol("Fragment"),
    jsx: (type, props) => ({ type, props: props ?? {} }),
    jsxs: (type, props) => ({ type, props: props ?? {} }),
  };
  const rn = {
    View: "View",
    Text: "Text",
    TextInput: "TextInput",
    Pressable: "Pressable",
    ScrollView: "ScrollView",
    Platform: { OS: "web", select: (m) => m.web ?? m.default },
    StyleSheet: {
      create: (styles) => styles,
      flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s ?? {}),
    },
    Animated: {
      Value: class Value {
        constructor(v) { this.v = v; }
        interpolate() { return 0; }
      },
      View: "Animated.View",
      timing: () => ({ start() {}, stop() {} }),
    },
  };

  const cache = new Map();
  function resolveModule(base) {
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`]) {
      try {
        readFileSync(candidate, "utf8");
        return candidate;
      } catch {
        // try next extension
      }
    }
    return base;
  }

  const fakeGlobal = {
    navigator: systemLocale ? { languages: [systemLocale], language: systemLocale } : undefined,
    Intl: systemLocale
      ? { DateTimeFormat: () => ({ resolvedOptions: () => ({ locale: systemLocale }) }) }
      : { DateTimeFormat: () => ({ resolvedOptions: () => ({ locale: "en-US" }) }) },
  };

  let currentPreferences;

  function load(relative) {
    const filename = resolveModule(resolve(__dirname, "..", relative));
    if (cache.has(filename)) return cache.get(filename).exports;
    const mod = { exports: {} };
    cache.set(filename, mod);
    const compiled = ts.transpileModule(readFileSync(filename, "utf8"), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
    const realRequire = createRequire(filename);
    const localRequire = (id) => {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return reactJsx;
      if (id === "react-native") return rn;
      if (id.endsWith("/preferences") || id === "./preferences") {
        const prefsMod = load("client/preferences.ts");
        currentPreferences = { ...prefsMod.DEFAULT_PREFERENCES, ...preferencesOverrides };
        return {
          ...prefsMod,
          useEnhancerPreferences: () => currentPreferences,
          useEnhancerPreferencesError: () => null,
        };
      }
      if (id.endsWith("/host-font-escape")) return { hostFontEscape: {} };
      if (id.endsWith("/frosted")) return { useFrostedGlass() {} };
      if (id.endsWith("/glow")) return { usePointerGlow() {} };
      if (id.endsWith("/selection-actions")) return { useSelectionActions() {} };
      if (id.endsWith("/reasoning-collapse")) {
        return {
          reasoningStartsExpanded: () => false,
          useHostAutoExpandReasoning: () => false,
        };
      }
      if (id.endsWith("/markdown/markdown-view")) return { MarkdownView: ({ text }) => ({ type: "MarkdownView", props: { children: text } }) };
      if (id.endsWith("/reasoning-trace")) return { ReasoningTrace: ({ data }) => ({ type: "ReasoningTrace", props: { children: data.steps.map((s) => `${s.title} ${s.content}`) } }) };
      if (id.endsWith("/task-list")) return { TaskList: ({ data }) => ({ type: "TaskList", props: { children: [data.phaseName, ...data.tasks.map((t) => `${t.title} ${t.phase}`)] } }) };
      if (id.endsWith("/tool-callouts")) return { ToolCallout: ({ data }) => ({ type: "ToolCallout", props: { children: [data.title, data.shell?.stdout] } }) };
      if (id.endsWith("/user-message")) return { UserMessage: ({ text }) => ({ type: "UserMessage", props: { children: text } }) };
      if (id.startsWith(".")) {
        return load(resolve(dirname(filename), id));
      }
      return realRequire(id);
    };
    runInThisContext(`(function(require,module,exports,globalThis,Intl){${compiled}\n})`, { filename })(
      localRequire,
      mod,
      mod.exports,
      fakeGlobal,
      fakeGlobal.Intl,
    );
    return mod.exports;
  }

  const { BeautifulChatSettingsPage } = load("client/settings-page.tsx");
  const theme = {
    colors: {
      surface0: "#111111",
      foreground: "#eeeeee",
      foregroundMuted: "#aaaaaa",
      accent: "#38bdf8",
      statusDanger: "#ff4444",
    },
  };

  function collectText(node, out = []) {
    if (node == null || typeof node === "boolean") return out;
    if (typeof node === "string" || typeof node === "number") {
      out.push(String(node));
      return out;
    }
    if (Array.isArray(node)) {
      for (const child of node) collectText(child, out);
      return out;
    }
    if (typeof node.type === "function") {
      return collectText(node.type(node.props), out);
    }
    if (node.props) {
      if (typeof node.props.children === "function") {
        collectText(node.props.children({ pressed: false }), out);
      } else {
        collectText(node.props.children, out);
      }
    }
    return out;
  }

  const tree = BeautifulChatSettingsPage({ theme });
  return collectText(tree);
}

test("resolveSettingsLocale respects explicit choices and auto system detection", () => {
  const { resolveSettingsLocale } = loadI18n();
  assert.equal(resolveSettingsLocale("zh-CN", "en-US"), "zh-CN");
  assert.equal(resolveSettingsLocale("en", "zh-CN"), "en");

  for (const locale of ["zh", "zh-CN", "zh-Hans", "zh-Hans-CN", "zh_CN", "zh-TW", "ZH-hk"]) {
    assert.equal(resolveSettingsLocale("auto", locale), "zh-CN", locale);
  }
  for (const locale of ["en", "en-US", "ja-JP", "de-DE", ""]) {
    assert.equal(resolveSettingsLocale("auto", locale), "en", locale);
  }
});

test("detectSystemLocale checks navigator.languages, navigator.language, then Intl", () => {
  assert.equal(
    loadI18n({ navigator: { languages: ["zh-CN", "en-US"], language: "en-US" } }).detectSystemLocale(),
    "zh-CN",
  );
  assert.equal(
    loadI18n({ navigator: { languages: [], language: "zh-TW" } }).detectSystemLocale(),
    "zh-TW",
  );
  assert.equal(
    loadI18n({
      navigator: undefined,
      Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ locale: "zh-Hans-CN" }) }) },
    }).detectSystemLocale(),
    "zh-Hans-CN",
  );
  assert.equal(
    loadI18n({
      navigator: undefined,
      Intl: { DateTimeFormat: () => { throw new Error("no intl"); } },
    }).detectSystemLocale(),
    undefined,
  );
});

test("SETTINGS_COPY dictionaries have matching structure and non-empty strings", () => {
  const { SETTINGS_COPY } = loadI18n();
  function compareShape(enNode, zhNode, path) {
    assert.equal(typeof zhNode, typeof enNode, `type mismatch at ${path}`);
    if (typeof enNode === "string") {
      assert.ok(enNode.trim().length > 0, `empty en string at ${path}`);
      assert.ok(zhNode.trim().length > 0, `empty zh-CN string at ${path}`);
      return;
    }
    if (typeof enNode === "function") {
      const sampleArgs =
        path.endsWith("followingHint") ? ["zh-CN"]
          : path.endsWith("hueAccessibilityLabel") ? ["Accent", 120]
            : ["sample"];
      assert.ok(enNode(...sampleArgs).trim().length > 0, `empty en fn output at ${path}`);
      assert.ok(zhNode(...sampleArgs).trim().length > 0, `empty zh-CN fn output at ${path}`);
      return;
    }
    assert.deepEqual(Object.keys(zhNode).sort(), Object.keys(enNode).sort(), `keys mismatch at ${path}`);
    for (const key of Object.keys(enNode)) {
      compareShape(enNode[key], zhNode[key], `${path}.${key}`);
    }
  }
  compareShape(SETTINGS_COPY.en, SETTINGS_COPY["zh-CN"], "SETTINGS_COPY");
});

test("BeautifulChatSettingsPage renders localized copy for zh-CN, en, and auto", () => {
  const zhTexts = renderSettingsPage({ language: "zh-CN" }, "en-US");
  assert.ok(zhTexts.includes("通用"));
  assert.ok(zhTexts.includes("界面语言"));
  assert.ok(zhTexts.includes("跟随系统"));
  assert.ok(zhTexts.includes("简体中文"));
  assert.ok(zhTexts.includes("English"));
  assert.ok(zhTexts.includes("外观"));
  assert.ok(zhTexts.includes("实时预览"));
  assert.ok(zhTexts.includes("恢复默认设置"));
  assert.ok(!zhTexts.includes("Appearance"));
  assert.ok(!zhTexts.includes("Reset defaults"));

  const enTexts = renderSettingsPage({ language: "en" }, "zh-CN");
  assert.ok(enTexts.includes("General"));
  assert.ok(enTexts.includes("Language"));
  assert.ok(enTexts.includes("Follow system"));
  assert.ok(enTexts.includes("简体中文"));
  assert.ok(enTexts.includes("English"));
  assert.ok(enTexts.includes("Appearance"));
  assert.ok(enTexts.includes("Preview"));
  assert.ok(enTexts.includes("Reset defaults"));
  assert.ok(!enTexts.includes("恢复默认设置"));

  const autoZhTexts = renderSettingsPage({ language: "auto" }, "zh-CN");
  assert.ok(autoZhTexts.includes("界面语言"));
  assert.ok(autoZhTexts.some((t) => t.includes("当前跟随系统：简体中文")));

  const autoEnTexts = renderSettingsPage({ language: "en" }, "en-US");
  assert.ok(autoEnTexts.includes("Language"));
  assert.ok(autoEnTexts.includes("Custom text size"));
  assert.ok(!autoEnTexts.includes("Text size"));

  const customOnEn = renderSettingsPage({ language: "en", customTextSize: true }, "en-US");
  assert.ok(customOnEn.includes("Custom text size"));
  assert.ok(customOnEn.includes("Text size"));
  assert.ok(customOnEn.includes("XL"));

  const customOffZh = renderSettingsPage({ language: "zh-CN", customTextSize: false }, "zh-CN");
  assert.ok(customOffZh.includes("自定义文字大小"));
  assert.ok(!customOffZh.includes("文字大小"));

  const customOnZh = renderSettingsPage({ language: "zh-CN", customTextSize: true }, "zh-CN");
  assert.ok(customOnZh.includes("自定义文字大小"));
  assert.ok(customOnZh.includes("文字大小"));
  assert.ok(customOnZh.includes("特大"));

  const autoEnSystem = renderSettingsPage({ language: "auto" }, "en-US");
  assert.ok(autoEnSystem.includes("Language"));
  assert.ok(autoEnSystem.some((t) => t.includes("Following system language: English")));
});
