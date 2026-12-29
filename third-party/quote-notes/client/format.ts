/**
 * Text shaping shared by the selection bar and the side chat. Pure functions:
 * no DOM, no React Native, so both runtimes can import them.
 */

export interface QuoteSource {
  /** Markdown when the host could serialize the selection, rendered text otherwise. */
  text: string;
  /** Set when the whole selection sits inside one code block, code span, or tool output. */
  code: { language: string | null } | null;
}

/**
 * The snippet a quote becomes in the composer.
 *
 * Multi-line code keeps a fence: `>` in front of every line makes code unreadable
 * to the next reader and to the model. A single line of code stays a quote.
 */
export function formatQuote(source: QuoteSource): string {
  const code = source.code;
  // Code keeps its indentation; prose loses the stray spaces a drag picks up.
  const text = code ? normalize(source.text) : normalize(source.text).trim();
  if (code && text.includes("\n")) {
    const fence = text.includes("```") ? "````" : "```";
    return `${fence}${code.language ?? ""}\n${text}\n${fence}`;
  }
  const body = code ? "`" + text.replace(/`/g, "\\`") + "`" : text;
  return body
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

export interface Annotation {
  readonly quote: string;
  readonly comment: string;
}

export function encodeAnnotation(annotation: Annotation): { text: string; subtitle?: string } {
  return annotation.comment.length
    ? { text: `${annotation.quote}\n\n${annotation.comment}`, subtitle: annotation.comment }
    : { text: annotation.quote };
}

export function decodeAnnotation(item: { text: string; subtitle?: string }):
  | { kind: "editable"; annotation: Annotation }
  | { kind: "invalid"; reason: string } {
  if (item.subtitle === undefined) return { kind: "editable", annotation: { quote: item.text, comment: "" } };
  const suffix = `\n\n${item.subtitle}`;
  if (!item.subtitle.length || !item.text.endsWith(suffix)) {
    return { kind: "invalid", reason: "此引用的评论格式无法安全编辑，原内容已保留。" };
  }
  return { kind: "editable", annotation: { quote: item.text.slice(0, -suffix.length), comment: item.subtitle } };
}

/**
 * Splits a sent quote attachment's `text` back into plain selected text and user comment.
 * Works for `>` blockquotes, fenced code blocks, `引用来源：...` external quotes, and legacy text
 * without altering the payload sent to the model.
 */
export function splitSentAnnotation(text: string): Annotation {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  // 1. Blockquote lines produced by `formatQuote` (every quote line starts with `>`, blank lines are `>`).
  if (lines[0]?.startsWith(">")) {
    let splitAt = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.startsWith(">")) continue;
      if (lines[i] === "" && i + 1 < lines.length) {
        splitAt = i;
      }
      break;
    }
    if (splitAt > 0) {
      const quote = stripBlockquotePrefix(lines.slice(0, splitAt).join("\n"));
      const comment = lines.slice(splitAt + 1).join("\n").trim();
      return { quote, comment };
    }
    if (lines.every((line) => line.startsWith(">"))) {
      return { quote: stripBlockquotePrefix(normalized), comment: "" };
    }
  }

  // 2. Fenced code block produced by `formatQuote`.
  const fenceMatch = lines[0]?.match(/^(`{3,})/);
  if (fenceMatch) {
    const marker = fenceMatch[1]!;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i]!.trim() === marker) {
        const quote = lines.slice(1, i).join("\n");
        const rest = lines.slice(i + 1).join("\n");
        const comment = rest.startsWith("\n\n")
          ? rest.slice(2).trim()
          : rest.startsWith("\n")
            ? rest.slice(1).trim()
            : rest.trim();
        return { quote, comment };
      }
    }
  }

  // 3. External source prefix (`引用来源：xxx\n\n<excerpt>[\n\n<comment>]`).
  if (normalized.startsWith("引用来源：")) {
    const firstBreak = normalized.indexOf("\n\n");
    if (firstBreak > 0) {
      const body = normalized.slice(firstBreak + 2);
      const lastBreak = body.lastIndexOf("\n\n");
      if (lastBreak > 0) {
        return {
          quote: body.slice(0, lastBreak).trim(),
          comment: body.slice(lastBreak + 2).trim(),
        };
      }
      return { quote: body.trim(), comment: "" };
    }
  }

  // 4. Fallback for plain/legacy sent quotes.
  const lastBreak = normalized.lastIndexOf("\n\n");
  if (lastBreak > 0) {
    return {
      quote: stripBlockquotePrefix(normalized.slice(0, lastBreak)).trim(),
      comment: normalized.slice(lastBreak + 2).trim(),
    };
  }
  return { quote: stripBlockquotePrefix(normalized).trim(), comment: "" };
}

export function stripBlockquotePrefix(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (!lines.length || !lines.every((line) => line.startsWith(">"))) return text;
  const unwrapped = lines.map((line) => line.replace(/^> ?/, "")).join("\n");
  const trimmed = unwrapped.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`") && !trimmed.includes("\n")) {
    return trimmed.slice(1, -1).replace(/\\`/g, "`");
  }
  return unwrapped;
}

export function summarizeInlineText(text: string, maxLength = 48): string {
  const compact = stripBlockquotePrefix(text).replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, Math.max(1, maxLength - 1))}…`;
}

function normalize(text: string): string {
  return text
    .replace(/ /g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/^\n+|\n+$/g, "");
}

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

const CONTEXT_TURNS = 8;
const TURN_LIMIT = 6_000;
const CONTEXT_LIMIT = 30_000;

/**
 * Instructions for a side chat. The side agent is a fresh session: Paseo cannot
 * fork a conversation, so the recent main-chat turns travel here instead.
 */
export function buildSideChatSystemPrompt(turns: readonly ChatTurn[], quote?: string): string {
  const source = quote ? findSourceTurn(turns, quote) : null;
  const recent = turns.slice(-CONTEXT_TURNS);
  const picked = source !== null && !recent.includes(turns[source]!) ? [turns[source]!, ...recent] : recent;

  let budget = CONTEXT_LIMIT;
  const rendered: string[] = [];
  for (const turn of [...picked].reverse()) {
    const text = clip(turn.text, TURN_LIMIT);
    if (text.length > budget) break;
    budget -= text.length;
    rendered.unshift(`<${turn.role}>\n${text}\n</${turn.role}>`);
  }

  const header = quote
    ? [
        "You are a side chat branched off a main conversation in the same workspace.",
        "The user highlighted a passage from that conversation and asks about it here, so the main thread stays focused.",
        "Answer the question about the quoted passage. Keep it conversational and concise.",
        "Do not modify files or run commands that change state unless the user explicitly asks in this side chat.",
      ]
    : [
        "You are a side chat branched off a main conversation in the same workspace.",
        "The user opened this side chat to ask quick follow-up questions with the main conversation's context, so the main thread stays focused.",
        "Keep answers conversational and concise.",
        "Do not modify files or run commands that change state unless the user explicitly asks in this side chat.",
      ];

  if (!rendered.length) {
    return header.join("\n");
  }

  return [
    ...header,
    "",
    "Recent turns of the main conversation, oldest first:",
    "<main_conversation>",
    rendered.join("\n\n"),
    "</main_conversation>",
  ].join("\n");
}

/** Index of the turn the quote was taken from, matched on letters and digits only. */
function findSourceTurn(turns: readonly ChatTurn[], quote: string): number | null {
  const needle = squash(quote).slice(0, 80);
  if (needle.length < 8) return null;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (squash(turns[index]!.text).includes(needle)) return index;
  }
  return null;
}

function squash(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function clip(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  return `${trimmed.slice(0, head)}\n[…]\n${trimmed.slice(-tail)}`;
}

/** Short, single-line side chat title from the question. */
export function sideChatTitle(question: string): string {
  const line = question.trim().split("\n")[0] ?? "";
  const short = line.length > 48 ? `${line.slice(0, 47)}…` : line;
  return `Side chat: ${short || "quote"}`;
}
