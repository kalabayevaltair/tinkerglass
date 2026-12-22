import assert from "node:assert/strict";
import { test } from "node:test";
import { reportEnvironment } from "../src/report-environment.ts";

test("support reports omit device names and distinguish desktop from mobile", () => {
  assert.equal(reportEnvironment("Linux Android 13 PrivateModel Chrome/123 Safari/12"), "Chromium on Android");
  assert.equal(reportEnvironment("Windows NT Chrome/123 Safari/12 Edg/123"), "Edge on Windows");
  assert.equal(reportEnvironment("iPhone Version/16 Safari/1"), "Safari on iOS");
  assert.equal(reportEnvironment("Linux Firefox/124"), "Firefox on Linux");
  assert.equal(reportEnvironment("PrivateModel"), "unknown browser on unknown OS");
});

test("desktop-mode iPads share the Mac user agent", () => {
  const safari = "Macintosh; Intel Mac OS X 10_15 Version/17.0 Safari/605.1.15";
  assert.equal(reportEnvironment(safari, 0), "Safari on macOS");
  assert.equal(reportEnvironment(safari, 5), "Safari on iPadOS");
  assert.equal(reportEnvironment("Macintosh Chrome/123 Safari/537.36", 5), "Chromium on iPadOS");
  assert.equal(reportEnvironment("iPad Version/17 Safari/605"), "Safari on iPadOS");
});

test("Edge tokens take precedence over Chromium and Safari", () => {
  assert.equal(reportEnvironment("Windows NT Chrome/64 Safari/537.36 Edge/18.19582"), "Edge on Windows");
  assert.equal(reportEnvironment("Android Chrome/123 EdgA/123", 5), "Edge on Android");
  assert.equal(reportEnvironment("iPhone Safari/605 EdgiOS/123", 5), "Edge on iOS");
});
