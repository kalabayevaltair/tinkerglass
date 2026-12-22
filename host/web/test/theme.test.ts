import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { COLORS, DARK } from "../src/lib/pwa.ts";
import { nextThemeMode, parseThemeMode, resolveTheme, themeColorFor, themeLabel } from "../src/lib/theme.ts";

const css = readFileSync(new URL("../src/app.css", import.meta.url), "utf8");

function customProperties(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    out[match[1]] = match[2].trim();
  }
  return out;
}

test("theme helpers parse, cycle, resolve, label, and pick theme-color", () => {
  assert.equal(parseThemeMode("light"), "light");
  assert.equal(parseThemeMode("dark"), "dark");
  assert.equal(parseThemeMode("system"), "system");
  assert.equal(parseThemeMode("other"), "system");
  assert.equal(parseThemeMode(null), "system");

  assert.equal(nextThemeMode("system"), "light");
  assert.equal(nextThemeMode("light"), "dark");
  assert.equal(nextThemeMode("dark"), "system");

  assert.equal(resolveTheme("system", false), "light");
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("light", true), "light");
  assert.equal(resolveTheme("dark", false), "dark");

  assert.equal(themeLabel("system"), "System");
  assert.equal(themeLabel("light"), "Light");
  assert.equal(themeLabel("dark"), "Dark");

  assert.equal(themeColorFor("light", false), COLORS.bg);
  assert.equal(themeColorFor("light", true), COLORS.warnSoft);
  assert.equal(themeColorFor("dark", false), DARK.bg);
  assert.equal(themeColorFor("dark", true), DARK.warnSoft);
});

test("app.css dark media query tokens match :root[data-theme=\"dark\"]", () => {
  const mediaStart = css.indexOf("@media (prefers-color-scheme: dark)");
  const explicitStart = css.indexOf(':root[data-theme="dark"]');
  assert.ok(mediaStart >= 0 && explicitStart > mediaStart);
  const mediaBlock = css.slice(mediaStart, explicitStart);
  const explicitBlock = css.slice(explicitStart, css.indexOf("}", explicitStart) + 1);
  assert.deepEqual(customProperties(explicitBlock), customProperties(mediaBlock));
});
