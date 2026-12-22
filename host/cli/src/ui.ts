// `tg ui`: drive the goggles' console by meaning, checked against the state the goggles report
// (host/core/src/ui.ts).
import { readFileSync, writeFileSync } from "node:fs";
import type { Device } from "../../core/src/device.ts";
import { encodePng } from "../../core/src/png.ts";
import { screenshot } from "../../core/src/screen.ts";
import { deviceTransport, predicateArgs, runUiCommand, runUiScript, UI_COMMANDS, UiDriver, UiError } from "../../core/src/ui.ts";
import { withGoggles } from "./commands.ts";
import { act, csv, deviceOptions, type DeviceOpts, int, program } from "./registry.ts";

async function snapTo(dev: Device, file: string, scale = 2) {
  const shot = await screenshot(dev, { scale });
  writeFileSync(file, Buffer.from(encodePng(shot.w, shot.h, shot.rgba)));
}

const ui = program.command("ui").description("drive the goggles' console by meaning, each step checked against the state the goggles report (no screenshots). " +
  "Commands: state, open, close, back, home, tab <tab>, go <Tab/Row/...>, select <row>, ok, set <row> <value>, press <KEY>..., " +
  "wait <predicate>, expect <predicate>, run <script|->. docs/dev.md \"Driving the UI\"")
  .argument("<command>", `one of: ${UI_COMMANDS} run`)
  .argument("[args...]", "the command's arguments")
  .option("--allow <labels>", "labels of dangerous rows or dialogs that OK may confirm (comma-separated)", csv)
  .option("--snap <file>", "write a screenshot (PNG) afterwards")
  .option("--scale <n>", "screenshot scale", int(1), 2)
  .option("--timeout <ms>", "how long wait and expect poll", int(0));
deviceOptions(ui)
  .action(act<DeviceOpts & { allow?: string[]; snap?: string; scale: number; timeout?: number }>(async (r) => {
    const { opts, args: [sub, ...rest], out, json } = r;
    return withGoggles(r, async ({ dev }) => {
      const t0 = Date.now();
      const log = opts.verbose && !json ? (s: string) => out(s) : undefined;
      const d = new UiDriver(deviceTransport(dev), { allow: opts.allow ?? [], log });
      const snap = (file: string) => snapTo(dev, file, opts.scale);
      const file = opts.snap;
      try {
        if (sub === "run") {
          const script = rest[0];
          if (!script) throw new Error("usage: tg ui run <script|->");
          const text = script === "-" ? readFileSync(0, "utf8") : readFileSync(script, "utf8");
          const steps = await runUiScript(d, text, json ? () => {} : (s) => out(s), { snap });
          const ok = steps.every((s) => s.ok);
          // after a failed step the goggles may be gone: then the status matters, not the picture
          const shot = file ? await snap(file).then(() => true, (e) => { if (ok) throw e; return false; }) : false;
          out(`${ok ? "ok" : "failed"}: ${steps.length} step(s) in ${Date.now() - t0} ms${shot ? `\n${file}` : ""}`, { ok, steps, state: d.state, snap: shot ? file : undefined });
          return ok ? 0 : 1;
        }
        const args = sub === "expect" || sub === "wait" ? predicateArgs(rest) : rest;
        const human = await runUiCommand(d, [sub, ...args, ...(opts.timeout !== undefined ? [`--timeout=${opts.timeout}`] : [])], { snap });
        if (file) await snap(file);
        out(`${human}${opts.verbose ? `\n(${Date.now() - t0} ms)` : ""}${file ? `\n${file}` : ""}`, { ok: true, state: d.state, ms: Date.now() - t0, snap: file });
        return 0;
      } catch (e) {
        if (!(e instanceof UiError)) throw e;
        out(`error: ${e.message}`, { ok: false, error: e.message, state: e.state });
        return 1;
      } finally {
        await d.end();
      }
    });
  }));
