// Windows per-interface WinUSB transport using koffi (no libusb, no build toolchain).
// Opens the lowest free tinkerglass link interface, found by its MS OS DeviceInterfaceGUID, leaving
// other interfaces (the other link interface, ADB, DJI bulk) untouched.
import { device } from "../../core/src/contract.ts";
import { LinkError, RECV_MAX, USB_CLASS, USB_LINK_PROTOCOL, USB_SUBCLASS, type Pipe } from "../../core/src/link.ts";

const DIGCF_PRESENT = 0x02;
const DIGCF_DEVICEINTERFACE = 0x10;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x01;
const FILE_SHARE_WRITE = 0x02;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const FILE_FLAG_OVERLAPPED = 0x40000000;
const USBD_PIPE_TYPE_BULK = 2;

/** Encode a Windows GUID string (`{xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx}`) to its 16-byte struct layout. */
export function parseGuid(guid: string): Uint8Array {
  const m = /^\{?([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\}?$/i.exec(guid.trim());
  if (!m) throw new Error(`invalid GUID: ${guid}`);
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, parseInt(m[1], 16), true);
  dv.setUint16(4, parseInt(m[2], 16), true);
  dv.setUint16(6, parseInt(m[3], 16), true);
  const tail = m[4] + m[5];
  for (let i = 0; i < 8; i++) out[8 + i] = parseInt(tail.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Whether a Windows device interface path belongs to the given USB VID/PID. */
export function matchesVidPid(path: string, vid: number, pid: number): boolean {
  const want = `vid_${vid.toString(16).padStart(4, "0")}&pid_${pid.toString(16).padStart(4, "0")}`;
  return path.toLowerCase().includes(want);
}

/** Minimal WinUSB backend surface (real DLLs via koffi on Windows, faked in unit tests). */
export interface WinUsbBackend {
  enumerate(guidBytes: Uint8Array): string[];
  open(path: string): WinUsbHandle | null;
}

export interface WinUsbHandle {
  descriptor(): { bInterfaceClass: number; bInterfaceSubClass: number; bInterfaceProtocol: number; bNumEndpoints: number } | null;
  pipes(count: number): { type: number; id: number; maxPacketSize: number }[];
  write(pipeId: number, data: Uint8Array): Promise<number>;
  read(pipeId: number, length: number): Promise<Uint8Array>;
  abort(pipeId: number): void;
  close(): void;
}

/** The interface number in a device path (`mi_NN`, hex), for the lowest-first order. */
const interfaceOf = (path: string) => parseInt(/mi_([0-9a-f]{2})/i.exec(path)?.[1] ?? "ff", 16);

/** Find and open the lowest free tinkerglass link interface of VID/PID. Returns null when none is
 *  present or available (both held by other programs). */
export function openWinUsbInterface(
  backend: WinUsbBackend,
  opts: { guid: string; vid: number; pid: number },
): Pipe | null {
  const paths = backend.enumerate(parseGuid(opts.guid)).filter((p) => matchesVidPid(p, opts.vid, opts.pid))
    .sort((a, b) => interfaceOf(a) - interfaceOf(b));
  for (const path of paths) {
    const h = backend.open(path);
    if (!h) continue;
    const desc = h.descriptor();
    if (!desc || desc.bInterfaceClass !== USB_CLASS || desc.bInterfaceSubClass !== USB_SUBCLASS || desc.bInterfaceProtocol !== USB_LINK_PROTOCOL) {
      h.close();
      continue;
    }
    const pipes = h.pipes(desc.bNumEndpoints);
    const epIn = pipes.find((p) => p.type === USBD_PIPE_TYPE_BULK && (p.id & 0x80) !== 0);
    const epOut = pipes.find((p) => p.type === USBD_PIPE_TYPE_BULK && (p.id & 0x80) === 0);
    if (!epIn || !epOut) { h.close(); continue; }
    return wrapHandle(h, epIn.id, epOut.id, epOut.maxPacketSize || 512);
  }
  return null;
}

function wrapHandle(h: WinUsbHandle, epIn: number, epOut: number, packetSize: number): Pipe {
  let closed = false;
  let inFlight = 0;
  let freed = false;
  let drained: (() => void) | null = null;
  // the handle is freed only once no native call still uses it, however long close waited
  const free = () => { if (!freed) { freed = true; try { h.close(); } catch { /* already gone */ } } };
  const done = () => {
    inFlight--;
    if (closed && inFlight === 0) { free(); drained?.(); }
  };
  // each write runs on a koffi worker of its own: one at a time, or a later frame can reach the
  // goggles first (the upload window sends several); a frame's zero-length packet goes with it
  let writes: Promise<unknown> = Promise.resolve();
  return {
    send(data: Uint8Array) {
      if (closed) return Promise.reject(new LinkError("USB write: closed"));
      inFlight++;
      // a write queued behind others may come after close(): it must not reach the handle then
      const write = (b: Uint8Array) => closed ? Promise.reject(new LinkError("USB write: closed")) : h.write(epOut, b);
      const sent = writes.then(async () => {
        await write(data);
        if (data.length % packetSize === 0) await write(new Uint8Array(0));
      }).finally(done);
      writes = sent.catch(() => {});
      return sent;
    },
    async recv() {
      if (closed) throw new LinkError("USB read: closed");
      inFlight++;
      try {
        return await h.read(epIn, RECV_MAX);
      } finally { done(); }
    },
    async close() {
      if (closed) return;
      closed = true;
      try { h.abort(epIn); h.abort(epOut); } catch { /* already gone */ }
      if (inFlight === 0) { free(); return; }
      await Promise.race([
        new Promise<void>((r) => { drained = r; }),
        new Promise<void>((r) => setTimeout(r, 300)),
      ]);
    },
  };
}

let cachedBackend: Promise<WinUsbBackend | null> | null = null;

async function loadKoffiBackend(): Promise<WinUsbBackend | null> {
  if (process.platform !== "win32") return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let koffi: any;
  try { koffi = (await import("koffi")).default; } catch { return null; }

  const setupapi = koffi.load("setupapi.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const winusb = koffi.load("winusb.dll");

  const SP_DEVICE_INTERFACE_DATA = koffi.struct("SP_DEVICE_INTERFACE_DATA", {
    cbSize: "uint32",
    InterfaceClassGuid: koffi.array("uint8", 16),
    Flags: "uint32",
    Reserved: "uintptr_t",
  });
  const USB_INTERFACE_DESCRIPTOR = koffi.struct("USB_INTERFACE_DESCRIPTOR", {
    bLength: "uint8",
    bDescriptorType: "uint8",
    bInterfaceNumber: "uint8",
    bAlternateSetting: "uint8",
    bNumEndpoints: "uint8",
    bInterfaceClass: "uint8",
    bInterfaceSubClass: "uint8",
    bInterfaceProtocol: "uint8",
    iInterface: "uint8",
  });
  const WINUSB_PIPE_INFORMATION = koffi.struct("WINUSB_PIPE_INFORMATION", {
    PipeType: "uint32",
    PipeId: "uint8",
    MaximumPacketSize: "uint16",
    Interval: "uint8",
  });

  const SetupDiGetClassDevsW = setupapi.func("void * __stdcall SetupDiGetClassDevsW(const uint8 *guid, const void *enumerator, void *hwnd, uint32 flags)");
  const SetupDiEnumDeviceInterfaces = setupapi.func("int __stdcall SetupDiEnumDeviceInterfaces(void *devInfo, void *devInfoData, const uint8 *guid, uint32 index, _Inout_ SP_DEVICE_INTERFACE_DATA *ifaceData)");
  const SetupDiGetDeviceInterfaceDetailW = setupapi.func("int __stdcall SetupDiGetDeviceInterfaceDetailW(void *devInfo, const SP_DEVICE_INTERFACE_DATA *ifaceData, void *detail, uint32 detailSize, _Out_ uint32 *reqSize, void *devInfoData)");
  const SetupDiDestroyDeviceInfoList = setupapi.func("int __stdcall SetupDiDestroyDeviceInfoList(void *devInfo)");

  const CreateFileW = kernel32.func("void * __stdcall CreateFileW(const char16 *name, uint32 access, uint32 share, void *sec, uint32 disp, uint32 flags, void *tmpl)");
  const CloseHandle = kernel32.func("int __stdcall CloseHandle(void *handle)");

  const WinUsb_Initialize = winusb.func("int __stdcall WinUsb_Initialize(void *devHandle, _Out_ void **ifaceHandle)");
  const WinUsb_Free = winusb.func("int __stdcall WinUsb_Free(void *ifaceHandle)");
  const WinUsb_QueryInterfaceSettings = winusb.func("int __stdcall WinUsb_QueryInterfaceSettings(void *ifaceHandle, uint8 alt, _Out_ USB_INTERFACE_DESCRIPTOR *desc)");
  const WinUsb_QueryPipe = winusb.func("int __stdcall WinUsb_QueryPipe(void *ifaceHandle, uint8 alt, uint8 pipeIndex, _Out_ WINUSB_PIPE_INFORMATION *info)");
  const WinUsb_WritePipe = winusb.func("int __stdcall WinUsb_WritePipe(void *ifaceHandle, uint8 pipeId, const uint8 *buf, uint32 len, _Out_ uint32 *written, void *overlapped)");
  const WinUsb_ReadPipe = winusb.func("int __stdcall WinUsb_ReadPipe(void *ifaceHandle, uint8 pipeId, _Out_ uint8 *buf, uint32 len, _Out_ uint32 *read, void *overlapped)");
  const WinUsb_AbortPipe = winusb.func("int __stdcall WinUsb_AbortPipe(void *ifaceHandle, uint8 pipeId)");

  const isInvalid = (h: unknown): boolean => {
    if (!h) return true;
    const addr = koffi.address(h) as bigint;
    return addr === 0n || addr === 0xffffffffn || addr === 0xffffffffffffffffn;
  };
  const ifaceDataSize = koffi.sizeof(SP_DEVICE_INTERFACE_DATA) as number;
  // setupapi.h packs SP_DEVICE_INTERFACE_DETAIL_DATA_W to 8 bytes on 64-bit, 1 byte (6) on 32-bit
  const detailCbSize = process.arch === "ia32" ? 6 : 8;

  return {
    enumerate(guidBytes: Uint8Array): string[] {
      const devInfo = SetupDiGetClassDevsW(guidBytes, null, null, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
      if (isInvalid(devInfo)) return [];
      const paths: string[] = [];
      try {
        for (let i = 0; ; i++) {
          const data = { cbSize: ifaceDataSize, InterfaceClassGuid: new Array(16).fill(0), Flags: 0, Reserved: 0 };
          if (!SetupDiEnumDeviceInterfaces(devInfo, null, guidBytes, i, data)) break;
          const req = [0];
          SetupDiGetDeviceInterfaceDetailW(devInfo, data, null, 0, req, null);
          if (req[0] <= 4) continue;
          const buf = Buffer.alloc(req[0]);
          buf.writeUInt32LE(detailCbSize, 0);
          if (!SetupDiGetDeviceInterfaceDetailW(devInfo, data, buf, buf.length, req, null)) continue;
          const path = buf.toString("utf16le", 4, req[0]).replace(/\0+$/, "");
          if (path) paths.push(path);
        }
      } finally {
        SetupDiDestroyDeviceInfoList(devInfo);
      }
      return paths;
    },
    open(path: string): WinUsbHandle | null {
      const fh = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, null, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED, null);
      if (isInvalid(fh)) return null;
      const whOut: unknown[] = [null];
      if (!WinUsb_Initialize(fh, whOut) || !whOut[0]) { CloseHandle(fh); return null; }
      const wh = whOut[0];
      return {
        descriptor() {
          const d = { bLength: 0, bDescriptorType: 0, bInterfaceNumber: 0, bAlternateSetting: 0, bNumEndpoints: 0, bInterfaceClass: 0, bInterfaceSubClass: 0, bInterfaceProtocol: 0, iInterface: 0 };
          return WinUsb_QueryInterfaceSettings(wh, 0, d) ? d : null;
        },
        pipes(count: number) {
          const out: { type: number; id: number; maxPacketSize: number }[] = [];
          for (let i = 0; i < count; i++) {
            const p = { PipeType: 0, PipeId: 0, MaximumPacketSize: 0, Interval: 0 };
            if (WinUsb_QueryPipe(wh, 0, i, p)) out.push({ type: p.PipeType, id: p.PipeId, maxPacketSize: p.MaximumPacketSize });
          }
          return out;
        },
        write(pipeId: number, data: Uint8Array) {
          return new Promise<number>((resolve, reject) => {
            const written = [0];
            WinUsb_WritePipe.async(wh, pipeId, data, data.length, written, null, (err: unknown, ok: number) => {
              if (err) reject(err);
              else if (!ok) reject(new LinkError(`USB write failed (Win32 error ${koffi.errno()})`));
              else resolve(written[0]);
            });
          });
        },
        read(pipeId: number, length: number) {
          return new Promise<Uint8Array>((resolve, reject) => {
            const buf = Buffer.allocUnsafe(length);
            const got = [0];
            WinUsb_ReadPipe.async(wh, pipeId, buf, length, got, null, (err: unknown, ok: number) => {
              if (err) reject(err);
              else if (!ok) reject(new LinkError(`USB read failed (Win32 error ${koffi.errno()})`));
              else resolve(new Uint8Array(buf.buffer, buf.byteOffset, got[0]));
            });
          });
        },
        abort(pipeId: number) { WinUsb_AbortPipe(wh, pipeId); },
        close() { WinUsb_Free(wh); CloseHandle(fh); },
      };
    },
  };
}

/** Open the goggles' lowest free link interface on Windows (null on other OSes or if absent/busy). */
export async function openWindowsLinkPipe(): Promise<Pipe | null> {
  cachedBackend ??= loadKoffiBackend();
  const backend = await cachedBackend;
  if (!backend) return null;
  return openWinUsbInterface(backend, {
    guid: device.usb.mode_guid,
    vid: device.usb.vid,
    pid: device.usb.pid,
  });
}
