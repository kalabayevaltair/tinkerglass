import { PANEL_THEME_MESSAGE, type ThemeMode } from "./theme.ts";

const HEIGHT_MESSAGE = "tinkerglass-panel-height";
const MAX_HEIGHT = 1_000_000;

export function panelHeight(event: MessageEvent<unknown>, source: Window | null): number | null {
  if (!source || event.source !== source || !event.data || typeof event.data !== "object") return null;
  const data = event.data as Record<string, unknown>;
  if (data.type !== HEIGHT_MESSAGE || typeof data.height !== "number" ||
      !Number.isFinite(data.height) || data.height < 0 || data.height > MAX_HEIGHT) return null;
  return Math.max(1, Math.ceil(data.height));
}

export function panelDocument(html: string, css: string, theme: ThemeMode = "system"): string {
  const styles = JSON.stringify(`${css}\nhtml { scrollbar-gutter: auto; overflow: hidden; }\nbody { background: transparent; display: flow-root; }`)
    .replace(/</g, "\\u003c");
  const initialTheme = JSON.stringify(theme).replace(/</g, "\\u003c");
  const themeMessage = JSON.stringify(PANEL_THEME_MESSAGE).replace(/</g, "\\u003c");
  const script = `<script>
(() => {
  const applyTheme = (mode) => {
    if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;
    else delete document.documentElement.dataset.theme;
  };
  applyTheme(${initialTheme});
  window.addEventListener("message", (event) => {
    if (event.source === parent && event.data && event.data.type === ${themeMessage}) applyTheme(event.data.theme);
  });
  document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = ${styles};
    document.head.append(style);
    const body = document.body;
    let last = -1;
    const report = () => {
      const height = Math.ceil(Math.max(body.scrollHeight, body.getBoundingClientRect().height));
      if (height === last) return;
      last = height;
      parent.postMessage({ type: "${HEIGHT_MESSAGE}", height }, "*");
    };
    new ResizeObserver(report).observe(body);
    window.addEventListener("load", report);
    report();
  });
})();
</script>`;
  return html.replace(/^(\s*<!doctype\s+html[^>]*>)?/i, (doctype) => doctype + script);
}
