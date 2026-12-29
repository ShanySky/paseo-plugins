export interface PromptDomNode {
  readonly nodeType: number;
  readonly childNodes?: ArrayLike<PromptDomNode>;
  readonly nodeValue?: string | null;
  textContent: string | null;
}

export interface PromptDomElement extends PromptDomNode {
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  querySelector(selector: string): PromptDomElement | null;
}

function isPromptDomElement(node: PromptDomNode): node is PromptDomElement {
  return node.nodeType === 1 && typeof (node as PromptDomElement).getAttribute === "function";
}

/**
 * Extract raw user prompt text from a Paseo message text node.
 * Preserves full `data-token-source` values from Paseo 0.23+ inline rich-text pills
 * (such as `@file` paths and `/skill` tokens) instead of their shortened display labels.
 */
export function extractRawPromptText(node: PromptDomElement | null): string {
  if (!node) return "";
  if (!node.hasAttribute("data-token-source") && !node.querySelector("[data-token-source]")) {
    return node.textContent ?? "";
  }
  const walk = (cur: PromptDomNode): string => {
    if (cur.nodeType === 3) {
      return cur.nodeValue ?? cur.textContent ?? "";
    }
    if (isPromptDomElement(cur)) {
      const tokenSource = cur.getAttribute("data-token-source");
      if (tokenSource !== null && tokenSource.length > 0) {
        return tokenSource;
      }
    }
    const children = cur.childNodes;
    if (children && children.length > 0) {
      let out = "";
      for (let i = 0; i < children.length; i += 1) {
        out += walk(children[i]!);
      }
      return out;
    }
    return cur.textContent ?? "";
  };
  return walk(node);
}
