const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { dirname, resolve } = require("node:path");
const { runInThisContext } = require("node:vm");
const test = require("node:test");
const ts = require("typescript");

function createLoader() {
  const react = {
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect() {},
    useRef: (value) => ({ current: value }),
  };

  const reactJsx = {
    Fragment: Symbol("Fragment"),
    jsx: (type, props) => ({ type, props: props ?? {} }),
    jsxs: (type, props) => ({ type, props: props ?? {} }),
  };

  const rn = {
    View: "View",
    Text: "Text",
    Pressable: "Pressable",
    Platform: { OS: "android", select: (m) => m.android ?? m.default },
    StyleSheet: {
      create: (styles) => styles,
      flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s ?? {}),
    },
    Animated: {
      Value: class Value {
        constructor(v) {
          this.v = v;
        }
        interpolate() {
          return "0%";
        }
      },
      View: "Animated.View",
      loop: () => ({ start() {}, stop() {} }),
      sequence: () => ({}),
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
    const localRequire = (id) => {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return reactJsx;
      if (id === "react-native") return rn;
      if (id.startsWith(".")) {
        return load(resolve(dirname(filename), id));
      }
      return createRequire(filename)(id);
    };
    runInThisContext(`(function(require,module,exports){${compiled}\n})`, { filename })(
      localRequire,
      mod,
      mod.exports,
    );
    return mod.exports;
  }

  return load;
}

const tokens = new Proxy(
  {
    fs: (n) => n,
    textScale: 1,
    leading: 1.4,
    isDark: false,
    boxShadow: {},
    fontUi: "Inter",
    fontMono: "Iosevka",
    fontCode: "Iosevka",
  },
  { get: (o, k) => (k in o ? o[k] : "#aaaaaa") },
);

function flattenText(children) {
  if (children === null || children === undefined || typeof children === "boolean") return "";
  if (Array.isArray(children)) return children.map(flattenText).join("");
  if (typeof children === "string" || typeof children === "number") return String(children);
  return "";
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  visit(node);
  if (node.props && node.props.children !== undefined) {
    walk(node.props.children, visit);
  }
}

function collectTexts(tree) {
  const texts = [];
  walk(tree, (node) => {
    if (node.type === "Text") {
      texts.push(flattenText(node.props?.children));
    }
  });
  return texts;
}

function findNode(tree, predicate) {
  let found = null;
  walk(tree, (node) => {
    if (!found && predicate(node)) found = node;
  });
  return found;
}

test("TaskList header omits OMP badge and Tasks label while keeping wrap-safe progress layout", () => {
  const load = createLoader();
  const { TaskList } = load("client/components/task-list.tsx");
  const { PulseDot } = load("client/components/pulse-dot.tsx");
  const tree = TaskList({
    data: {
      id: "live-todo",
      phaseName: "Checklist Progress",
      tasks: [
        { id: "1", title: "Step 1", phase: "Execution", status: "completed" },
        { id: "2", title: "Step 2", phase: "Execution", status: "completed" },
        { id: "3", title: "Step 3", phase: "Execution", status: "completed" },
        { id: "4", title: "Step 4", phase: "Execution", status: "in_progress" },
      ],
    },
    tokens,
  });

  const texts = collectTexts(tree);
  assert.ok(texts.includes("Checklist Progress"), "expected Checklist Progress title");
  assert.ok(texts.includes("3/4 (75%)"), "expected progress ratio");
  assert.ok(!texts.some((t) => /omp/i.test(t)), "OMP badge should be removed on all platforms");
  assert.ok(!texts.includes("Tasks"), "redundant Tasks label should be removed");

  const headerTop = findNode(
    tree,
    (node) => node.type === "View" && node.props?.style?.justifyContent === "space-between",
  );
  assert.ok(headerTop, "expected headerTop container");
  assert.equal(headerTop.props.style.flexWrap, "wrap");
  assert.ok(headerTop.props.style.columnGap > 0, "expected columnGap between title and progress");
  assert.ok(headerTop.props.style.rowGap > 0, "expected rowGap when header wraps");

  const [headerLeft, headerRight] = headerTop.props.children;
  assert.equal(headerLeft.props.style.flexGrow, 1);
  assert.equal(headerLeft.props.style.flexShrink, 1);
  assert.equal(headerLeft.props.style.minWidth, 0);
  assert.equal(headerLeft.props.style.flex, undefined, "avoid flex:1 zero basis blocking wrap");

  const titleNode = findNode(
    headerLeft,
    (node) => node.type === "Text" && flattenText(node.props?.children) === "Checklist Progress",
  );
  assert.ok(titleNode, "expected headerTitle inside headerLeft");
  assert.equal(titleNode.props.style.flexShrink, 1);
  assert.equal(titleNode.props.style.minWidth, 0);

  assert.equal(headerRight.props.style.flexShrink, 0);
  const pulseDot = findNode(headerRight, (node) => node.type === PulseDot);
  assert.ok(pulseDot, "expected PulseDot indicator while a task is in progress");
});

test("TaskList header hides PulseDot when no task is in progress", () => {
  const load = createLoader();
  const { TaskList } = load("client/components/task-list.tsx");
  const { PulseDot } = load("client/components/pulse-dot.tsx");
  const tree = TaskList({
    data: {
      id: "live-todo",
      phaseName: "Checklist Progress",
      tasks: [
        { id: "1", title: "Step 1", phase: "Execution", status: "completed" },
        { id: "2", title: "Step 2", phase: "Execution", status: "pending" },
      ],
    },
    tokens,
  });

  const texts = collectTexts(tree);
  assert.ok(texts.includes("1/2 (50%)"));
  const pulseDot = findNode(tree, (node) => node.type === PulseDot);
  assert.equal(pulseDot, null);
});
