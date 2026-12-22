/// <reference types="w3c-web-usb" />
// Enable root ADB over USB with DJI's own DUML command (ported from toolya's
// WebUSB client). Works with navigator.usb in the browser and with the `usb`
// package's WebUSB implementation in Node. Sends the firmware's known cmd_id
// only; the 0x60–0x6F scan of unknown commands needs allowScan (Developer mode).
import { detectPlatform, device as contract, firmwareInfo, targetPlatform, type FirmwareInfo, type BlackboxConfig } from "./contract.ts";
import { DUML_PORTS, enablePlan, parseHandshake, type DumlPort } from "./duml.ts";
import { makeUsbBlackboxLink, makeBlackboxServiceRunner, blackboxStatusExchange, type BlackboxLink } from "./blackbox.ts";
import { provisionBootAdb } from "./bootadb.ts";
import { sleep } from "./device.ts";

export interface EnableResult {
  alreadyEnabled: boolean;
  firmware: FirmwareInfo;
  deviceName?: string | null;
  cmdId?: number;
}

export interface EnableOpts {
  log: (s: string) => void;
  /** Pick the device (default: requestDevice with DJI's vendor id). */
  pick?: () => Promise<USBDevice>;
  /** Called before anything is sent to goggles that still need ADB enabled; return false to stop. */
  confirmEnable?: () => Promise<boolean>;
  /** Called after the handshake; return false to stop before enabling. */
  confirmFirmware: (fw: FirmwareInfo) => Promise<boolean>;
  allowScan?: boolean;
  /** how long the N3 gets to leave USB after its command gave no reply (tests) */
  switchMs?: number;
}

export class UsbClaimError extends Error {
  readonly reason?: string;
  constructor(reason?: string) {
    super(`could not claim the goggles' DUML USB interface${reason ? ` (${reason})` : ""} — on Windows Interface 4 needs WinUSB (Zadig), on Linux check the udev rule for 2ca3, or close other programs using the goggles (DJI Assistant 2 on a PC, DJI Fly on an Android phone)`);
    this.name = "UsbClaimError";
    this.reason = reason;
  }
}

type Pipe = { iface: number; epOut: number; epIn: number };

export function adbInterfacePresent(d: USBDevice): boolean {
  // a device that is not open yet has no active configuration, only the list
  for (const intf of d.configuration?.interfaces ?? d.configurations?.flatMap((c) => c.interfaces) ?? [])
    for (const alt of intf.alternates)
      if (alt.interfaceClass === 0xff && alt.interfaceSubclass === 0x42 && alt.interfaceProtocol === 0x01) return true;
  return false;
}

/** The DUML pipes to try. A port's interface number comes first, with the endpoints that interface
 * actually has: the endpoint numbers depend on the USB mode (stock and tinkerglass mode:
 * 0x04/0x85 on interface 4; DJI's ADB mode and older tinkerglass layouts differ). Then the
 * port's endpoint numbers wherever they are. */
export function resolvePipes(d: USBDevice, ports: DumlPort[]): Pipe[] {
  const pipes: Pipe[] = [];
  const add = (p: Pipe) => { if (!pipes.some((q) => q.iface === p.iface)) pipes.push(p); };
  const bulk = (alt: USBAlternateInterface, dir: USBDirection) => alt.endpoints.find((e) => e.direction === dir && e.type === "bulk")?.endpointNumber;
  for (const p of ports) {
    const intf = d.configuration?.interfaces.find((i) => i.interfaceNumber === p.iface);
    const alt = intf?.alternates[0];
    const o = alt && bulk(alt, "out"), i = alt && bulk(alt, "in");
    if (alt?.interfaceClass === 0xff && o !== undefined && i !== undefined) { add({ iface: p.iface, epOut: o, epIn: i }); continue; }
    let found: Pipe | undefined;
    outer: for (const x of d.configuration?.interfaces ?? [])
      for (const a of x.alternates) {
        const outs = a.endpoints.filter((e) => e.direction === "out").map((e) => e.endpointNumber);
        const ins = a.endpoints.filter((e) => e.direction === "in").map((e) => e.endpointNumber);
        if (outs.includes(p.epOut) && ins.includes(p.epIn)) { found = { iface: x.interfaceNumber, epOut: p.epOut, epIn: p.epIn }; break outer; }
      }
    add(found ?? { iface: p.iface, epOut: p.epOut, epIn: p.epIn });
  }
  return pipes;
}

async function handshake(d: USBDevice, pipe: Pipe, packets: Uint8Array[], initCount: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let done = false;
  let reading = true;
  const seen = () => new TextDecoder("latin1").decode(concat(chunks)).includes("</dji>");
  const reader = (async () => {
    while (reading) {
      try {
        const r = await d.transferIn(pipe.epIn, 1024);
        if (r.data?.byteLength) {
          chunks.push(new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength)));
          if (seen()) { done = true; reading = false; }
        }
      } catch { break; }
    }
  })();
  for (let i = 0; i < packets.length && !done; i++) {
    try { await d.transferOut(pipe.epOut, packets[i] as BufferSource); } catch { break; }
    await sleep(i < initCount ? 50 : 60);
  }
  for (let i = 0; i < 20 && !done; i++) await sleep(50);
  reading = false;
  void reader;
  return concat(chunks);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Send packets until the device disconnects (= switched to ADB). */
async function sendUntilGone(usb: USB, d: USBDevice, pipe: Pipe, pkts: Uint8Array[], waitMs: number): Promise<number | null> {
  let gone = false;
  const onDisc = (e: USBConnectionEvent) => { if (e.device === d) gone = true; };
  usb.addEventListener("disconnect", onDisc);
  try {
    await sleep(200);
    for (const pkt of pkts) {
      try { await d.transferOut(pipe.epOut, pkt as BufferSource); } catch { return pkt[10]; }
      const end = Date.now() + (pkts.length === 1 ? waitMs : 200);
      while (!gone && Date.now() < end) await sleep(100);
      if (gone) return pkt[10];
    }
    return null;
  } finally {
    usb.removeEventListener("disconnect", onDisc);
  }
}

/** Run the N3's allowed ADB command over dji_blackbox; returns its cmd_id once it ran. */
async function enableOverBlackbox(usb: USB, d: USBDevice, pipe: Pipe, cfg: BlackboxConfig, log: (s: string) => void, switchMs = 15000): Promise<number> {
  const link = makeUsbBlackboxLink(d as unknown as Parameters<typeof makeUsbBlackboxLink>[0], pipe.epOut, pipe.epIn);
  const opts = { timeoutMs: 8000, retries: 8, busyDelayMs: 400 };
  // a fresh unit has no tg-adb.sh: the allowed command would run nothing
  await provisionBootAdb(makeBlackboxServiceRunner(cfg, link, opts), (cmd) => blackboxStatusExchange(cfg, link, cmd, opts), log);

  log(`enabling ADB (dji_blackbox 0x${cfg.cmd_set.toString(16)}/0x${cfg.cmd_id.toString(16)})…`);
  const before = await usb.getDevices().catch((): USBDevice[] => []), listed = before.includes(d);
  const had = new Set(before.filter(adbInterfacePresent));   // other goggles already in ADB mode
  let gone = false;
  const onDisc = (e: USBConnectionEvent) => { if (e.device === d) gone = true; };
  usb.addEventListener("disconnect", onDisc);
  try {
    // One shot, no resend: each execution re-runs the USB switch, and two overlapping runs
    // can leave the gadget half-reconfigured.
    let st: number | null;
    try {
      st = await blackboxStatusExchange(cfg, link, cfg.adb_command, { timeoutMs: 12000, retries: 0 });
    } catch (e) {
      throw new Error(`could not send the N3 ADB command over USB: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (st === null || st === 0x00 || st === 0xe8) {
      // The switch usually cuts the reply off, and a status only says that the script ended. The
      // event can trail the failed read, and goggles that just started switch seconds later
      // (fw 0900: not within 2 s), so look for ADB too.
      const switched = async () => {
        const now = await usb.getDevices().catch(() => null);
        // the `usb` package sends no event for a device that a list already missed
        return gone || (now !== null && ((listed && !now.includes(d)) || now.some((x) => x !== d && !had.has(x) && x.vendorId === contract.usb.vid && adbInterfacePresent(x))));
      };
      for (const end = Date.now() + switchMs; !gone && Date.now() < end;) { if (await switched()) gone = true; else await sleep(100); }
      if (!gone) throw new Error(st === null
        ? "the goggles did not switch to ADB: no reply from the command and no USB disconnect; try again"
        : `the goggles ran the ADB script (status 0x${st.toString(16)}) but stayed in their normal USB mode; turn them off and on, then connect again`);
      log("the goggles left USB to switch to ADB");
    } else if (st === 0xd7) {
      throw new Error("the dji_blackbox exporter was busy; wait a few seconds and try again");
    } else {
      throw new Error(`the goggles did not run the ADB command (status 0x${st.toString(16)}${st === 0xe0 ? ", no handler" : ""})`);
    }
    return cfg.cmd_id;
  } finally {
    usb.removeEventListener("disconnect", onDisc);
  }
}

export async function enableAdb(usb: USB, opts: EnableOpts): Promise<EnableResult> {
  const { log } = opts;
  const d = opts.pick ? await opts.pick() : await usb.requestDevice({ filters: [{ vendorId: contract.usb.vid }] });
  log(`opening ${d.productName || "goggles"}…`);
  await d.open();
  if (d.configuration === null) await d.selectConfiguration(1);
  if (adbInterfacePresent(d)) {
    try { await d.close(); } catch { /* ignore */ }
    log("ADB is already enabled");
    return { alreadyEnabled: true, firmware: firmwareInfo(null), deviceName: d.productName };
  }

  if (opts.confirmEnable && !(await opts.confirmEnable())) {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error("stopped before enabling ADB");
  }

  const probe = enablePlan(0, []);
  let live: Pipe | undefined;
  let fwVersion: string | undefined;
  let hsDevice: string | undefined;
  let claimed = 0;
  let claimErr: string | undefined;
  for (const pipe of resolvePipes(d, probe.ports)) {
    try { await d.claimInterface(pipe.iface); } catch (e) {
      claimErr ??= e instanceof Error ? e.message : String(e);
      continue;
    }
    claimed++;
    log("handshake…");
    const hs = parseHandshake(await handshake(d, pipe, probe.handshake, probe.initCount));
    fwVersion ??= hs.firmware;
    hsDevice ??= hs.device;
    if (hs.ok) { live = pipe; break; }
    try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
  }
  if (!live) {
    try { await d.close(); } catch { /* ignore */ }
    if (claimed === 0) throw new UsbClaimError(claimErr);
    throw new Error("the goggles did not answer on any DUML interface — check the cable and that they are switched on");
  }
  const platform = detectPlatform(hsDevice) ?? targetPlatform();
  const fw = firmwareInfo(fwVersion ?? null, platform);
  log(`firmware ${fw.version ?? "unknown"} on ${fw.platform} (${fw.status})`);
  if (!(await opts.confirmFirmware(fw))) {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error("stopped before enabling ADB");
  }

  // goggles without a WMS cmd_id get ADB over dji_blackbox, where the contract has it (Goggles N3)
  let cmdId: number | null;
  if (fw.blackbox) {
    try {
      cmdId = await enableOverBlackbox(usb, d, live, fw.blackbox, log, opts.switchMs);
    } catch (e) {
      try { await d.close(); } catch { /* ignore */ }
      throw e;
    }
  } else {
    if (fw.adbCmdId === null) {
      try { await d.close(); } catch { /* ignore */ }
      throw new Error(`enabling ADB over DUML is not supported on ${fw.platform}`);
    }
    const plan = enablePlan(fw.adbCmdId, opts.allowScan ? fw.scanCmdIds : []);
    log(`enabling ADB (cmd_id 0x${fw.adbCmdId.toString(16)})…`);
    cmdId = await sendUntilGone(usb, d, live, [plan.enable], 5000);
    if (cmdId === null && opts.allowScan && plan.candidates.length) {
      log("no switch; scanning other cmd_ids (Developer mode)…");
      cmdId = await sendUntilGone(usb, d, live, plan.candidates, 0);
    }
  }
  try { await d.close(); } catch { /* re-enumerating */ }
  if (cmdId === null) throw new Error("the goggles did not switch to ADB");
  log(`ADB enabled (cmd_id 0x${cmdId.toString(16)}); the goggles reconnect in about 5 s`);
  return { alreadyEnabled: false, firmware: fw, deviceName: d.productName, cmdId };
}

export interface DumlLinkHandle {
  link: BlackboxLink;
  /** release the DUML interface; close the device only when this handle opened it */
  close(): Promise<void>;
}

/** Claim a DUML interface on an already opened/configured USBDevice and return a blackbox-service link.
 *  The device stays open (the caller owns it, e.g. WebUSB while ADB is also connected). */
export async function blackboxLinkOn(d: USBDevice, log: (s: string) => void = () => {}): Promise<DumlLinkHandle> {
  let claimErr: string | undefined;
  for (const pipe of resolvePipes(d, DUML_PORTS)) {
    try { await d.claimInterface(pipe.iface); } catch (e) {
      claimErr ??= e instanceof Error ? e.message : String(e);
      continue;
    }
    log(`DUML service interface ${pipe.iface} (${pipe.epOut.toString(16)}/${pipe.epIn.toString(16)})`);
    return {
      link: makeUsbBlackboxLink(d as unknown as Parameters<typeof makeUsbBlackboxLink>[0], pipe.epOut, pipe.epIn),
      close: async () => { try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ } },
    };
  }
  throw new UsbClaimError(claimErr);
}

/** Open the goggles' USB device (WebUSB: navigator.usb or the Node `usb` package), configure it,
 *  claim a DUML interface and return a blackbox-service link; close() releases and closes. */
export async function openBlackboxLink(usb: USB, opts: { pick?: () => Promise<USBDevice>; log?: (s: string) => void } = {}): Promise<DumlLinkHandle> {
  const d = opts.pick ? await opts.pick() : await usb.requestDevice({ filters: [{ vendorId: contract.usb.vid }] });
  await d.open();
  if (d.configuration === null) await d.selectConfiguration(1);
  try {
    const h = await blackboxLinkOn(d, opts.log);
    return { link: h.link, close: async () => { await h.close(); try { await d.close(); } catch { /* ignore */ } } };
  } catch (e) {
    try { await d.close(); } catch { /* ignore */ }
    throw e;
  }
}
