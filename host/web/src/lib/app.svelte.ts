// App state: one connection, one flow. Screens read from `app`, actions are
// methods. Everything device-related goes through the host core.
//
// Two ways to the goggles: the control link (control 0 of the tinkerglass USB mode, served by
// core.link while the mods run) for everything a user sees and changes, and ADB for installs,
// start and stop, start at power-on, the kill switch and the developer tools. Connect uses the
// link when the goggles are in the tinkerglass mode and the mods run; ADB is then connected
// only for such an operation and released right after (an adb server on the PC only matters
// during those). Without the link (stock USB mode, a RAM try, mods stopped) ADB does it all.
import { asset } from "$app/paths";
import { bootStartState, type BootStartState } from "#core/bootstart.ts";
import { readBundle, sha256Hex, type Bundle } from "#core/bundle.ts";
import { device, firmwareFromBuild, firmwareInfo, type FirmwareInfo } from "#core/contract.ts";
import { sleep, type Device } from "#core/device.ts";
import type { GitHubRelease } from "#core/github-mod.ts";
import { tgd, isHealthy, status as tgdStatus, suspect, type TgdStatus } from "#core/tgd.ts";
import { enterUsbMode, install, maybeEnterUsbMode, reloadSession, setBootStart, setSafeMode, startSession, uninstall, type SessionOpts, type SessionResult } from "#core/install.ts";
import { AdbGoggles, LinkGoggles, dataPath, type Goggles } from "#core/goggles.ts";
import { Capability, Role, Topic, USB_CLASS, USB_PROTOCOL, USB_SUBCLASS, connectControl, type ControlLink, type LinkEvent } from "#core/link.ts";
import { isCore } from "#core/mod/manifest.ts";
import { readInstalledLocalMod, readInstalledMods, readInstalledModsFrom, readInstalledPanel, type InstalledMod, type InstalledMods } from "#core/mod/installed.ts";
import {
  localBuildRelease, localPlatformBundle, planMarketplace,
  type MarketplaceModSelection, type MarketplacePlan,
} from "#core/mod/plan.ts";
import { readLocalModRelease } from "#core/mod/compose.ts";
import { detectLegacy, type LegacyInstall } from "#core/legacy.ts";
import { defaultSelection, downgradeFor, platformDowngradeFor, platformUpdateFor, updateFor, type Update } from "#core/plan.ts";
import { stayedEnforcing } from "#core/selinux.ts";
import { isRunning } from "#core/session.ts";
import { enableAdb, UsbClaimError } from "#core/usb.ts";
import { connection } from "./connection.svelte.ts";
import { marketplaceDraft } from "./marketplace-draft.svelte.ts";
import { timeline, type Timeline } from "./progress.ts";
import { BUNDLE_PATH, BUNDLE_SHA256, PREVIEW_PR, SOURCE } from "./site.ts";
import { BUSY_LOCK } from "./update.svelte.ts";
import { WebAdbDevice, grantedAdbDevice, sameUsbDevice } from "./webadb.ts";
import { downloadBrowserMod, downloadSelectedMod, trustedMod } from "./mod-proxy.ts";

export type MarketplacePreview = { snapshot: InstalledMods | null; prepared: MarketplacePlan; bootStart: boolean;
  downgrade: Update | null; localBuild: boolean; trustedIds: string[]; bundleRevision?: string };
export const localMods: { id: string; directory: string }[] =
  import.meta.env?.DEV ? JSON.parse(import.meta.env.VITE_TG_LOCAL_MODS ?? "[]") : [];
export const localModIds = localMods.map(({ id }) => id);

export type Screen = "start" | "connecting" | "install" | "marketplace" | "working" | "overview";
/** where a connect is: enabling ADB over DUML, waiting for the goggles to come back, reading */
export type ConnectStage = "usb" | "waiting" | "reading";
export type OpKind = "install" | "try" | "update" | "downgrade" | "restart" | "save";

function stored(key: string, dflt: boolean): boolean {
  try { return localStorage.getItem(key) === null ? dflt : localStorage.getItem(key) === "1"; } catch { return dflt; }
}
function store(key: string, v: boolean | string) {
  try { localStorage.setItem(key, typeof v === "string" ? v : v ? "1" : "0"); } catch { /* private mode */ }
}
function storedNumber(key: string): number | null {
  try { const n = Number(localStorage.getItem(key)); return Number.isFinite(n) && n > 0 ? n : null; } catch { return null; }
}

/** The status is read again this often while connected, so a pulled cable, an adb server that
 *  went away or a session that died shows up without the user having to click something. */
const HEALTH_MS = 5000;

class App {
  screen = $state<Screen>("start");
  /** the user disconnected this page (the start screen says what that did and didn't do) */
  disconnected = $state(false);
  stage = $state<ConnectStage>("usb");
  /** ADB, while connected (always without the control link; with it only during an operation
   *  that needs ADB, or in developer mode) */
  dev = $state<WebAdbDevice | null>(null);
  /** the control link on control 0, while the mods run in the tinkerglass USB mode */
  link = $state<ControlLink | null>(null);
  /** the goggles' USBDevice (the link, ADB and PC Display's video interface share it) */
  usb = $state<USBDevice | null>(null);
  /** status, settings, files, logs: over the link when there is one, else over ADB */
  g = $state<Goggles | null>(null);
  /** counts settings changes from anywhere (the goggles' menu, another client): cards re-read */
  configTick = $state(0);
  fw = $state<FirmwareInfo | null>(null);
  status = $state<TgdStatus | null>(null);
  legacy = $state<LegacyInstall | null>(null);
  bundle = $state<Bundle | null>(null);
  /** The dev server's checkouts: kept apart from `bundle`, which is the build paired with this page. */
  localBundle = $state<Bundle | null>(null);
  lines = $state<string[]>([]);
  error = $state<string | null>(null);
  /** set when WebUSB cannot claim the DUML interface (Connect shows the combined driver/udev help box) */
  claimError = $state<string | null>(null);
  busy = $state<string | null>(null);
  /** the mod that was saved last: its card shows "Saved" in place of "Auto-saves" for a moment
   *  (the pill keeps its width, so nothing moves) */
  savedFor = $state<string | null>(null);
  private savedTimer: ReturnType<typeof setTimeout> | undefined;
  /** progress of the operation that is running (install, try, update, restart, save) */
  progress = $state<Timeline | null>(null);
  /** what that operation is, for the progress view */
  op = $state<{ kind: OpKind; title: string } | null>(null);
  /** the mods run (the loader's early report), tgd's full check is still to come */
  finalCheck = $state(false);
  /** counts presses on controls the running operation disabled: the progress flashes */
  nudges = $state(0);
  devMode = $state(stored("tg.dev", false));
  /** Allow untrusted mods for this page session only. */
  allowUntrusted = $state(false);
  needClick = $state(false);
  /** the page lost the goggles (unplugged, adb gone, two status reads in a row failed): what
   *  `status` says is the last sighting, not what the goggles do now */
  lost = $state(false);
  /** pending firmware question: the flow waits for the user's answer */
  fwQuestion = $state<{ fw: FirmwareInfo; when: "connect" | "install"; answer: (ok: boolean) => void } | null>(null);
  /** the user said yes to this untested firmware (asked once per connection) */
  fwAccepted = $state(false);

  /** the status poll (see HEALTH_MS); runs while a connection is open */
  private healthTimer: ReturnType<typeof setInterval> | undefined;
  private healthFails = 0;
  /** restore() is picking the goggles up: findLink waits, no two hellos on one interface */
  private restoring = false;

  constructor() {
    // WebUSB says when the cable goes: an ADB-only connection (or one whose transport died
    // silently) would otherwise look connected until the next click
    if (typeof navigator === "undefined" || !navigator.usb) return;
    navigator.usb.addEventListener("disconnect", (e) => this.usbGone(e.device));
    navigator.usb.addEventListener("connect", () => { if (this.lost && !this.busy) void this.restore(); });
  }

  log = (s: string) => { this.lines = [...this.lines.slice(-400), s]; };

  /** What the browser did (USB, ADB, check steps) for the report. The report must stay free of
   *  serial numbers, so the device label of the "connected" line is masked; the Logs tab shows
   *  `lines` (the label included). */
  get hostLog(): string[] { return this.lines.map((l) => l.replace(/^connected \(USB .*\)$/, "connected (goggles)")); }

  get healthy() { return isHealthy(this.status); }
  /** running for display: healthy, or the early report says so */
  get running() { return isRunning(this.status); }
  get suspect() { return suspect(this.status); }
  /** what this site's bundle would change on the goggles (a new version, a changed mod), or null */
  get update(): Update | null {
    if (!this.status?.installed || !this.bundle) return null;
    return this.status.mods?.some((mod) => mod.kind !== "core")
      ? platformUpdateFor(this.status, this.bundle)
      : updateFor(this.status, this.bundle);
  }
  /** What this site's bundle would change when it is older than what the goggles run (developer
   *  mode only: the normal install never goes back) */
  get downgrade(): Update | null {
    if (!this.devMode || !this.status?.installed || !this.bundle) return null;
    return this.status.mods?.some((mod) => mod.kind !== "core")
      ? platformDowngradeFor(this.status, this.bundle)
      : downgradeFor(this.status, this.bundle);
  }
  /** Reachable, but in DJI's own USB mode: the control interfaces (PC apps, the PC Display panel)
   *  need the tinkerglass mode, which only a power-on start enters by itself. */
  get usbStock(): boolean {
    const u = this.status?.usb;
    return !!u && u.enabled && !u.active && !this.link && !this.status?.ram && !!this.status?.installed;
  }
  get bootState(): BootStartState { return bootStartState(this.status, !!this.fw?.bootStart); }

  /** Developer mode keeps ADB connected (the terminal and the remote screen use it). */
  setDevMode(on: boolean) {
    this.devMode = on;
    if (!on) this.allowUntrusted = false;
    store("tg.dev", on);
    if (!this.usb || !this.link && !this.dev) return;
    if (on && !this.dev) void WebAdbDevice.connect(false, this.usb).then((d) => { this.dev = d; }, (e) => { this.error = String(e?.message ?? e); });
    else if (!on && this.dev && this.link) void this.releaseAdb();
  }

  /** Sessions run as at boot, exactly as from ./tg (same core code). */
  private session(): SessionOpts {
    return {
      log: this.log,
      session: (p) => { if (this.progress) { this.progress.session = p; this.progress.sessionAt = Date.now(); } },
      running: (s) => { this.status = s; },
    };
  }

  private sessionFailed(r: SessionResult): never {
    throw new Error(r.status?.session.running
      ? "The mods did not pass their health check (see Logs)."
      : `The mods stopped${r.status?.last_crash ? `: ${r.status.last_crash}` : " (see Logs)."}`);
  }

  /** A session operation (restart, applying settings) with the progress view's timeline. */
  private async watched(kind: "restart" | "save", title: string, fn: () => Promise<SessionResult>) {
    this.op = { kind, title };
    // a restart of a running session reloads its UI (no stock UI, nothing to settle); a stopped
    // one starts, and tgd logs a settle wait if the stock UI is young (the view picks it up)
    this.progress = timeline(["start", "health"], Date.now(), { step: "start" });
    try {
      const r = await fn();
      this.status = r.status;
      if (!r.ok) this.sessionFailed(r);
    } finally {
      this.progress = null;
      this.op = null;
      await this.refresh().catch(() => {});
    }
  }

  async loadBundle(): Promise<Bundle> {
    if (this.bundle) return this.bundle;
    // the bundle is copied into static/ at build time (./tg web, CI), so it is not a typed asset
    const r = await fetch((asset as (p: string) => string)(BUNDLE_PATH));
    if (!r.ok) throw new Error("this site has no mod bundle (run ./tg web, or the release build)");
    const zip = new Uint8Array(await r.arrayBuffer());
    // app and bundle are one pair: never install a bundle of another deploy with this code
    if (BUNDLE_SHA256 && (await sha256Hex(zip)) !== BUNDLE_SHA256)
      throw new Error("this page and the mod bundle on the server are from different versions of the site (it was just updated): reload the page");
    this.bundle = await readBundle(zip, SOURCE);
    return this.bundle;
  }

  async loadLiveBundle(): Promise<Bundle | null> {
    if (!import.meta.env.DEV || !import.meta.env.VITE_TG_LIVE_BUNDLE) return null;
    try {
      const response = await this.liveBundle();
      this.localBundle = await readBundle(new Uint8Array(await response.arrayBuffer()), SOURCE);
    } catch (e) {
      this.localBundle = null;
      throw e;
    }
    return this.localBundle;
  }

  /** Run one operation: `busy` names it (an update waits for it, see UpdateNotice), errors
   *  end up in `error`. Nested calls keep the outer label. */
  private async guard(label: string, fn: () => Promise<void>) {
    const outer = this.busy;
    if (!outer) { this.error = null; this.claimError = null; }
    this.busy = label;
    try { await (outer ? fn() : holdBusyLock(fn)); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof UsbClaimError) this.claimError = e.reason ?? "";
      else this.error = msg;   // also a nested step (a setting saved while a final check runs)
      this.log(`error: ${msg}`);
    } finally {
      this.busy = outer;
      // a link that could not be opened while an operation ran is tried again now
      if (!outer && !this.g && this.usb) void this.findLink();
    }
  }

  private setFw(fw: FirmwareInfo | null) {
    this.fw = fw;
    connection.fw = fw;
  }

  // ---- the control link ------------------------------------------------------------------

  /** A granted device in the tinkerglass USB mode (it has control 0). */
  private async tinkerglassDevice(): Promise<USBDevice | undefined> {
    const ds = typeof navigator !== "undefined" && navigator.usb ? await navigator.usb.getDevices() : [];
    return ds.find((d) => d.configurations.some((c) => c.interfaces.some((i) => i.alternates.some((a) =>
      a.interfaceClass === USB_CLASS && a.interfaceSubclass === USB_SUBCLASS && a.interfaceProtocol === USB_PROTOCOL.control0))));
  }

  /** Hello on control 0, then the status and settings events. Throws when nothing answers
   *  (the mods are not running). */
  private async openLink(d: USBDevice) {
    const link = await connectControl(d, 0, Role.WEB_APP, `tinkerglass web app ${SOURCE}`);
    this.discardOtherAdb(d);
    this.usb = d;
    this.link = link;
    this.g = new LinkGoggles(link);
    connection.enforcing = null;   // the mods run: permissive
    link.onEvent((e) => this.onLinkEvent(link, e));
    if (link.can(Capability.EVENTS)) await link.subscribe([Topic.STATUS, Topic.CONFIG]);
    this.log(`control link: tinkerglass ${link.welcome?.version ?? "?"} on control 0`);
  }

  private onLinkEvent(link: ControlLink, e: LinkEvent) {
    if (link !== this.link) return;
    if (e.$case === "status") void this.refresh().catch(() => {});
    else if (e.$case === "config") this.configTick++;
    else this.linkGone();
  }

  /** The link ended: the session stopped (or is restarting). Shown as stopped; while nothing
   *  else runs, look for a new session every two seconds. */
  private linkGone() {
    void this.link?.close().catch(() => {});
    this.link = null;
    this.discardOtherAdb(this.usb);
    this.g = this.dev ? new AdbGoggles(this.dev) : null;
    if (this.status && !this.dev) this.status = { ...this.status, session: { running: false, info: null, health: null } };
    void this.findLink();
  }

  private discardOtherAdb(usb: USBDevice | null) {
    const dev = this.dev;
    if (dev && (!usb || !sameUsbDevice(dev.usb, usb))) {
      this.dev = null;
      void dev.close();
    }
  }

  private finding = false;
  private linkTries = 0;
  private async findLink() {
    if (this.finding) return;
    this.finding = true;
    try {
      while (!this.link && this.usb && !this.disconnected) {
        if (!this.busy && !this.dev && !this.restoring) {
          try {
            await this.openLink(this.usb);
            await this.refresh();
            this.linkTries = 0;
            break;
          } catch (e) {
            // once: the log must say why the app is left without a way to the goggles
            if (this.linkTries++ === 0) this.log(`control link: ${e instanceof Error ? e.message : String(e)}; retrying while nothing else uses USB`);
          }
        }
        await sleep(2000);
      }
    } finally {
      this.finding = false;
      if (!this.link) this.linkTries = 0;    // the next episode logs its first failure again
    }
  }

  /** ADB for one operation. With the link in use, ADB is connected for it and released right
   *  after (ya-webadb closes the whole USB device), then the link is opened again. */
  private async withAdb<T>(fn: (dev: WebAdbDevice) => Promise<T>): Promise<T> {
    const own = !this.dev;
    if (own) {
      this.log("connecting ADB for this step…");
      const d = await WebAdbDevice.connect(false, this.usb ?? undefined);
      if (!this.link) this.adopt(d);
      else this.dev = d;
    }
    try {
      return await fn(this.dev!);
    } finally {
      // also when ADB was the only way in (the mods were stopped): in the tinkerglass mode the
      // link takes over once the mods answer
      if (this.usb && !this.devMode && (own || !this.link)) {
        if (await this.tinkerglassDevice()) await this.releaseAdb();
        else if (!this.link && this.status?.usb?.active)
          this.log("control link: the tinkerglass USB mode is active but no control interface is granted; staying on ADB");
      }
    }
  }

  /** Let go of ADB and use the link again (now, or once the mods run). */
  private async releaseAdb() {
    await this.dev?.close().catch(() => {});
    this.dev = null;
    this.link = null;
    this.g = null;
    if (!this.usb) return;
    try {
      await this.openLink(this.usb);
      this.status = await this.g!.status();
    } catch (e) {
      this.log(`control link: ${e instanceof Error ? e.message : String(e)}; retrying while the page is open`);
      if (this.status) this.status = { ...this.status, session: { running: false, info: null, health: null } };
      void this.findLink();
    }
  }

  /** Connect: the control link when the goggles are in the tinkerglass mode and the mods run;
   *  else a granted ADB device, else enable ADB over DUML first. */
  connect = () => this.guard("Connecting", async () => {
    this.disconnected = false;
    this.lost = false;
    this.screen = "connecting";
    this.stage = "usb";
    this.needClick = false;
    try {
      if (await this.tryLink()) return;
      let dev: WebAdbDevice | null = null;
      if (await grantedAdbDevice()) dev = await WebAdbDevice.connect(false);
      else {
        const r = await enableAdb(navigator.usb, {
          log: this.log,
          allowScan: this.devMode && stored("tg.scan", false),
          confirmFirmware: (fw) => fw.status === "supported" ? Promise.resolve(true) : this.askFirmware(fw, "connect"),
        });
        this.setFw(r.alreadyEnabled ? null : r.firmware);
        // the goggles picked just now may be in the tinkerglass mode
        if (r.alreadyEnabled && await this.tryLink()) return;
        this.stage = "waiting";
        this.log("waiting for the goggles to come back in ADB mode…");
        // they re-enumerate within a few seconds; look twice a second
        for (let i = 0; i < 30 && !dev; i++) {
          await sleep(500);
          try { if (await grantedAdbDevice()) dev = await WebAdbDevice.connect(false); } catch { /* settling */ }
        }
        if (!dev) { this.needClick = true; this.screen = "start"; this.log("click Connect again to choose the goggles in ADB mode"); return; }
      }
      this.dev = dev;
      await this.afterConnect();
    } catch (e) {
      this.screen = "start";
      throw e;
    }
  });

  /** Second click after enabling (some systems need a fresh permission). */
  pickDevice = () => this.guard("Connecting", async () => {
    this.dev = await WebAdbDevice.connect(true);
    this.needClick = false;
    this.screen = "connecting";
    try { await this.afterConnect(); } catch (e) { this.screen = "start"; throw e; }
  });

  /** The link, if a granted device is in the tinkerglass mode and the mods answer. */
  private async tryLink(): Promise<boolean> {
    const d = await this.tinkerglassDevice();
    if (!d) return false;
    this.stage = "reading";
    try {
      await this.openLink(d);
      this.status = await this.g!.status();
    } catch (e) {
      // also a link without a status: left open, its interfaces stay claimed and the next
      // Connect hangs on them
      this.log(`control link: ${e instanceof Error ? e.message : String(e)}; using ADB`);
      await this.link?.close().catch(() => {});
      this.link = null;
      this.g = null;
      return false;
    }
    connection.connected = true;
    this.startHealth();
    if (!this.fw?.version && this.status?.build.current) this.setFw(firmwareInfo(firmwareFromBuild(this.status.build.current)));
    await this.loadBundle();
    this.screen = this.status?.installed ? "overview" : "install";
    return true;
  }

  private askFirmware(fw: FirmwareInfo, when: "connect" | "install"): Promise<boolean> {
    return new Promise((resolve) => {
      this.fwQuestion = { fw, when, answer: (ok) => { this.fwQuestion = null; if (ok) this.fwAccepted = true; resolve(ok); } };
    });
  }

  answerFirmware(ok: boolean) {
    this.fwQuestion?.answer(ok);
  }

  private async afterConnect() {
    const dev = this.dev!;
    this.g = new AdbGoggles(dev);
    this.usb = dev.usb;
    this.stage = "reading";
    this.log(`connected (${dev.label})`);
    this.noteSelinux(dev);
    connection.connected = true;
    this.startHealth();
    if (!this.fw?.version) this.setFw(dev.firmware ?? null);
    this.status = await this.g.status();
    // independent reads, at once (one ADB connection carries several shells)
    const [legacy] = await Promise.all([detectLegacy(dev), this.loadBundle()]);
    this.legacy = legacy;
    this.screen = this.status?.installed ? "overview" : "install";
  }

  refresh = async () => {
    if (this.link && this.g) { this.status = await this.g.status(); return; }
    const dev = this.dev;
    if (!dev) return;
    try { this.status = await new AdbGoggles(dev).status(); } catch (e) {
      try { if (await this.reopenAdb(dev)) this.status = await new AdbGoggles(dev).status(); } catch { throw e; }
    }
  };

  private async reopenAdb(dev: WebAdbDevice) {
    if (this.dev !== dev) return false;
    await dev.reconnect();
    if (this.dev !== dev) {
      await dev.close();
      return false;
    }
    if (this.link) return false;
    this.usb = dev.usb;
    this.noteSelinux(dev);
    return true;
  }

  // ---- noticing a lost connection -----------------------------------------------------------

  /** Start (or keep) the status poll: from the moment a connection is open. */
  private startHealth() {
    this.healthFails = 0;
    if (this.healthTimer === undefined) this.healthTimer = setInterval(() => void this.healthTick(), HEALTH_MS);
  }

  /** The same status only once: every effect that watches `status` would otherwise run again
   *  with every poll (the mod cards re-read their settings, the overview the storage). */
  private putStatus(s: TgdStatus | null) {
    if (this.status === s || (this.status && s && JSON.stringify(this.status) === JSON.stringify(s))) return;
    this.status = s;
  }

  /** One read of the status, so a dead transport or a stopped session is noticed by itself.
   *  Two misses in a row (a single one is a hiccup) mark the connection lost; the goggles
   *  coming back on USB, or the Reconnect button, picks it up again. */
  private async healthTick() {
    if (this.busy || this.disconnected || this.lost || this.restoring || !this.usb) return;
    // with neither a link nor ADB there is nothing to ask: findLink is re-opening the link
    if (!this.link && !this.dev) return;
    const ask = async () => {
      if (this.link && this.g) this.putStatus(await this.g.status());
      else if (this.dev) this.putStatus(await new AdbGoggles(this.dev).status());
    };
    try { await ask(); this.healthFails = 0; return; } catch { /* counted below */ }
    if (++this.healthFails < 2) return;
    // A link that stopped answering is a session that stopped (mods stopped, crashed or
    // disabled elsewhere), or a dead transport. Drop it and let restore() try the link again,
    // then ADB, which can read the status also when nothing runs: the overview then shows the
    // stopped session instead of the last sighting. It says lost only if neither answers.
    if (this.link) {
      await this.link.close().catch(() => {});
      this.link = null;
      this.g = null;
      this.healthFails = 0;
      await this.restore();
      if (!this.link && !this.dev) this.markLost();
      return;
    }
    // an ADB transport often just needs a new connection (adbd restarted, the goggles
    // re-enumerated): try that before calling it lost
    if (this.dev) {
      const dev = this.dev;
      try {
        if (await this.reopenAdb(dev)) { await ask(); this.healthFails = 0; }
        return;
      } catch { if (this.dev !== dev || this.link) return; }
    }
    this.markLost();
  }

  private markLost() {
    this.lost = true;
    this.healthFails = 0;
    this.log("the goggles stopped answering; waiting for them to come back");
  }

  /** WebUSB's disconnect: the goggles were unplugged (or their port reset). Not while an
   *  operation runs: a USB-mode switch and an install drop the transport by design. */
  private usbGone(d: USBDevice) {
    const same = !!this.usb && (d === this.usb || (d.vendorId === this.usb.vendorId && d.productId === this.usb.productId
      && (!d.serialNumber || !this.usb.serialNumber || d.serialNumber === this.usb.serialNumber)));
    if (this.busy || !same) return;
    this.lost = true;
    this.healthFails = 0;
    this.log("the goggles were unplugged");
  }

  /** The goggles are on the bus again (or the user asked): the link first, else ADB, which can
   *  read the status also when the mods are stopped. Never throws: a still failing attempt is
   *  just logged and the next USB connect event or click tries again. */
  private async restore(): Promise<void> {
    if (this.disconnected || this.restoring) return;
    this.restoring = true;
    try {
      const d = await this.tinkerglassDevice();
      if (d) {
        try {
          await this.openLink(d);
          connection.connected = true;
          this.status = await this.g!.status();
          this.lost = false;
          this.healthFails = 0;
          this.log("the control link is back");
          return;
        } catch { /* the mods are not running: ADB reads the status */
          await this.link?.close().catch(() => {});
          this.link = null;
          this.g = null;
        }
      }
      if (!(await grantedAdbDevice().catch(() => undefined))) return;
      this.adopt(await WebAdbDevice.connect(false));
      connection.connected = true;
      this.status = await new AdbGoggles(this.dev!).status();
      this.lost = false;
      this.healthFails = 0;
      this.log("reconnected over ADB");
      void this.findLink();
    } catch (e) {
      this.log(`reconnect: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.restoring = false;
    }
  }

  /** The Reconnect button after a lost connection. */
  reconnect = () => this.guard("Reconnecting", () => this.restore());

  /** Bytes an install of `mods` uploads (for the time estimate before the upload starts). */
  private uploadBytes(bundle: Bundle, mods: string[]): number {
    const want = new Set(mods);
    return bundle.meta.runtime.files.reduce((s, f) => s + f.size, 0) + bundle.meta.mods
      .filter((m) => isCore(m.manifest.id) || want.has(m.manifest.id))
      .reduce((s, m) => s + m.files.reduce((t, f) => t + f.size, 0), 0);
  }

  private async previewSnapshot(goggles: Goggles, link: ControlLink | null, dev: Device | null): Promise<InstalledMods | null> {
    if (link) return readInstalledModsFrom(() => goggles.status(), async (path, limit) => {
      const bytes = await link.readWhole(path, limit + 1);
      if (!bytes) throw new Error(`installed file missing: ${path}`);
      if (bytes.length > limit) throw new Error(`installed file exceeds size limit: ${path}`);
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    });
    if (dev) return readInstalledMods(dev);
    throw new Error("installed metadata is unavailable");
  }

  /** ADB that ensureGoggles took for the marketplace page because no way to the goggles was up. */
  private marketplaceAdb = false;

  /** The marketplace reads the installed set and prepares plans through `g`. Right after an install
   *  the control link is still being re-opened and there is none; use ADB until it is back. */
  async ensureGoggles(): Promise<void> {
    if (this.g || !this.usb || this.disconnected || this.lost) return;
    const d = await WebAdbDevice.connect(false, this.usb);
    if (this.g) { await d.close().catch(() => {}); return; }
    this.adopt(d);
    this.marketplaceAdb = true;
    this.log("connected ADB for the marketplace (the control link is not up yet)");
  }

  /** The marketplace page was left: hand the USB device back to the control link. */
  async releaseMarketplace(): Promise<void> {
    if (!this.marketplaceAdb) return;
    this.marketplaceAdb = false;
    if (this.busy || this.devMode || !this.usb || !this.dev || this.link) return;
    if (await this.tinkerglassDevice()) await this.releaseAdb();
  }

  async installedSnapshot(): Promise<InstalledMods | null> {
    await this.ensureGoggles();
    const goggles = this.g;
    if (!goggles) throw new Error("Connect the goggles in the app to view installed mod details.");
    const snapshot = await this.previewSnapshot(goggles, this.link, this.dev);
    if (this.g !== goggles) throw new Error("goggles disconnected while reading installed mods");
    return snapshot;
  }

  async localRelease(snapshot: InstalledMods, mod: InstalledMod) {
    const goggles = this.g, link = this.link;
    if (!goggles) throw new Error("goggles disconnected");
    const release = await readInstalledLocalMod(snapshot, mod, (path, limit) =>
      link ? link.readWhole(path, limit + 1) : goggles.readFile(path, limit + 1));
    if (this.g !== goggles) throw new Error("goggles disconnected while reading local mod");
    return release;
  }

  async installedPanel(snapshot: InstalledMods, mod: InstalledMod) {
    const goggles = this.g, link = this.link;
    if (!goggles) throw new Error("goggles disconnected");
    const panel = await readInstalledPanel(snapshot, mod, (path, limit) =>
      link ? link.readWhole(path, limit + 1) : goggles.readFile(path, limit + 1));
    if (this.g !== goggles) throw new Error("goggles disconnected while reading panel");
    return panel;
  }

  private previewDowngrade(snapshot: InstalledMods | null, bundle: Bundle): Update | null {
    if (snapshot && this.status?.version !== snapshot.version)
      throw new Error("installed version changed; refresh the status and preview again");
    const downgrade = snapshot ? platformDowngradeFor({ version: snapshot.version, mods: this.status?.mods }, bundle) : null;
    if (downgrade && !this.devMode) throw new Error("platform downgrades require Developer mode");
    return downgrade;
  }

  async previewMarketplace(selections: MarketplaceModSelection[], remove: string[], files: File[] = [],
    expected?: InstalledMods | null, localIds: string[] = []): Promise<MarketplacePreview> {
    const allowUntrusted = this.allowUntrusted;
    if (new Set(localIds).size !== localIds.length || localIds.some((id) => !localModIds.includes(id)))
      throw new Error("local mods are only available from the local development server");
    await this.ensureGoggles();
    const goggles = this.g, link = this.link, dev = this.dev;
    if (!goggles) throw new Error("goggles disconnected");
    const snapshot = await this.previewSnapshot(goggles, link, dev);
    if (expected !== undefined && (snapshot?.dir !== expected?.dir || !!snapshot?.ram !== !!expected?.ram))
      throw new Error("installed set changed; reopen the mod catalogue");
    let bundle: Bundle;
    let bundleRevision: string | undefined;
    if (localIds.length && import.meta.env.DEV && import.meta.env.VITE_TG_LIVE_BUNDLE) {
      const response = await this.liveBundle();
      bundleRevision = response.headers.get("x-tg-revision") ?? undefined;
      if (!bundleRevision) throw new Error("local bundle has no revision");
      bundle = await readBundle(new Uint8Array(await response.arrayBuffer()), SOURCE);
      this.localBundle = bundle;
    } else {
      bundle = await this.loadBundle();
    }
    const platform = bundle.meta.mods.some((mod) => !isCore(mod.manifest.id)) ? localPlatformBundle(bundle) : bundle;
    const downgrade = this.previewDowngrade(snapshot, platform);
    const trustedIds = new Set<string>();
    const noteTrust = async (release: GitHubRelease) => {
      const id = release.mod.meta.manifest.id;
      if (!allowUntrusted || await trustedMod(release.source, release.tag, id, release.digest)) trustedIds.add(id);
      return release;
    };
    const exact = async (source: Parameters<typeof downloadBrowserMod>[0], identity: { tag: string; sha256: string }) =>
      noteTrust(await downloadBrowserMod(source, identity.tag, allowUntrusted, { sha256: identity.sha256 }));
    const latest = async (source: Parameters<typeof downloadBrowserMod>[0],
      selection?: Pick<MarketplaceModSelection, "id"> & Partial<Pick<MarketplaceModSelection, "tag" | "sha256">>) => {
      if (!selection?.id) throw new Error(`Select a marketplace variant for ${source.url}.`);
      if (!selection.tag || !selection.sha256) throw new Error(`Select a marketplace version for ${selection.id}.`);
      return noteTrust(await downloadSelectedMod({ source, ...selection, tag: selection.tag, sha256: selection.sha256 }, allowUntrusted));
    };
    if (files.length && !allowUntrusted) throw new Error("mod ZIPs require the Developer setting for untrusted mods");
    const local = [];
    for (const file of files) {
      if (file.size > device.limits.ram_bytes) throw new Error(`${file.name}: mod archive exceeds size limit`);
      const archive = new Uint8Array(await file.arrayBuffer());
      local.push(await readLocalModRelease(archive));
    }
    for (const id of localIds) {
      const mod = bundle.meta.mods.find((item) => item.manifest.id === id);
      if (!mod || isCore(id) || mod.manifest.schema !== 3) throw new Error(`${id}: selected local mod is missing or invalid`);
      local.push(await localBuildRelease(bundle, mod));
    }
    const readLocal = (mod: InstalledMod) => {
      if (!snapshot) throw new Error("installed snapshot unavailable");
      if (!allowUntrusted && !localModIds.includes(mod.id)) throw new Error(`${mod.id}: installed locally; uncheck it to remove it, select a marketplace release to replace it, or enable untrusted mods in Developer settings`);
      return this.localRelease(snapshot, mod);
    };
    const prepared = await planMarketplace(platform, snapshot, selections, remove, this.fw?.version ?? null, exact, latest, local, readLocal);
    if (this.g !== goggles) throw new Error("goggles disconnected while preparing the preview");
    const bootStart = !!(await goggles.status())?.armed;
    if (this.g !== goggles) throw new Error("goggles disconnected while preparing the preview");
    return { snapshot, prepared, bootStart, downgrade, localBuild: localIds.length > 0,
      trustedIds: [...trustedIds], bundleRevision };
  }

  private async liveBundle(): Promise<Response> {
    const response = await fetch((asset as (p: string) => string)("__tg_live/bundle"), { cache: "no-store" });
    if (!response.ok) throw new Error(await response.text());
    return response;
  }

  private async checkLocalRevision(preview: MarketplacePreview): Promise<void> {
    if (!preview.bundleRevision) return;
    const response = await this.liveBundle();
    const revision = response.headers.get("x-tg-revision");
    await response.body?.cancel();
    if (revision !== preview.bundleRevision)
      throw new Error("local mods changed; preview the plan again");
  }

  /** Install (or update) the mods and start them. Boot start stays as it is: an armed one
   *  stays armed; it is never switched on here (that is its own switch on the overview).
   *  `ram`: a try, gone after the goggles restart. */
  install = (mods: string[], opts: { ram: boolean; downgrade?: boolean; marketplace?: MarketplacePreview }) => {
    const update = !!this.status?.installed && !opts.ram;
    return this.guard(opts.ram ? "Trying" : opts.downgrade ? "Downgrading" : update ? "Updating" : "Installing", () => this.withAdb(async () => {
      const fw = this.fw ?? firmwareInfo(null);
      if (fw.status !== "supported" && !this.fwAccepted && !(await this.askFirmware(fw, "install"))) return;
      let snapshot = await readInstalledMods(this.dev!);
      const confirmed = opts.marketplace;
      // a persistent install made from a reviewed plan ends the temporary install as its first step
      const endsTry = !opts.ram && !!snapshot?.ram;
      if (endsTry && !confirmed?.snapshot?.ram)
        throw new Error("preview the plan first: installing persistently ends the temporary install");
      if (confirmed?.downgrade && (!this.devMode || !opts.downgrade))
        throw new Error("platform downgrades require Developer mode and an explicit downgrade confirmation");
      if (confirmed?.localBuild && !localModIds.length) throw new Error("local mods are only available from the local development server");
      if (confirmed?.localBuild) await this.checkLocalRevision(confirmed);
      if (confirmed) {
        if (JSON.stringify(snapshot) !== JSON.stringify(confirmed.snapshot))
          throw new Error("installed set changed; preview the marketplace plan again");
        if (!!(await tgdStatus(this.dev!))?.armed !== confirmed.bootStart)
          throw new Error("boot start changed; preview the marketplace plan again");
        const selected = confirmed.prepared.plan.mods.filter((mod) => !isCore(mod.manifest.id)).map((mod) => mod.manifest.id);
        if (JSON.stringify(mods) !== JSON.stringify(selected)) throw new Error("selection changed; preview the plan again");
      } else if (snapshot?.mods.length) {
        throw new Error("installed mods require an explicit marketplace preview; open Add or remove mods");
      }
      const bundle = confirmed?.prepared.bundle ?? await this.loadBundle();
      if (endsTry) {
        this.log("ending the temporary install");
        const left = await tgd(this.dev!, "leave-ram");
        if (!left.ok) throw new Error(left.error);
        // the previewed snapshot included the try: whatever fails next, the plan must be prepared again
        marketplaceDraft.invalidate();
        snapshot = await readInstalledMods(this.dev!);
      }
      this.op = {
        kind: opts.ram ? "try" : opts.downgrade ? "downgrade" : update ? "update" : "install",
        title: opts.ram ? "Trying the mods" : opts.downgrade ? `Downgrading to ${bundle.meta.version}` : update ? `Updating to ${bundle.meta.version}` : "Installing tinkerglass",
      };
      this.progress = timeline(["check", "prepare", "upload", "commit", "start", "health"], Date.now(), {
        totalHint: this.uploadBytes(bundle, mods), priorRate: storedNumber("tg.rate"),
      });
      this.finalCheck = false;
      this.bootOffRequested = false;
      this.screen = "working";
      const s = this.session();
      try {
        const res = await install(this.dev!, bundle, { mods, bootStart: (confirmed?.bootStart ?? !!this.status?.armed) && !opts.ram }, {
          firmware: fw, target: opts.ram ? "ram" : "vendor", log: this.log, replaceNatartos: true,
          preflight: async () => {
            if (confirmed?.localBuild) await this.checkLocalRevision(confirmed);
            if (JSON.stringify(snapshot) !== JSON.stringify(await readInstalledMods(this.dev!)))
              throw new Error("installed set changed before installation");
            if (confirmed && !!(await tgdStatus(this.dev!))?.armed !== confirmed.bootStart)
              throw new Error("boot start changed before installation");
          },
          // the session was stopped (no in-place switch): its stock UI settles from here
          stopped: () => { if (this.progress) this.progress.stoppedAt = Date.now(); },
          step: (st) => {
            const p = this.progress!;
            p.step = st;
            p.stepAt = Date.now();
          },
          progress: (d, t) => {
            const p = this.progress!;
            if (p.upload.firstAt === null) { p.upload.firstAt = Date.now(); p.upload.firstDone = d; }
            p.upload.done = d;
            p.upload.total = t;
          },
          usbSwitch: !opts.ram ? { reconnect: this.usbReconnect(), release: this.usbRelease(), reconnected: (d) => this.adopt(d as WebAdbDevice) } : undefined,
          bootStartWanted: () => !this.bootOffRequested,
          client: `web ${bundle.meta.version}${SOURCE === "preview" ? ` preview${PREVIEW_PR ? ` #${PREVIEW_PR}` : ""}` : ""}`,
          session: s.session,
          // the mods run: show the overview while tgd's check finishes in the background
          running: (st) => { this.status = this.bootOffRequested ? { ...st, armed: false } : st; this.finalCheck = true; this.screen = "overview"; },
        });
        this.status = res.status;
        const u = this.progress!.upload;
        if (u.firstAt !== null && u.done > u.firstDone) {
          const rate = (u.done - u.firstDone) / Math.max(0.001, (Date.now() - u.firstAt) / 1000);
          if (rate > 0) store("tg.rate", String(Math.round(rate)));
        }
        if (res.ok) marketplaceDraft.reset();
        else marketplaceDraft.invalidate();
        if (!res.ok)
          this.error = this.finalCheck && res.suspect !== undefined
            ? `The mods started, but stopped before their final check${res.suspect ? ` (most likely ${res.suspect})` : ""}.${res.rolledBack ? " The previous version is back." : ""}${res.rollbackError ? ` ${res.rollbackError}.` : ""}`
            : `${res.error}${res.rolledBack ? ". The previous version is back." : ""}`;
      } finally {
        this.progress = null;
        this.op = null;
        this.finalCheck = false;
        if (this.legacy?.present) this.legacy = await detectLegacy(this.dev!).catch(() => this.legacy);
        if (!this.status) await this.refresh().catch(() => {});
        this.screen = this.status?.installed ? "overview" : "install";
      }
    }));
  };

  /** Over the link: a UI reload of the running session (the goggles do it), then the health
   *  check, watched through the status. */
  private async reloadOverLink(): Promise<SessionResult> {
    const before = this.status?.session.info ?? "";
    await this.link!.reload();
    return this.reloaded(before);
  }

  /** After a UI reload over the link: tgd writes a new session line (a new UI pid); wait until
   *  that one passed its health check. The link itself stays (core.link is not restarted). */
  private async reloaded(before: string): Promise<SessionResult> {
    const end = Date.now() + 60_000;
    let s: TgdStatus | null = null;
    while (Date.now() < end && this.g) {
      await sleep(1000);
      s = await this.g.status().catch(() => null);
      if (s?.session.info && s.session.info !== before && isHealthy(s)) return { ok: true, status: s };
    }
    return { ok: !!s && isHealthy(s), status: s };
  }

  restart = () => this.guard("Restarting", () => this.watched("restart", "Restarting the mods",
    () => this.link && this.status?.session.running ? this.reloadOverLink() : this.withAdb((dev) => reloadSession(dev, this.session()))));

  stop = () => this.guard("Stopping", () => this.withAdb(async (dev) => {
    const r = await tgd(dev, "stop");
    if (!r.ok) throw new Error(r.error);
    this.status = await new AdbGoggles(dev).status();
  }));

  /** End a temporary install now, as a restart would: the stock UI is back and the version on
   *  /vendor (if any) is current again. */
  endTry = () => this.guard("Ending the try", () => this.withAdb(async (dev) => {
    const r = await tgd(dev, "leave-ram");
    if (!r.ok) throw new Error(r.error);
    marketplaceDraft.reset();
    this.status = await new AdbGoggles(dev).status();
  }));

  /** Change some settings of a mod. A change that is not live reloads the UI: over the link the
   *  goggles start that themselves, over ADB the session is reloaded from here. */
  setConfig = (mod: string, values: Record<string, string>) => this.guard("Saving", async () => {
    const before = this.status?.session.info ?? "";
    const r = await this.g!.setConfig(mod, values);
    if (!r.reload || !this.status?.session.running) return;
    await this.watched("save", "Applying the settings",
      () => this.link ? this.reloaded(before) : reloadSession(this.dev!, this.session()));
  }).then(() => { if (!this.error) this.flashSaved(mod); });

  /** A mod's data file (the background picture): the mod sees it at once, no restart. */
  setData = (mod: string, file: string, data: Uint8Array) => this.guard("Uploading", async () => {
    await this.g!.writeFile(dataPath(mod, file), data);
  }).then(() => { if (!this.error) this.flashSaved(mod); });

  /** Say "Saved" in the mod card's pill for a moment. The card swaps the text in place, so no
   *  layout changes; there is no "saving…" line that appears and moves the page. */
  private flashSaved(mod: string) {
    this.savedFor = mod;
    clearTimeout(this.savedTimer);
    this.savedTimer = setTimeout(() => { this.savedFor = null; }, 500);
  }

  removeData = (mod: string, file: string) => this.guard("Deleting", async () => {
    await this.g!.removeFile(dataPath(mod, file));
  });

  /** Enter the tinkerglass USB mode now (no power-on start needed; it lasts until the goggles
   *  restart). ADB ends with the switch; the goggles come back as the same USB device, which the
   *  browser already has access to, and the page reconnects over the control link by itself. */
  /** The ADB connection after the USB switch: a new one in the new mode (same device, so the
   *  browser's access carries over), the old one closed first. */
  private usbReconnect() {
    let cur: WebAdbDevice | null = this.dev;
    const expected = cur?.usb ?? this.usb ?? undefined;
    return async () => {
      await cur?.close().catch(() => {});
      cur = null;
      const c = await Promise.race([
        WebAdbDevice.connect(false, expected),
        sleep(10_000).then((): never => { throw new Error("no answer within 10 s"); }),
      ]);
      cur = c;
      this.log("ADB reconnected");
      return c;
    };
  }

  /** Let go of the ADB connection just before the switch drops it (no stray errors from a
   *  transport that is going away). */
  private usbRelease() {
    return async () => { await this.dev?.close().catch(() => {}); };
  }

  private adopt(d: WebAdbDevice) {
    this.dev = d;
    this.usb = d.usb;
    this.g = new AdbGoggles(d);
    this.noteSelinux(d);
  }

  /** Goggles that stayed enforcing: said once per connection, and in the firmware warning. */
  private noteSelinux(d: WebAdbDevice) {
    connection.enforcing = d.permissive ? null : stayedEnforcing(d.firmware);
    if (connection.enforcing) this.log(connection.enforcing);
  }

  switchUsb = () => this.guard("Switching USB", async () => {
    await this.withAdb(async (dev) => {
      const d = await enterUsbMode(dev, { ...this.session(), reconnect: this.usbReconnect(), release: this.usbRelease() });
      if (d !== dev) this.adopt(d as WebAdbDevice);
    });
    await this.refresh();
  });

  /** Start at power-on: plants or removes the boot trigger. Nothing restarts. */
  /** Turned off while an install's final check runs: remembered, and the install then ends with
   *  boot start off (it does not arm). Turning it on waits for the check. */
  private bootOffRequested = false;

  bootStart = (on: boolean): Promise<void> => {
    if (!on && this.finalCheck && this.busy) {
      this.bootOffRequested = true;
      if (this.status) this.status = { ...this.status, armed: false };
      return Promise.resolve();
    }
    return this.bootStartNow(on);
  };

  private bootStartNow = (on: boolean) => this.guard(on ? "Turning on start at power-on" : "Turning off start at power-on", async () => {
    // an install from before boot.rc was always installed: reinstall once, then arm
    if (on && !this.status?.boot_start_installed) {
      if (this.status?.mods?.some((mod) => mod.kind !== "core")) {
        this.screen = "install";
        throw new Error("preview and install the current mod set before enabling boot start");
      }
      await this.install(this.selection(), { ram: false });
      if (this.error) throw new Error(this.error);
    }
    await this.withAdb(async (dev) => {
      await setBootStart(dev, on);
      this.status = await new AdbGoggles(dev).status();
    });
  });

  /** The running session does it, asked over the link. The page loses USB and picks the
   *  goggles up again once they are back. */
  reboot = () => this.guard("Rebooting", async () => {
    await this.link!.power(false);
    this.log("the goggles are rebooting");
  });

  /** They stay off until the power button. */
  powerOff = () => this.guard("Switching off", async () => {
    await this.link!.power(true);
    this.log("the goggles are switching off");
  });

  /** Start the mods (they are stopped: no link). */
  start = () => this.guard("Starting", () => this.watched("restart", "Starting the mods",
    () => this.withAdb(async (dev) => {
      let d: Device = dev;
      if (this.usbStock) {
        d = await maybeEnterUsbMode(dev, { ...this.session(), reconnect: this.usbReconnect(), release: this.usbRelease() });
        if (d !== dev) this.adopt(d as WebAdbDevice);
      }
      return startSession(d, this.session());
    })));

  safeMode = (on: boolean) => this.guard(on ? "Pausing mods" : "Resuming mods", () => this.withAdb(async (dev) => {
    await setSafeMode(dev, on);
    if (!on) await this.watched("restart", "Starting the mods", () => startSession(dev, this.session()));
    else this.status = await new AdbGoggles(dev).status();
  }));

  remove = (purge: boolean) => this.guard("Uninstalling", () => this.withAdb(async (dev) => {
    await uninstall(dev, purge, this.log);
    marketplaceDraft.reset();
    this.status = await new AdbGoggles(dev).status();
    this.screen = "install";
  }));

  /** ADB for something only a root shell does (the log report, developer tools). */
  adb = <T>(fn: (dev: WebAdbDevice) => Promise<T>) => this.withAdb(fn);

  deviceLog = async (lines = 400) => (this.g ? this.g.log(lines) : "");

  /** Mods to preselect: what is installed, else the bundle's defaults. */
  selection(): string[] {
    const inst = (this.status?.mods ?? []).filter((m) => m.kind !== "core").map((m) => m.id);
    return inst.length ? inst : this.bundle ? defaultSelection(this.bundle) : [];
  }

  /** Let go of the USB connection, nothing else: no command goes to the goggles, the mods and
   *  every setting stay as they are. Other programs (adb, ./tg, eyepiece-pc) can use the goggles
   *  afterwards. A PC Display stream from this page ends with the connection. */
  disconnect = async () => {
    this.disconnected = true;
    clearInterval(this.healthTimer);
    this.healthTimer = undefined;
    this.healthFails = 0;
    this.lost = false;
    const link = this.link;
    this.link = null;
    this.g = null;
    await link?.close().catch(() => {});
    await this.dev?.close();
    this.dev = null;
    try { if (this.usb?.opened) await this.usb.close(); } catch { /* gone */ }
    this.usb = null;
    this.disconnected = true;
    this.error = null;
    this.status = null;
    this.fwAccepted = false;
    connection.connected = false;
    connection.enforcing = null;
    this.setFw(null);
    marketplaceDraft.reset();
    this.screen = "start";
  };
}

/** Other tabs of this site see the operation through the lock (Web Locks, per origin). */
const holdBusyLock = (fn: () => Promise<void>) =>
  typeof navigator !== "undefined" && navigator.locks ? navigator.locks.request(BUSY_LOCK, { mode: "shared" }, fn) : fn();

export const app = new App();
