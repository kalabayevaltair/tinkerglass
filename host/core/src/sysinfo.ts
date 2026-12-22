// Memory and storage of the goggles: /proc/meminfo and the mounts' space, read through the control
// protocol (goggles.ts); `df` text (parseDf) only for made-up states.

export interface Memory {
  totalKb: number;
  /** what new programs can get without swapping (MemAvailable; free + cached on old kernels) */
  availableKb: number;
  swapTotalKb: number;
  swapFreeKb: number;
}

export interface Disk {
  /** device, e.g. /dev/block/mmcblk0p22 */
  device: string;
  mount: string;
  totalKb: number;
  usedKb: number;
  freeKb: number;
}

export interface SystemInfo {
  memory: Memory | null;
  disks: Disk[];
}

const MARK = "@@df";

export function parseMeminfo(text: string): Memory | null {
  const kb: Record<string, number> = {};
  for (const m of text.matchAll(/^(\w+):\s+(\d+)\s*kB/gm)) kb[m[1]] = Number(m[2]);
  if (!kb.MemTotal) return null;
  return {
    totalKb: kb.MemTotal,
    availableKb: kb.MemAvailable ?? (kb.MemFree ?? 0) + (kb.Cached ?? 0) + (kb.Buffers ?? 0),
    swapTotalKb: kb.SwapTotal ?? 0,
    swapFreeKb: kb.SwapFree ?? 0,
  };
}

const UNIT: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

/** toybox `df`: Filesystem, 1K-blocks (or 512-blocks, 1M-blocks …), Used, Available, Use%,
 * Mounted on. A long device name may sit on a line of its own. Lines that do not parse are
 * skipped. */
export function parseDf(text: string): Disk[] {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  let factor = 1;
  const head = lines[0]?.match(/(\d+)([KMG])?-blocks/i);
  if (head) factor = Number(head[1]) * (head[2] ? UNIT[head[2].toUpperCase()] : 1) / 1024;   // block size in KB
  const out: Disk[] = [];
  for (let i = 0; i < lines.length; i++) {
    let t = lines[i].split(/\s+/);
    if (t.length === 1 && i + 1 < lines.length) t = [...t, ...lines[++i].split(/\s+/)];
    if (t.length < 6 || !/^\d+$/.test(t[1]) || !/^\d+$/.test(t[2]) || !/^\d+$/.test(t[3])) continue;
    out.push({
      device: t[0], mount: t.slice(5).join(" "),
      totalKb: Number(t[1]) * factor, usedKb: Number(t[2]) * factor, freeKb: Number(t[3]) * factor,
    });
  }
  return out;
}

/** The mounts worth showing: real storage (block devices, the sdcard's fuse), not tmpfs, the
 * cgroups or loop devices; a device mounted at several places (bind mounts) once, at the
 * shortest path. Known partitions first. */
export function storageDisks(disks: Disk[]): Disk[] {
  const order = ["/data", "/cache", "/vendor", "/system", "/blackbox", "/mnt/media", "/storage"];
  const rank = (m: string) => { const i = order.findIndex((p) => m === p || m.startsWith(`${p}/`)); return i < 0 ? order.length : i; };
  const real = disks.filter((d) => d.totalKb > 0 && (/^\/dev\/block\/(?!loop|ram|zram)/.test(d.device) || d.device === "/dev/fuse" || /^\/dev\/mapper\//.test(d.device)));
  const best = new Map<string, Disk>();
  for (const d of real) {
    const key = `${d.device}\t${d.totalKb}`;
    const old = best.get(key);
    if (!old || d.mount.length < old.mount.length) best.set(key, d);
  }
  return [...best.values()].sort((a, b) => rank(a.mount) - rank(b.mount) || a.mount.localeCompare(b.mount));
}

/** The removable SD card (vold mounts it at /mnt/media_rw/sdcard0, its block device is
 * /dev/block/vold/sdcard0), or null when there is none. */
export function sdCard(disks: Disk[]): Disk | null {
  return disks.find((d) => /^\/dev\/block\/vold\/sdcard/.test(d.device) || /^\/mnt\/media_rw\/sdcard/.test(d.mount)) ?? null;
}

export function parseSystemInfo(out: string): SystemInfo {
  const at = out.indexOf(MARK);
  const mem = at < 0 ? out : out.slice(0, at);
  return { memory: parseMeminfo(mem), disks: storageDisks(at < 0 ? [] : parseDf(out.slice(at + MARK.length))) };
}

/** "1.2 GB", "340 MB" from kilobytes */
export function formatKb(kb: number): string {
  const mb = kb / 1024;
  if (mb >= 1024 * 100) return `${Math.round(mb / 1024)} GB`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}
