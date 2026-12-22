// The marketplace page in a real browser: a Vite dev server serves it (catalog-ui/) over a fake marketplace proxy
// and a fake installed snapshot, and Chromium is driven over the DevTools protocol (select changes, checkbox clicks,
// the Preview button). Skipped where there is no Chrome or Chromium (set CHROME to point at one).
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { createServer, type ViteDevServer } from "vite";
import { setTimeout as delay } from "node:timers/promises";
import { killAll, leftovers, reap, tmpDir } from "../../leftovers.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const ui = fileURLToPath(new URL("./catalog-ui/", import.meta.url));
const A = "https://github.com/owner-a/alpha-mod";
const B = "https://github.com/owner-b/alpha-mod";

const chrome = [process.env.CHROME, "chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]
  .find((name) => name && spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0);

class Page {
  private id = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly exceptions: string[] = [];
  private constructor(private socket: WebSocket, private session: string) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") this.exceptions.push(message.params.args.map((a: { value?: string; description?: string }) => a.value ?? a.description).join(" "));
      if (message.method === "Runtime.exceptionThrown") this.exceptions.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
    });
  }
  /** `shutdown` asks the browser to quit (Browser.close) and drops the connection */
  static async open(endpoint: string, url: string): Promise<{ page: Page; shutdown: () => Promise<void> }> {
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("cannot reach the browser")), { once: true });
    });
    const browser = new Page(socket, "");
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" }) as { targetId: string };
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    const page = new Page(socket, sessionId);
    page.pending = browser.pending;
    await page.send("Runtime.enable");
    await page.send("Page.navigate", { url });
    const shutdown = async () => {
      if (socket.readyState === WebSocket.OPEN) await Promise.race([browser.send("Browser.close").catch(() => {}), delay(2000)]);
      socket.close();
    };
    return { page, shutdown };
  }
  send(method: string, params: object = {}): Promise<unknown> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(this.session ? { sessionId: this.session } : {}) }));
    });
  }
  async eval<T>(expression: string): Promise<T> {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }) as
      { result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text: string } };
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  /** polls until the expression is truthy; fails with the last value */
  async until<T>(what: string, expression: string): Promise<T> {
    let last: unknown;
    for (let i = 0; i < 400; i++) {
      try { last = await this.eval<T>(expression); if (last) return last as T; } catch (error) { last = error; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const body = await this.eval<string>("document.body.innerText").catch(() => "");
    throw new Error(`timed out waiting for ${what}; last: ${last instanceof Error ? last.message : JSON.stringify(last)}; page: ${body.slice(0, 400)}; exceptions: ${this.exceptions.join(" | ")}`);
  }
}

interface Card { repository: string; selectValue: string; version: string; versions: string[]; options: string[]; checked: boolean; selected: string; text: string }
const CARD = `document.querySelector('li[data-card="remote%3Aalpha"]')`;

async function withCatalog(scenario: string, body: (page: Page) => Promise<void>) {
  const profile = tmpDir("tg-catalog-browser-");
  let server: ViteDevServer | undefined, browser: ChildProcess | undefined, shutdown: (() => Promise<void>) | undefined;
  try {
    server = await createServer({
      configFile: false, root: ui, logLevel: "silent", cacheDir: `${profile}/vite`,
      plugins: [svelte({ configFile: false })],
      // host/web/tsconfig.json extends the one SvelteKit generates, which this server does not
      tsconfig: `${ui}tsconfig.json`,
      resolve: { alias: [
        { find: /^#web\/app\.svelte\.ts$/, replacement: `${ui}app.ts` },
        { find: "$app/paths", replacement: `${ui}paths.ts` },
        { find: "$app/navigation", replacement: `${ui}navigation.ts` },
      ] },
      define: { "import.meta.env.VITE_TG_MOD_PROXY": JSON.stringify("https://proxy.example") },
      server: { host: "127.0.0.1", port: 0, fs: { allow: [root] }, hmr: false },
    });
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address !== "string");
    browser = spawn(chrome!, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-breakpad", "--disable-crash-reporter", "--no-first-run", "--remote-debugging-port=0",
      `--user-data-dir=${profile}/chrome`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    const endpoint = await new Promise<string>((resolve, reject) => {
      let log = "";
      browser!.stderr!.on("data", (chunk) => {
        log += chunk;
        const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (found) resolve(found[1]);
      });
      browser!.once("exit", () => reject(new Error(`the browser exited: ${log.slice(-300)}`)));
    });
    const opened = await Page.open(endpoint, `http://127.0.0.1:${address.port}/?scenario=${scenario}`);
    const page = opened.page;
    shutdown = opened.shutdown;
    await body(page);
    assert.deepEqual(page.exceptions, [], "the page threw");
  } finally {
    await stopBrowser(browser, shutdown);
    await server?.close();
  }
}

/** Quits the browser and everything it started. A browser leaves helpers behind when it is killed (Chromium's
 *  crashpad handlers outlive it, and the leftovers check at exit fails the file for them), so: ask it to quit,
 *  wait for it, kill it if it will not, then end what is still running of this process's (leftovers.ts) and wait
 *  until nothing is. */
async function stopBrowser(browser: ChildProcess | undefined, shutdown: (() => Promise<void>) | undefined) {
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    const exited = new Promise((resolve) => browser.once("exit", resolve));
    await shutdown?.().catch(() => {});
    if (await Promise.race([exited, delay(5000, false)]) === false) await killAll([browser]);
  }
  for (let i = 0; i < 100 && leftovers().length; i++) {
    reap();
    await delay(50);
  }
  assert.deepEqual(leftovers(), [], "processes of the browser are still running");
}

const card = (page: Page) => page.eval<Card>(`(() => {
  const li = ${CARD};
  const select = li?.querySelector('select[name="repository"]');
  // the repository the card shows is the one its title links to (the select's own value is only what the user last set)
  const [, host, owner, repo] = new URL(li?.querySelector("h3 a")?.getAttribute("href") ?? "x:/", location.href).pathname.match(/^\\/mod\\/([^/]+)\\/([^/]+)\\/([^/]+)/) ?? [];
  return { repository: host && "https://" + host + "/" + owner + "/" + repo, selectValue: select?.value, options: [...(select?.options ?? [])].map((o) => o.value),
    version: li?.querySelector('select[name="version"]')?.value, versions: [...(li?.querySelectorAll('select[name="version"] option') ?? [])].map((o) => o.value),
    checked: li?.querySelector('input[type="checkbox"]')?.checked, selected: document.querySelector(".chip.accent")?.textContent.trim().replace(/\\s+/g, " ") ?? "",
    text: li?.innerText ?? "" };
})()`);
const chooseRepository = async (page: Page, url: string) => {
  await page.eval(`(() => { const select = ${CARD}.querySelector('select[name="repository"]');
    select.value = ${JSON.stringify(url)}; select.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await page.until(`${url} shown`, `${CARD}.querySelector('h3 a').getAttribute("href").startsWith("/mod/" + ${JSON.stringify(url.replace("https://", ""))})`);
};
const chooseVersion = async (page: Page, value: string) => {
  await page.eval(`(() => { const select = ${CARD}.querySelector('select[name="version"]');
    select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await page.until(`${value} chosen`, `${CARD}.querySelector('select[name="version"]').value === ${JSON.stringify(value)}`);
};
const toggle = (page: Page) => page.eval(`${CARD}.querySelector('input[type="checkbox"]').click()`);
/** what the Preview button would send: the selected releases and the mods to remove */
async function preview(page: Page) {
  const before = await page.eval<number>("window.app.previews.length");
  await page.eval(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Preview").click()`);
  await page.until("a preview request", `window.app.previews.length > ${before}`);
  return page.eval<{ selections: string[]; remove: string[]; local: string[] }>("window.app.previews.at(-1)");
}

test("cancelling a replacement shows the installed repository again; removing the install keeps the remembered one", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  await withCatalog("installed", async (page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('select[name="repository"]')`);
    let shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked, shown.selected], [A, true, "1 mod selected"], "the installed repository is shown and kept");
    assert.deepEqual(shown.options.toSorted(), [A, B]);

    await chooseRepository(page, B);
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked], [B, true], "switching a kept mod to B selects B's release");
    assert.match(shown.text, /installing this replaces it/);
    assert.deepEqual(await preview(page), { selections: [`${B}@v1.0.0`], remove: [], local: [] });

    await toggle(page);
    await page.until("the installed repository again", `${CARD}.querySelector('h3 a').getAttribute("href").startsWith("/mod/github.com/owner-a/")`);
    shown = await card(page);
    assert.equal(shown.selectValue, A, "and the dropdown agrees");
    assert.deepEqual([shown.repository, shown.checked, shown.selected], [A, true, "1 mod selected"], "unchecking B restores A, selected");
    assert.doesNotMatch(shown.text, /installing this replaces it/);
    assert.deepEqual(await preview(page), { selections: [], remove: [], local: [] }, "no replacement by B is pending");

    await toggle(page);
    await page.until("A removed", `/Will be removed/.test(${CARD}.innerText)`);
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked, shown.selected], [B, false, ""], "with A removed, the remembered B is shown");
    assert.deepEqual(await preview(page), { selections: [], remove: ["alpha"], local: [] });
  });
});

test("an installed release the marketplace no longer lists does not pin the repository dropdown", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  await withCatalog("unlisted", async (page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('select[name="repository"]')`);
    assert.equal((await card(page)).repository, A);
    await chooseRepository(page, B);
    let shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked], [B, false], "switching only changes the shown repository");
    await chooseRepository(page, A);
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked], [A, false]);
    await chooseRepository(page, B);
    assert.equal((await card(page)).repository, B);
    assert.deepEqual(await preview(page), { selections: [], remove: [], local: [] });
  });
});

test("choosing another repository while a local checkout is selected shows its releases and keeps the checkout", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  await withCatalog("local", async (page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('select[name="repository"]')`);
    let shown = await card(page);
    const release = (letter: string) => `v1.0.0:${letter.repeat(64)}`;
    assert.deepEqual([shown.repository, shown.version, shown.checked], [A, release("a"), true]);
    assert.ok(shown.versions.includes("local"), "the card offers the local checkout");

    await chooseVersion(page, "local");
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.version, shown.checked, shown.selected], [A, "local", true, "1 mod selected"]);
    assert.deepEqual(await preview(page), { selections: [], remove: [], local: ["alpha"] });

    await chooseRepository(page, B);
    shown = await card(page);
    assert.equal(shown.selectValue, B);
    assert.deepEqual(shown.versions.filter((value) => value !== "local"), [release("b")], "B's releases are listed");
    assert.deepEqual([shown.version, shown.checked, shown.selected], ["local", true, "1 mod selected"], "the local checkout stays selected");
    assert.deepEqual(await preview(page), { selections: [], remove: [], local: ["alpha"] }, "and nothing of B is staged");

    await chooseVersion(page, release("b"));
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.version, shown.checked], [B, release("b"), true], "choosing B's release replaces the checkout");
    assert.deepEqual(await preview(page), { selections: [`${B}@v1.0.0`], remove: [], local: [] });
  });
});
