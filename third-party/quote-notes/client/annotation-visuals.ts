export const ANNOTATION_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a3 3 0 0 1-3 3H9l-6 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3z"/><path d="M8 8h8M8 12h5"/></svg>';

/** ChatGPT / Codex style blue accents for annotation badges and on-demand highlights. */
export const CHATGPT_BADGE_BG = "#2b86c5";
export const CHATGPT_BADGE_HOVER = "#2374ad";
export const CHATGPT_HIGHLIGHT_BG = "rgba(66, 153, 225, 0.34)";

function isDarkColor(cssColor: string): boolean {
  const match = cssColor.match(/rgba?\(([^)]+)\)/);
  if (!match) return false;
  const parts = match[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.some((part) => Number.isNaN(part))) return false;
  if (parts.length >= 4 && parts[3]! <= 0.05) return false;
  const luminance = (0.2126 * parts[0]! + 0.7152 * parts[1]! + 0.0722 * parts[2]!) / 255;
  return luminance < 0.5;
}

export function annotationPalette(element: HTMLElement, anchor: HTMLElement, surfaceAnchor = anchor): void {
  const readStyle = anchor.ownerDocument.defaultView!.getComputedStyle.bind(anchor.ownerDocument.defaultView);
  const input = readStyle(anchor);
  let surface = surfaceAnchor;
  while (surface.parentElement && ["transparent", "rgba(0, 0, 0, 0)"].includes(readStyle(surface).backgroundColor)) surface = surface.parentElement;
  const foreground = input.color;
  const bg = readStyle(surface).backgroundColor;
  const dark = isDarkColor(bg);
  const values = {
    "--quote-font": input.fontFamily,
    "--quote-fg": foreground,
    "--quote-muted": `color-mix(in srgb, ${foreground} 62%, transparent)`,
    "--quote-subtle": `color-mix(in srgb, ${foreground} 48%, transparent)`,
    "--quote-border": `color-mix(in srgb, ${foreground} ${dark ? "16%" : "12%"}, transparent)`,
    "--quote-chip": `color-mix(in srgb, ${foreground} ${dark ? "10%" : "4%"}, ${bg})`,
    "--quote-card-bg": `color-mix(in srgb, ${foreground} ${dark ? "7%" : "2.5%"}, ${bg})`,
    "--quote-card-hover": `color-mix(in srgb, ${foreground} ${dark ? "12%" : "5.5%"}, ${bg})`,
    "--quote-hover": `color-mix(in srgb, ${foreground} 9%, transparent)`,
    "--quote-bg": bg,
    "--quote-surface": `color-mix(in srgb, ${foreground} ${dark ? "6%" : "1.5%"}, ${bg})`,
    "--quote-close-bg": dark ? "rgba(180, 188, 198, 0.78)" : "rgba(110, 118, 129, 0.78)",
    "--quote-close-hover": dark ? "rgba(210, 218, 228, 0.92)" : "rgba(82, 90, 100, 0.92)",
    "--quote-close-fg": dark ? "#14161a" : "#ffffff",
    "--quote-badge-bg": CHATGPT_BADGE_BG,
    "--quote-badge-hover": CHATGPT_BADGE_HOVER,
    "--quote-badge-fg": "#ffffff",
    "--quote-badge-border": dark ? "rgba(255, 255, 255, 0.85)" : "#ffffff",
    "--quote-highlight-bg": dark ? "rgba(86, 174, 248, 0.32)" : CHATGPT_HIGHLIGHT_BG,
    "--quote-inset-highlight": dark ? "rgba(255, 255, 255, 0.08)" : "rgba(255, 255, 255, 0.55)",
    "--quote-shadow": dark ? "0 10px 28px rgba(0, 0, 0, 0.45)" : "0 8px 24px rgba(0, 0, 0, 0.12)",
  };
  for (const [name, value] of Object.entries(values)) if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
}
