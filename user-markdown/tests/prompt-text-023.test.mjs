import assert from "node:assert/strict";
import test from "node:test";
import { extractRawPromptText } from "../client/prompt-text.ts";

function makeText(text) {
  return {
    nodeType: 3,
    nodeValue: text,
    textContent: text,
  };
}

function makeEl(tag, attrs, children) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    childNodes: children,
    children: children.filter((c) => c.nodeType === 1),
    textContent: children.map((c) => c.textContent ?? "").join(""),
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    querySelector(selector) {
      if (selector !== "[data-token-source]") return null;
      for (const child of this.children) {
        if (child.hasAttribute("data-token-source")) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
  };
}

test("extractRawPromptText returns plain text directly when no token pills exist", () => {
  const el = makeEl("div", { "data-message-text": "true" }, [makeText("Hello **world**")]);
  assert.equal(extractRawPromptText(el), "Hello **world**");
});

test("extractRawPromptText restores full data-token-source from Paseo 0.23 rich-text pills", () => {
  const pill1 = makeEl("span", { "data-token-source": "@src/client/web.ts" }, [makeText("web.ts")]);
  const pill2 = makeEl("span", { "data-token-source": "/plan" }, [makeText("/plan")]);
  const wrapper = makeEl("span", {}, [makeText(" 和 "), pill2]);
  const promptEl = makeEl(
    "div",
    { "data-message-text": "true", "data-prompt-text": "true" },
    [makeText("请检查 "), pill1, wrapper, makeText(" 的逻辑")],
  );

  assert.equal(promptEl.textContent, "请检查 web.ts 和 /plan 的逻辑");
  assert.equal(extractRawPromptText(promptEl), "请检查 @src/client/web.ts 和 /plan 的逻辑");
});

test("extractRawPromptText falls back to inner text when data-token-source is empty", () => {
  const emptyPill = makeEl("span", { "data-token-source": "" }, [makeText("@fallback")]);
  const promptEl = makeEl("div", { "data-prompt-text": "true" }, [makeText("看 "), emptyPill]);
  assert.equal(extractRawPromptText(promptEl), "看 @fallback");
});
