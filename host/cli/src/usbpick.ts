// Which DJI USB device a command acts on.
import { device } from "../../core/src/contract.ts";

/** adb's name for a USB port, `usb:<bus>-<port>[.<port>…]`. The `usb` package's WebUSB device
 *  keeps the libusb device, which knows the port, in a field its types hide. */
function portPath(d: USBDevice): string | null {
  const raw = (d as unknown as { device?: { busNumber?: number; portNumbers?: number[] } }).device;
  return raw?.busNumber !== undefined && raw.portNumbers?.length ? `usb:${raw.busNumber}-${raw.portNumbers.join(".")}` : null;
}

/** The goggles `serial` names (a USB serial number or a usb:<bus>-<port> path), or the only ones
 *  attached; undefined when no DJI device is there and none was named. Never guesses: two
 *  goggles can even report the same placeholder serial. */
export function pickGoggles(devs: USBDevice[], serial?: string): USBDevice | undefined {
  const dji = devs.filter((x) => x.vendorId === device.usb.vid);
  const named = !serial ? dji
    : serial.startsWith("usb:") ? dji.filter((x) => portPath(x) === serial)
    : dji.filter((x) => x.serialNumber === serial);
  if (serial && !named.length) throw new Error(`no DJI USB device matches ${serial}`);
  // a drone or a controller may be attached as well
  const goggles = named.filter((x) => /goggle/i.test(x.productName ?? ""));
  const pool = goggles.length ? goggles : named;
  if (pool.length > 1) {
    const names = pool.map((x) => `${x.productName} (serial ${x.serialNumber}${portPath(x) ? `, ${portPath(x)}` : ""})`).join("; ");
    throw new Error(`several DJI devices match (${names}); --serial must name exactly one (a usb:<bus>-<port> path does)`);
  }
  return pool[0];
}
