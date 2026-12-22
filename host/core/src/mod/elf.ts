// Minimal ELF64 reader for mod compatibility checks: architecture, dynamic dependencies,
// text relocations, exported symbols and their data. Pure (Uint8Array), so it runs in Node and
// the browser without readelf or the NDK.

export const EM_AARCH64 = 183;
export const ET_EXEC = 2;
export const ET_DYN = 3;
/** Shared libraries a tinkerglass module or program may depend on (same as the build check). */
export const ALLOWED_NEEDED = new Set(["libc.so", "libdl.so", "libm.so", "liblog.so"]);

const SHT_STRTAB = 3;
const SHT_DYNAMIC = 6;
const SHT_NOBITS = 8;
const SHT_DYNSYM = 11;
const SHN_UNDEF = 0;

interface Section {
  type: number;
  flags: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
  entsize: number;
}

interface Symbol {
  value: number;
  size: number;
  section: number;
}

export interface ElfInfo {
  machine: number;
  type: number;
  needed: string[];
  textrel: boolean;
  exports: Set<string>;
  /** Raw bytes of a defined exported symbol, e.g. tg_mod_id or tg_mod_sdk_major. */
  symbolData(name: string): Uint8Array | undefined;
  /** NUL-terminated UTF-8 string of an exported symbol. */
  symbolString(name: string): string | undefined;
  /** Little-endian int32 value of an exported symbol. */
  symbolInt32(name: string): number | undefined;
}

export function inspectElf(data: Uint8Array): ElfInfo {
  const fail = (msg: string): never => { throw new Error(msg); };
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 64) fail("file is too short for an ELF header");
  if (data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46) fail("bad ELF magic");
  if (data[4] !== 2) fail("not a 64-bit ELF file");
  if (data[5] !== 1) fail("not a little-endian ELF file");
  if (data[6] !== 1) fail("unsupported ELF version");

  const u16 = (off: number) => {
    if (off < 0 || off + 2 > data.length) fail("truncated ELF file");
    return view.getUint16(off, true);
  };
  const u32 = (off: number) => {
    if (off < 0 || off + 4 > data.length) fail("truncated ELF file");
    return view.getUint32(off, true);
  };
  const u64 = (off: number) => {
    if (off < 0 || off + 8 > data.length) fail("truncated ELF file");
    const n = view.getBigUint64(off, true);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail("ELF offset is too large");
    return Number(n);
  };

  const type = u16(16);
  const machine = u16(18);
  const shoff = u64(40);
  const shentsize = u16(58);
  const shnum = u16(60);
  if (!shnum) fail("ELF has no section table");
  if (shentsize < 64) fail("bad ELF section header size");
  if (shoff + shentsize * shnum > data.length) fail("truncated ELF section table");

  const sections: Section[] = [];
  for (let i = 0; i < shnum; i++) {
    const b = shoff + i * shentsize;
    sections.push({
      type: u32(b + 4),
      flags: u64(b + 8),
      addr: u64(b + 16),
      offset: u64(b + 24),
      size: u64(b + 32),
      link: u32(b + 40),
      entsize: u64(b + 56),
    });
  }

  const sectionBytes = (index: number): Uint8Array => {
    const s = sections[index];
    if (!s || s.type === SHT_NOBITS) return new Uint8Array(0);
    if (s.offset + s.size > data.length) fail("truncated ELF section");
    return data.subarray(s.offset, s.offset + s.size);
  };
  const cstr = (strtab: Uint8Array, off: number): string => {
    if (off < 0 || off >= strtab.length) fail("bad ELF string table offset");
    let end = off;
    while (end < strtab.length && strtab[end] !== 0) end++;
    return new TextDecoder().decode(strtab.subarray(off, end));
  };

  const needed: string[] = [];
  let textrel = false;
  for (const s of sections) {
    if (s.type !== SHT_DYNAMIC) continue;
    const strsec = sections[s.link];
    if (!strsec || strsec.type !== SHT_STRTAB) fail("ELF dynamic section has no string table");
    const strtab = sectionBytes(s.link);
    const bytes = sectionBytes(sections.indexOf(s));
    const step = s.entsize || 16;
    if (step < 16) fail("bad ELF dynamic entry size");
    for (let off = 0; off + 16 <= bytes.length; off += step) {
      const tag = new DataView(bytes.buffer, bytes.byteOffset + off, 8).getBigUint64(0, true);
      const val = new DataView(bytes.buffer, bytes.byteOffset + off + 8, 8).getBigUint64(0, true);
      if (tag === 0n) break;
      if (tag === 1n) needed.push(cstr(strtab, Number(val)));                         // DT_NEEDED
      else if (tag === 22n) textrel = true;                                           // DT_TEXTREL
      else if (tag === 30n && (val & 4n) !== 0n) textrel = true;                      // DT_FLAGS & DF_TEXTREL
    }
  }

  const exports = new Set<string>();
  const symbols = new Map<string, Symbol>();
  for (const s of sections) {
    if (s.type !== SHT_DYNSYM) continue;
    const strsec = sections[s.link];
    if (!strsec || strsec.type !== SHT_STRTAB) fail("ELF symbol table has no string table");
    const strtab = sectionBytes(s.link);
    const bytes = sectionBytes(sections.indexOf(s));
    const step = s.entsize || 24;
    if (step < 24) fail("bad ELF symbol entry size");
    for (let off = 0; off + 24 <= bytes.length; off += step) {
      const sv = new DataView(bytes.buffer, bytes.byteOffset + off, 24);
      const nameOff = sv.getUint32(0, true);
      const info = sv.getUint8(4);
      const section = sv.getUint16(6, true);
      const value = Number(sv.getBigUint64(8, true));
      const size = Number(sv.getBigUint64(16, true));
      if (section === SHN_UNDEF || nameOff === 0) continue;
      const binding = info >> 4;
      if (binding === 0) continue;             // LOCAL
      const name = cstr(strtab, nameOff);
      if (!name || exports.has(name)) continue;
      exports.add(name);
      symbols.set(name, { value, size, section });
    }
  }

  const symbolData = (name: string): Uint8Array | undefined => {
    const sym = symbols.get(name);
    if (!sym) return undefined;
    const s = sections[sym.section];
    if (!s || s.type === SHT_NOBITS || !s.size || !s.addr) return undefined;
    if (sym.value < s.addr || sym.value > s.addr + s.size) return undefined;
    const available = s.addr + s.size - sym.value;
    const size = Math.min(sym.size, available);
    const off = s.offset + (sym.value - s.addr);
    if (off + size > data.length) fail("symbol data is outside the ELF file");
    return data.subarray(off, off + size);
  };

  return {
    machine,
    type,
    needed,
    textrel,
    exports,
    symbolData,
    symbolString(name) {
      const bytes = symbolData(name);
      if (!bytes) return undefined;
      let end = bytes.length;
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) { end = i; break; }
      return new TextDecoder().decode(bytes.subarray(0, end));
    },
    symbolInt32(name) {
      const bytes = symbolData(name);
      if (!bytes || bytes.length < 4) return undefined;
      return new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true);
    },
  };
}

export const isElf = (data: Uint8Array): boolean =>
  data.length >= 4 && data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46;
