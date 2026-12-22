// CLI control link over USB, on the lowest free link interface (as every host).
// Uses koffi + WinUSB on Windows (per-interface, avoiding libusb's whole-device open) and
// node-usb's WebUSB layer on Linux/macOS. Any failure returns null so the caller falls back to ADB.
import { device } from "../../core/src/contract.ts";
import { ControlLink, Role, connectLink, hasLink } from "../../core/src/link.ts";
import { LinkGoggles } from "../../core/src/goggles.ts";
import type { Reconnect } from "../../core/src/install.ts";
import { openWindowsLinkPipe } from "./winusb-pipe.ts";

const HELLO_CLOSE_MS = 1500;

/** Open a link interface of the goggles over USB and complete Hello. Returns null when the goggles
 *  are absent, not in tinkerglass USB mode, both link interfaces are held by other programs, or the
 *  protocol version does not match (caller falls back to ADB with its own server). */
export async function connectCliUsb(client: string): Promise<ControlLink | null> {
  if (process.platform === "win32") {
    const pipe = await openWindowsLinkPipe().catch(() => null);
    if (!pipe) return null;
    const link = new ControlLink(pipe);
    try {
      await link.hello(Role.CLI, client);
      return link;
    } catch {
      await Promise.race([pipe.close().catch(() => {}), new Promise((r) => setTimeout(r, HELLO_CLOSE_MS))]);
      return null;
    }
  }

  let WebUSB: new (opts: { allowAllDevices: boolean }) => { getDevices(): Promise<USBDevice[]> };
  try {
    ({ WebUSB } = await import("usb") as typeof import("usb"));
  } catch {
    return null;
  }
  const webusb = new WebUSB({ allowAllDevices: true });
  let dev: USBDevice | undefined;
  try {
    dev = (await webusb.getDevices())
      .find((d) => d.vendorId === device.usb.vid && d.productId === device.usb.pid && hasLink(d));   // not a Goggles N3 next to them
  } catch {
    return null;
  }
  if (!dev) return null;
  try {
    return await connectLink(dev, Role.CLI, client);
  } catch {
    try { if (dev.opened) await dev.close(); } catch { /* ignore */ }
    return null;
  }
}

export interface FallbackDeps {
  tryUsb: () => Promise<LinkGoggles | null>;
  connectAdb: () => Promise<LinkGoggles>;
  forceAdb?: boolean;
  /** Brief retries for USB after a session switch / handover on the same USB interface. */
  usbRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** A per-boot identity the goggles report through either transport. */
async function bootId(g: LinkGoggles): Promise<string | null> {
  try {
    const b = await g.readFile("/proc/sys/kernel/random/boot_id", 64);
    return b ? new TextDecoder().decode(b).trim() || null : null;
  } catch {
    return null;
  }
}

/** Connect via a USB link interface when allowed, falling back to ADB (same rule as the web app).
 *  Returns the link and a `reconnect` function that follows the same rule (ADB at once after a
 *  stop this host made), refusing a different goggles than the one connected at the start. */
export async function openCliGoggles(deps: FallbackDeps): Promise<{ g: LinkGoggles; reconnect: Reconnect }> {
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const openOnce = async (retries: number, adb = !!deps.forceAdb): Promise<LinkGoggles> => {
    if (!adb) {
      for (let i = 0; i <= retries; i++) {
        const usb = await deps.tryUsb();
        if (usb) return usb;
        if (i < retries) await sleep(1000);
      }
    }
    return deps.connectAdb();
  };
  const g = await openOnce(0);
  const id = await bootId(g);
  const reconnect: Reconnect = async (o) => {
    const n = await openOnce(g.via === "usb" ? (deps.usbRetries ?? 3) : 0, !!deps.forceAdb || !!o?.ended);
    if (id) {
      const nid = await bootId(n);
      if (nid !== id) {
        await n.link.close().catch(() => {});
        throw new Error("the goggles that answered after the reconnect are not the ones connected at the start");
      }
    }
    return n;
  };
  return { g, reconnect };
}
