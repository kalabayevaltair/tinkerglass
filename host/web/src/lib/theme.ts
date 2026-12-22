import { COLORS, DARK } from "./pwa.ts";

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "tg.theme";
export const PANEL_THEME_MESSAGE = "tinkerglass-panel-theme";

const ORDER: readonly ThemeMode[] = ["system", "light", "dark"];
const LABELS: Record<ThemeMode, string> = { system: "System", light: "Light", dark: "Dark" };

export function parseThemeMode(raw: string | null | undefined): ThemeMode {
  return raw === "light" || raw === "dark" ? raw : "system";
}

export function nextThemeMode(mode: ThemeMode): ThemeMode {
  return ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
}

export function resolveTheme(mode: ThemeMode, systemDark: boolean): ResolvedTheme {
  return mode === "system" ? (systemDark ? "dark" : "light") : mode;
}

export function themeLabel(mode: ThemeMode): string {
  return LABELS[mode];
}

export function themeColorFor(resolved: ResolvedTheme, preview: boolean): string {
  if (resolved === "dark") return preview ? DARK.warnSoft : DARK.bg;
  return preview ? COLORS.warnSoft : COLORS.bg;
}
