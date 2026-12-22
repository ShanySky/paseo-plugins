/**
 * 纯 TypeScript 零依赖 Markdown -> HTML 渲染器。
 * 视觉风格对标 Codex 极简排版：去重边框、轻量代码块与细竖线引用。
 */

const SAFE_URL_PROTOCOL = /^(?:https?:|mailto:|tel:|file:|\/|\.\.?\/|#)/i;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!SAFE_URL_PROTOCOL.test(trimmed)) return null;
  return escapeHtml(trimmed);
}

const CODE_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
  "false", "finally", "for", "from", "function", "if", "implements", "import",
  "in", "instanceof", "interface", "let", "new", "null", "of", "package",
  "private", "protected", "public", "readonly", "return", "static", "super",
  "switch", "this", "throw", "true", "try", "type", "typeof", "undefined",
  "var", "void", "while", "with", "yield", "def", "elif", "except", "lambda",
  "None", "True", "False", "pass", "raise", "fn", "pub", "impl", "struct",
  "match", "mut", "use", "mod", "crate", "SELECT", "FROM", "WHERE", "INSERT",
  "UPDATE", "DELETE", "JOIN", "CREATE", "TABLE", "AND", "OR", "NOT",
]);

function highlightCode(source: string, lang: string): string {
  const normalized = lang.trim().toLowerCase();
  if (!normalized || normalized === "text" || normalized === "txt" || normalized === "plain") {
    return escapeHtml(source);
  }
  const tokenRe =
    /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  let result = "";
  let lastIndex = 0;
  for (const match of source.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      result += escapeHtml(source.slice(lastIndex, idx));
    }
    const token = match[0];
    const escaped = escapeHtml(token);
    if (
      token.startsWith("//") ||
      token.startsWith("/*") ||
      (token.startsWith("#") &&
        ["py", "python", "sh", "bash", "zsh", "pwsh", "powershell", "yaml", "yml", "toml", "ruby", "rb"].includes(normalized))
    ) {
      result += `<span class="umd-tok-comment">${escaped}</span>`;
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
      result += `<span class="umd-tok-string">${escaped}</span>`;
    } else if (/^\d/.test(token)) {
      result += `<span class="umd-tok-number">${escaped}</span>`;
    } else if (CODE_KEYWORDS.has(token)) {
      result += `<span class="umd-tok-keyword">${escaped}</span>`;
    } else {
      result += escaped;
    }
    lastIndex = idx + token.length;
  }
  if (lastIndex < source.length) {
    result += escapeHtml(source.slice(lastIndex));
  }
  return result;
}

function renderInline(raw: string): string {
  const codeSpans: string[] = [];
  const protectedText = raw.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1/g, (_all, _ticks, code: string) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(`<code class="umd-inline-code">${escapeHtml(code.trim())}</code>`);
    return token;
  });

  let html = escapeHtml(protectedText);

  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, label: string, url: string) => {
    const decodedUrl = url.replace(/&amp;/g, "&");
    const safe = sanitizeUrl(decodedUrl);
    if (!safe) return `${label} (${url})`;
    return `<a class="umd-link" href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  html = html.replace(/(^|[\s(>])(https?:\/\/[^\s<)]+)/g, (_m, prefix: string, url: string) => {
    const decoded = url.replace(/&amp;/g, "&");
    const safe = sanitizeUrl(decoded);
    if (!safe) return `${prefix}${url}`;
    return `${prefix}<a class="umd-link" href="${safe}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  });

  html = html.replace(/==([^\n=][\s\S]*?[^\n=]|[^\n=])==/g, "<mark class=\"umd-mark\">$1</mark>");
  html = html.replace(/~~([^\n~][\s\S]*?[^\n~]|[^\n~])~~/g, "<del>$1</del>");
  html = html.replace(/\*\*\*([^\n*][\s\S]*?[^\n*]|[^\n*])\*\*\*/g, "<strong><em>$1</em></strong>");
  html = html.replace(/\*\*([^\n*][\s\S]*?[^\n*]|[^\n*])\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[^\w])__([^\n_][\s\S]*?[^\n_]|[^\n_])__(?=[^\w]|$)/g, "$1<strong>$2</strong>");
  html = html.replace(/\*([^\s*][^\n*]*?[^\s*]|[^\s*])\*/g, "<em>$1</em>");
  html = html.replace(/(^|[^\w])_([^\s_][^\n_]*?[^\s_]|[^\s_])_(?=[^\w]|$)/g, "$1<em>$2</em>");

  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, index: string) => codeSpans[Number(index)] ?? "");
  return html;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string): ("left" | "center" | "right" | null)[] | null {
  if (!line.includes("|") && !line.includes("-")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns: ("left" | "center" | "right" | null)[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) aligns.push("center");
    else if (cell.endsWith(":")) aligns.push("right");
    else if (cell.startsWith(":")) aligns.push("left");
    else aligns.push(null);
  }
  return aligns;
}

const COPY_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>' +
  '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>' +
  "</svg>";

/**
 * 极简代码块：去掉固定顶栏和外框线，仅保留柔和微深圆角底色 + 悬停右上角隐形复制按钮。
 */
function renderCodeBlock(code: string, lang: string): string {
  const cleanLang = lang.trim().split(/\s+/)[0] ?? "";
  const highlighted = highlightCode(code, cleanLang);
  return (
    `<div class="umd-code-wrap" data-umd-code-block="1">` +
    `<button type="button" class="umd-code-copy" data-umd-copy-code="1" title="复制代码" aria-label="复制代码">${COPY_ICON_SVG}</button>` +
    `<pre class="umd-pre"><code>${highlighted}</code></pre>` +
    `</div>`
  );
}

function isHeading(line: string): { level: number; text: string } | null {
  const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
  if (!match) return null;
  return { level: match[1]!.length, text: match[2]! };
}

function isHorizontalRule(line: string): boolean {
  return /^(?:[-*_]\s*){3,}$/.test(line.trim());
}

function matchListLine(line: string): { indent: number; ordered: boolean; checked: boolean | null; text: string } | null {
  const match = /^([ \t]*)(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
  if (!match) return null;
  const indent = match[1]!.replace(/\t/g, "  ").length;
  const ordered = match[3] !== undefined;
  let text = match[4]!;
  let checked: boolean | null = null;
  if (!ordered) {
    const task = /^\[([ xX])\]\s*(.*)$/.exec(text);
    if (task) {
      checked = task[1]!.toLowerCase() === "x";
      text = task[2]!;
    }
  }
  return { indent, ordered, checked, text };
}

function isFenceOpen(line: string): { marker: string; len: number; lang: string } | null {
  const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1]!;
  const lang = match[2]!.trim();
  if (fence[0] === "`" && lang.includes("`")) return null;
  return { marker: fence[0]!, len: fence.length, lang };
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]!;
  if (!line.trim()) return true;
  if (isFenceOpen(line)) return true;
  if (isHeading(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (/^\s{0,3}>/.test(line)) return true;
  if (matchListLine(line)) return true;
  if (index + 1 < lines.length && line.includes("|") && isTableSeparator(lines[index + 1]!)) return true;
  return false;
}

export function renderMarkdownHtml(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = isFenceOpen(line);
    if (fence) {
      i += 1;
      const bodyLines: string[] = [];
      const closeRe = new RegExp(`^\\s{0,3}${fence.marker}{${fence.len},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        bodyLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(renderCodeBlock(bodyLines.join("\n"), fence.lang));
      continue;
    }

    const heading = isHeading(line);
    if (heading) {
      out.push(`<h${heading.level} class="umd-h umd-h${heading.level}">${renderInline(heading.text)}</h${heading.level}>`);
      i += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      out.push('<hr class="umd-hr" />');
      i += 1;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        if (/^\s{0,3}>/.test(cur)) {
          quoteLines.push(cur.replace(/^\s{0,3}>\s?/, ""));
          i += 1;
        } else if (cur.trim() && quoteLines.length > 0 && !isBlockStart(lines, i)) {
          quoteLines.push(cur);
          i += 1;
        } else {
          break;
        }
      }
      out.push(`<blockquote class="umd-quote">${renderMarkdownHtml(quoteLines.join("\n"))}</blockquote>`);
      continue;
    }

    if (i + 1 < lines.length && line.includes("|")) {
      const aligns = isTableSeparator(lines[i + 1]!);
      if (aligns) {
        const headers = splitTableRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|") && !isFenceOpen(lines[i]!)) {
          rows.push(splitTableRow(lines[i]!));
          i += 1;
        }
        const ths = aligns
          .map((align, col) => {
            const style = align ? ` style="text-align:${align}"` : "";
            return `<th${style}>${renderInline(headers[col] ?? "")}</th>`;
          })
          .join("");
        const trs = rows
          .map((row) => {
            const tds = aligns
              .map((align, col) => {
                const style = align ? ` style="text-align:${align}"` : "";
                return `<td${style}>${renderInline(row[col] ?? "")}</td>`;
              })
              .join("");
            return `<tr>${tds}</tr>`;
          })
          .join("");
        out.push(
          `<div class="umd-table-wrap"><table class="umd-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`,
        );
        continue;
      }
    }

    const firstList = matchListLine(line);
    if (firstList) {
      const { ordered } = firstList;
      const tag = ordered ? "ol" : "ul";
      const itemsHtml: string[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        if (!cur.trim()) {
          if (i + 1 < lines.length && matchListLine(lines[i + 1]!)?.ordered === ordered) {
            i += 1;
            continue;
          }
          break;
        }
        const item = matchListLine(cur);
        if (!item || item.ordered !== ordered) break;
        const itemLines = [item.text];
        i += 1;
        while (i < lines.length) {
          const cont = lines[i]!;
          if (!cont.trim()) break;
          const nextItem = matchListLine(cont);
          if (nextItem) {
            if (nextItem.indent > item.indent) {
              const subLines: string[] = [];
              const subIndent = nextItem.indent;
              while (i < lines.length) {
                const sub = lines[i]!;
                if (!sub.trim()) break;
                const parsedSub = matchListLine(sub);
                if (parsedSub && parsedSub.indent < subIndent) break;
                subLines.push(sub.slice(Math.min(sub.length, subIndent)));
                i += 1;
              }
              itemLines.push("\n__SUB__\n" + subLines.join("\n"));
              continue;
            }
            break;
          }
          if (isBlockStart(lines, i)) break;
          itemLines.push(cont.trim());
          i += 1;
        }
        const joined = itemLines.join("\n");
        const parts = joined.split("\n__SUB__\n");
        const mainWithBreaks = parts[0]!
          .split("\n")
          .map((seg) => renderInline(seg))
          .join("<br />");
        const subHtml = parts.slice(1).map((sub) => renderMarkdownHtml(sub)).join("");
        if (item.checked !== null) {
          const box = item.checked ? '<span class="umd-task umd-task-done" aria-hidden="true">✓</span>' : '<span class="umd-task" aria-hidden="true"></span>';
          itemsHtml.push(`<li class="umd-li umd-li-task">${box}<span class="umd-li-body">${mainWithBreaks}${subHtml}</span></li>`);
        } else {
          itemsHtml.push(`<li class="umd-li">${mainWithBreaks}${subHtml}</li>`);
        }
      }
      out.push(`<${tag} class="umd-list umd-${tag}">${itemsHtml.join("")}</${tag}>`);
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    const paraHtml = paraLines.map((l) => renderInline(l.replace(/\s{2,}$/, ""))).join("<br />");
    out.push(`<p class="umd-p">${paraHtml}</p>`);
  }

  return out.join("");
}
