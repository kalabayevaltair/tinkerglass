import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";
import manifest from "../mod.json" with { type: "json" };
import contract from "../contract.json" with { type: "json" };

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "../src");
const SDK = resolve(HERE, "../../../device/sdk");
const GEN = resolve(HERE, "../gen");
const TMP = tmpDir("network-");
const BIN = join(TMP, "wifi_driver");
// the holder is found by its comm, the program's name
const CLI = join(TMP, "network");

before(() => {
  const flags = ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-DTG_WIFI_HOST_TEST", "-I", SDK, "-I", GEN, "-I", SRC];
  const units = readdirSync(SRC).filter((f) => f.endsWith(".c")).map((f) => join(SRC, f));
  execFileSync("cc", [...flags, "-o", BIN, ...units.filter((f) => !f.endsWith("net_main.c")), join(HERE, "wifi_driver.c")]);
  execFileSync("cc", [...flags, "-o", CLI, ...units]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

/** An entry in the fake /proc; start is field 22 of stat. */
interface Proc { comm: string; start: number; conf?: boolean; state?: "S" | "Z" }

interface Env { root: string; run: string; log: string; conf: string }

let seq = 0;
function fakeRoot(opts: { iface?: boolean; conf?: string; procs?: Record<string, string | Proc>; pidfiles?: Record<string, string>; boardIni?: boolean } = {}): Env {
  const root = join(TMP, `r${seq++}`);
  const run = join(root, "run");
  mkdirSync(run, { recursive: true });
  if (opts.iface !== false) mkdirSync(join(root, "sys/class/net/wlan0/phy80211"), { recursive: true });
  mkdirSync(join(root, "sys/class/net/rndis0"), { recursive: true });
  mkdirSync(join(root, "vendor/firmware"), { recursive: true });
  mkdirSync(join(root, "dry"), { recursive: true });
  writeFileSync(join(root, "dry/hostapd_cli"), "state=ENABLED\n");
  writeFileSync(join(root, "dry/wpa_cli"), "wpa_state=COMPLETED\n");
  writeFileSync(join(root, "vendor/firmware/wifi_board_ww.ini"), "world\n");
  mkdirSync(join(root, "data/misc/wifi"), { recursive: true });
  if (opts.boardIni) {
    writeFileSync(join(root, "data/misc/wifi/wifi_board_config.ini"), "dji\n");
  }
  for (const [pid, p] of Object.entries(opts.procs ?? {})) {
    const proc: Proc = typeof p === "string" ? { comm: p, start: 4242 } : p;
    mkdirSync(join(root, "proc", pid), { recursive: true });
    writeFileSync(join(root, "proc", pid, "comm"), proc.comm + "\n");
    // comm in parentheses may hold spaces and parentheses: fields after the last ")" count
    const rest = Array.from({ length: 18 }, (_, i) => (i === 17 ? String(proc.start) : "0")).join(" ");
    writeFileSync(join(root, "proc", pid, "stat"), `${pid} (${proc.comm} (x) y) ${proc.state ?? "S"} 1 ${rest}\n`);
    const args = proc.conf ? ["-B", join(run, `${proc.comm}.conf`)] : ["-B", "/data/misc/wifi/other.conf"];
    writeFileSync(join(root, "proc", pid, "cmdline"), [`/system/bin/${proc.comm}`, ...args].join("\0") + "\0");
  }
  for (const [name, pid] of Object.entries(opts.pidfiles ?? {})) writeFileSync(join(run, name), pid + "\n");
  const conf = join(root, "network.conf");
  if (opts.conf !== undefined) writeFileSync(conf, opts.conf);
  return { root, run, log: join(root, "commands.log"), conf };
}

const envOf = (e: Env) => ({ PATH: process.env.PATH, TG_WIFI_ROOT: e.root, TG_RUN_DIR: e.run, TG_WIFI_DRY_RUN: e.log, TG_CONFIG_FILE: e.conf });

function drive(e: Env, ...args: string[]): string[] {
  return driveEnv(e, {}, ...args);
}

function driveEnv(e: Env, env: Record<string, string>, ...args: string[]): string[] {
  const r = spawnSync(BIN, args, { env: { ...envOf(e), ...env }, timeout: 20000 });
  assert.equal(r.status, 0, r.stderr.toString());
  return r.stdout.toString().trim().split("\n");
}

const statModeOf = (p: string) => statSync(p).mode & 0o777;
const commands = (e: Env) => (existsSync(e.log) ? readFileSync(e.log, "utf8").replaceAll(e.root, "<root>").trim().split("\n") : []);
const file = (e: Env, name: string) => readFileSync(join(e.run, name), "utf8");

test("config: defaults (mod.json's) without a file; valid values; bad ones fall back; first duplicate wins", () => {
  const d = Object.fromEntries(Object.entries(manifest.config).map(([k, f]) => [k, f.default]));
  const defaults = `mode=${d.mode} ssid=${d.ap_ssid} psk=${d.ap_psk} channel=${d.channel_5g} band=${d.band} country=${d.country}`;
  assert.deepEqual([d.mode, d.hotspot_5g, d.channel, d.channel_5g, d.band, d.country], ["hotspot", true, 6, "36", "both", contract.wifi.fallback_country]);
  assert.deepEqual(drive(fakeRoot(), "config"), [defaults]);
  const e = fakeRoot({ conf: "mode=join\nssid=My Home\npsk=\nchannel=20\nssid=other\nband=5low\ncountry=DE\n" });
  assert.deepEqual(drive(e, "config"), ["mode=join ssid=My Home psk= channel=13 band=5low country=DE"]);
  const f = fakeRoot({ conf: "mode=bogus\nchannel=x\nmode=ap\r\nband=5.8\ncountry=de\n" });
  assert.deepEqual(drive(f, "config"), [defaults.replace(/country=US$/, "country=")]);
});

test("config: older values still read: mode off and ap are the hotspot, band auto is both", () => {
  const read = (conf: string) => drive(fakeRoot({ conf }), "config")[0];
  assert.match(read("mode=off\nband=auto\n"), /^mode=hotspot .* band=both /);
  assert.match(read("mode=join\nband=24\n"), /^mode=join .* band=24 /);
  assert.match(read("mode=mesh\n"), /^mode=hotspot /);
  assert.match(read("mode=ap\n"), /^mode=hotspot /, "ap was the stored name of the hotspot");
});

test("a settings read error cannot start a hotspot with the public password", () => {
  const unreadable = fakeRoot();
  mkdirSync(unreadable.conf);
  const oversize = fakeRoot({ conf: "#".repeat(9000) + "\nmode=join\n" });
  for (const e of [unreadable, oversize]) {
    assert.match(drive(e, "up")[0], /^rc=-2 .*settings/i, "NET_FAIL_SETTINGS");
    assert.deepEqual(commands(e), []);
  }
});

test("config: fresh hotspots prefer 36; legacy off and an explicit toggle select 2.4 GHz", () => {
  const conf = (c5: string) => drive(fakeRoot({ conf: `channel=11\nchannel_5g=${c5}\n` }), "config")[0];
  for (const c5 of ["36", "40", "44", "48"]) assert.match(conf(c5), new RegExp(` channel=${c5} `), c5);
  assert.match(conf("off"), / channel=11 /);
  assert.match(conf("off\nhotspot_5g=1"), / channel=36 /);
  assert.match(conf("48\nhotspot_5g=0"), / channel=11 /);
  for (const c5 of ["52", "149", "6", "x", ""]) assert.match(conf(c5), / channel=36 /, c5);
});

test("config: the program takes exactly mod.json's hotspot channels and bands", () => {
  const e = fakeRoot();
  const { channel, channel_5g, band } = manifest.config;
  for (let ch = channel.min; ch <= channel.max; ch++) assert.match(drive(e, "cfg", "hotspot", "net", "secret123", String(ch), "both", "US")[0], /^rc=0 /, String(ch));
  for (const ch of channel_5g.options.filter((o) => o !== "off")) assert.match(drive(e, "cfg", "hotspot", "net", "secret123", ch, "both", "US")[0], /^rc=0 /, ch);
  for (const b of band.options) assert.match(drive(fakeRoot({ conf: `band=${b}\n` }), "config")[0], new RegExp(` band=${b} `));
});

test("AP: hostapd and dnsmasq configs, and the commands in order", () => {
  const e = fakeRoot({ conf: "mode=hotspot\nap_ssid=Goggles 5\nap_psk=secret123\nssid=home\npsk=joinpass1\nhotspot_5g=0\nchannel=11\n" });
  assert.deepEqual(drive(e, "up"), ["rc=0 wlan0", "ip=192.168.4.1"]);
  assert.equal(file(e, "hostapd.conf"),
    `interface=wlan0\ndriver=nl80211\nctrl_interface=${e.run}/sockets\nssid=Goggles 5\nhw_mode=g\nchannel=11\n` +
    "ieee80211n=1\nwmm_enabled=1\nauth_algs=1\nwpa=2\nwpa_key_mgmt=WPA-PSK\nrsn_pairwise=CCMP\nwpa_passphrase=secret123\n");
  assert.ok(existsSync(join(e.run, "sockets")) && !existsSync(join(e.root, "data/misc/wifi/sockets")), "DJI's socket directory is left alone");
  assert.equal(file(e, "dnsmasq.conf"),
    "interface=wlan0\nbind-interfaces\nport=0\nuser=root\ndhcp-authoritative\nno-resolv\nno-hosts\n" +
    "dhcp-range=192.168.4.50,192.168.4.150,255.255.255.0,12h\ndhcp-option=3\ndhcp-option=6\n" +
    `dhcp-leasefile=${e.run}/dnsmasq.leases\npid-file=${e.run}/dnsmasq.pid\n`);
  assert.equal(statModeOf(join(e.run, "hostapd.conf")), 0o600);
  assert.deepEqual(commands(e), [
    "/system/bin/ip addr flush dev wlan0",
    `/system/bin/hostapd -B <root>/run/hostapd.conf`,
    "/system/bin/hostapd_cli -p <root>/run/sockets -s <root>/run/sockets -i wlan0 status",
    "/system/bin/ip addr flush dev wlan0",
    "/system/bin/ip addr add 192.168.4.1/24 dev wlan0",
    "/system/bin/ip link set wlan0 up",
    `/system/bin/dnsmasq -C <root>/run/dnsmasq.conf`,
  ]);
});

test("AP: an empty psk is an open network", () => {
  const e = fakeRoot({ conf: "mode=hotspot\nap_psk=\n" });
  assert.deepEqual(drive(e, "up"), ["rc=0 wlan0", "ip=192.168.4.1"]);
  assert.ok(!file(e, "hostapd.conf").includes("wpa"));
});

test("AP on 5 GHz: hostapd receives the saved country or the contract fallback; 2.4 GHz needs neither", () => {
  const e = fakeRoot({ conf: "mode=hotspot\npsk=secret123\nchannel_5g=36\ncountry=US\n" });
  assert.deepEqual(drive(e, "up"), ["rc=0 wlan0", "ip=192.168.4.1"]);
  assert.match(file(e, "hostapd.conf"), /\nhw_mode=a\nchannel=36\ncountry_code=US\nieee80211d=1\nieee80211n=1\n/);
  const de = fakeRoot({ conf: "mode=hotspot\nchannel=6\nchannel_5g=44\ncountry=DE\n" });
  drive(de, "up");
  assert.match(file(de, "hostapd.conf"), /\nhw_mode=a\nchannel=44\ncountry_code=DE\n/);
  const g = fakeRoot({ conf: "mode=hotspot\nchannel=6\nchannel_5g=off\ncountry=DE\n" });
  drive(g, "up");
  assert.match(file(g, "hostapd.conf"), /\nhw_mode=g\nchannel=6\nieee80211n=1\n/);
  assert.ok(!file(g, "hostapd.conf").includes("country"));
  const none = fakeRoot({ conf: "mode=hotspot\nchannel_5g=40\ncountry=\n" });
  assert.match(drive(none, "up")[0], /^rc=0/);
  assert.match(file(none, "hostapd.conf"), /^country_code=US$/m);
  const unknown = fakeRoot({ conf: "mode=hotspot\nchannel_5g=40\ncountry=ZZ\n" });
  assert.match(drive(unknown, "up")[0], /^rc=-2 .*needs country/);
  assert.deepEqual(commands(unknown), []);
});

test("AP: join band never overrides the hotspot toggle", () => {
  const e = fakeRoot({ conf: "mode=hotspot\nchannel=6\nband=5low\n" });
  assert.match(drive(e, "up")[0], /^rc=0 /);
  const f = fakeRoot({ conf: "mode=hotspot\nchannel_5g=36\ncountry=US\nband=24\n" });
  assert.match(drive(f, "up")[0], /^rc=0 /);
  assert.match(file(f, "hostapd.conf"), /^channel=36$/m);
  assert.match(drive(fakeRoot({ conf: "mode=hotspot\nchannel_5g=44\nband=5low\ncountry=US\n" }), "up")[0], /^rc=0 /);
  assert.match(drive(fakeRoot({ conf: "mode=hotspot\nchannel_5g=48\nband=5\ncountry=US\n" }), "up")[0], /^rc=0 /);
  assert.match(drive(fakeRoot({ conf: "mode=hotspot\nchannel=11\nband=24\n" }), "up")[0], /^rc=0 /);
});

test("JOIN: wpa_supplicant config, udhcpc with this program as its script, commands; open network uses key_mgmt=NONE", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home Net\npsk=hunter2hunter2\n" });
  assert.deepEqual(drive(e, "up"), ["rc=0 wlan0", "ip=192.168.1.50"]);
  assert.equal(file(e, "wpa_supplicant.conf"),
    `ctrl_interface=${e.run}/sockets\nupdate_config=0\np2p_disabled=1\nap_scan=1\nnetwork={\nssid="Home Net"\nscan_ssid=1\nbgscan=""\nkey_mgmt=WPA-PSK\npsk="hunter2hunter2"\n}\n`);
  assert.deepEqual(commands(e).slice(0, 4), [
    "/system/bin/ip addr flush dev wlan0",
    "/system/bin/ip link set wlan0 up",
    "/system/bin/wpa_supplicant -B -Dnl80211 -i wlan0 -c <root>/run/wpa_supplicant.conf",
    "/system/bin/wpa_cli -p <root>/run/sockets -s <root>/run/sockets -i wlan0 status",
  ]);
  assert.equal(commands(e)[4], `/system/xbin/busybox udhcpc -n -q -t 4 -T 3 -i wlan0 -s ${BIN}`);
  // still connected after DHCP
  assert.equal(commands(e)[5], "/system/bin/wpa_cli -p <root>/run/sockets -s <root>/run/sockets -i wlan0 status");
  assert.equal(commands(e).length, 6);
  const o = fakeRoot({ conf: "mode=join\nssid=Cafe\npsk=\n" });
  drive(o, "up");
  assert.ok(file(o, "wpa_supplicant.conf").endsWith("scan_ssid=1\nbgscan=\"\"\nkey_mgmt=NONE\n}\n"));
});

test("JOIN with a band: wpa_supplicant scans and joins only there", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home\npsk=hunter2hunter2\nband=5low\n" });
  writeFileSync(join(e.root, "dry/wpa_cli"), "wpa_state=COMPLETED\nfreq=5240\n");
  assert.deepEqual(drive(e, "up"), ["rc=0 wlan0", "ip=192.168.1.50"]);
  const list = "5180 5200 5220 5240";
  assert.equal(file(e, "wpa_supplicant.conf"),
    `ctrl_interface=${e.run}/sockets\nupdate_config=0\np2p_disabled=1\nap_scan=1\nfreq_list=${list}\nnetwork={\nssid="Home"\nscan_ssid=1\n` +
    `scan_freq=${list}\nfreq_list=${list}\nbgscan=""\nkey_mgmt=WPA-PSK\npsk="hunter2hunter2"\n}\n`);
  const five = fakeRoot({ conf: "mode=join\nssid=Home\nband=5\n" });
  setDry(five, "wpa_cli", "wpa_state=COMPLETED\nfreq=5180\n");
  assert.match(drive(five, "up")[0], /^rc=0 /);
  const f = file(five, "wpa_supplicant.conf").match(/^freq_list=(.*)$/m)![1].split(" ").map(Number);
  assert.equal(f.length, 19);
  assert.ok(f.every((x) => x >= 5180 && x + 10 <= 5725), f.join(" "));
  const g = fakeRoot({ conf: "mode=join\nssid=Home\nband=24\n" });
  setDry(g, "wpa_cli", "wpa_state=COMPLETED\nfreq=2412\n");
  assert.match(drive(g, "up")[0], /^rc=0 /);
  assert.match(file(g, "wpa_supplicant.conf"), /^freq_list=2412 2417 .* 2472$/m);
});

test("JOIN with a band: an association whose frequency is not reported is not proven inside the band", () => {
  // the dry run has no wpa_supplicant process: the wait ends at its liveness check, undone like a real timeout
  const e = fakeRoot({ conf: "mode=join\nssid=Home\npsk=hunter2hunter2\nband=5low\n" });
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\n");
  assert.match(drive(e, "up")[0], /^rc=-1 /);
  assert.ok(!existsSync(join(e.run, "wpa_supplicant.conf")));
  // an ssid line that reads like the state is not the state
  const s = fakeRoot({ conf: "mode=join\nssid=wpa_state=COMPLETED\npsk=hunter2hunter2\n" });
  setDry(s, "wpa_cli", "ssid=wpa_state=COMPLETED\nwpa_state=SCANNING\n");
  assert.match(drive(s, "up")[0], /^rc=-1 /);
});

test("JOIN with a band: associated outside it (the driver chose) is a failure, everything undone", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home\npsk=hunter2hunter2\nband=5low\n" });
  writeFileSync(join(e.root, "dry/wpa_cli"), "wpa_state=COMPLETED\nfreq=5745\n");
  assert.match(drive(e, "up")[0], /^rc=-4 connected to "Home" on channel 149 \(5745 MHz\), outside band=5low/, "NET_FAIL_JOIN");
  assert.ok(!existsSync(join(e.run, "wpa_supplicant.conf")));
  const auto = fakeRoot({ conf: "mode=join\nssid=Home\npsk=hunter2hunter2\n" });
  writeFileSync(join(auto.root, "dry/wpa_cli"), "wpa_state=COMPLETED\nfreq=5745\n");
  assert.match(drive(auto, "up")[0], /^rc=0 /);
});

test("JOIN with a band: a wide channel around an allowed primary that reaches the O3 video band is outside it", () => {
  const poll = (width: number, center: number) => `wpa_state=COMPLETED\nfreq=5700\nRSSI=-50\nFREQUENCY=5700\nWIDTH=${width} MHz\nCENTER_FRQ1=${center}\n`;
  const e = fakeRoot({ conf: "mode=join\nssid=Home\npsk=hunter2hunter2\nband=5\n" });
  setDry(e, "wpa_cli", poll(80, 5690));
  assert.match(drive(e, "up")[0], /^rc=-4 connected to "Home" on channel 140 \(5700 MHz, 80 MHz wide: 5650 to 5730 MHz\), outside band=5 /);
  const narrow = fakeRoot({ conf: "mode=join\nssid=Home\npsk=hunter2hunter2\nband=5\n" });
  setDry(narrow, "wpa_cli", poll(40, 5690));
  assert.match(drive(narrow, "up")[0], /^rc=0 /);
  // band auto: allowed, and signal warns about the occupied channel, not only the primary
  const auto = fakeRoot({ conf: "mode=join\nssid=Home\npsk=hunter2hunter2\n" });
  setDry(auto, "wpa_cli", poll(80, 5690));
  cli(auto, "up");
  assert.match(signalOf(auto).band_warning, /^5\.8 GHz: inside the O3 video band/);
  cli(auto, "down");
});

test("JOIN with a band: an off-primary centre still counts when the driver omits WIDTH", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home\nband=5\n" });
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\nfreq=5700\nFREQUENCY=5700\nCENTER_FRQ1=5690\n");
  assert.match(drive(e, "up")[0], /5650 to 5730 MHz\), outside band=5 /);
});

test("JOIN with a band: a reported second 80 MHz segment counts even without WIDTH or the first centre", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home\nband=5low\n" });
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\nfreq=5180\nFREQUENCY=5180\nCENTER_FRQ2=5775\n");
  assert.match(drive(e, "up")[0], /to 5815 MHz\), outside band=5low /);
});

test("band: the network seen only outside the band is named with its channel; seen inside or nowhere is no verdict", () => {
  const e = fakeRoot();
  const res = (rows: string[]) => {
    const p = join(e.root, `scan${seq++}`);
    writeFileSync(p, `bssid / frequency / signal level / flags / ssid\n${rows.join("\n")}\n`);
    return p;
  };
  const only58 = res(["aa:bb:cc:dd:ee:01\t5745\t-60\t[WPA2-PSK-CCMP][ESS]\tHome", "aa:bb:cc:dd:ee:02\t2437\t-70\t[ESS]\tHome", "aa:bb:cc:dd:ee:03\t5180\t-50\t[ESS]\tOther"]);
  assert.deepEqual(drive(e, "seen", "5low", "Home", only58),
    ["rc=-1 \"Home\" is only on channels 149 (5745 MHz), 6 (2437 MHz), which band=5low does not allow (5 GHz channels 36 to 48 (5180 to 5240 MHz)): set band to both, or move the router to one of those channels"]);
  assert.match(drive(e, "seen", "24", "Home", res(["aa:bb:cc:dd:ee:01\t5745\t-60\t[ESS]\tHome"]))[0], /only on channel 149 \(5745 MHz\), which band=24/);
  assert.deepEqual(drive(e, "seen", "5low", "Home", res(["aa:bb:cc:dd:ee:01\t5745\t-60\t[ESS]\tHome", "aa:bb:cc:dd:ee:04\t5240\t-66\t[ESS]\tHome"])), ["rc=0"]);
  assert.deepEqual(drive(e, "seen", "5low", "Home", res(["aa:bb:cc:dd:ee:01\t5745\t-60\t[ESS]\tHome 2"])), ["rc=0"]);
  assert.deepEqual(drive(e, "seen", "5low", "Home", res([])), ["rc=0"]);
});

test("band: warnings for the O3's bands only", () => {
  const e = fakeRoot();
  assert.match(drive(e, "warn", "2437")[0], /^2\.4 GHz: the O3 uplink band/);
  for (const f of ["5720", "5745", "5825", "5845"]) assert.match(drive(e, "warn", f)[0], /^5\.8 GHz: inside the O3 video band/, f);
  for (const f of ["5180", "5240", "5700", "5955"]) assert.deepEqual(drive(e, "warn", f), ["none"], f);
  // 80 MHz around channel 140: its primary is fine, the channel reaches 5730 MHz
  assert.match(drive(e, "warn", "5650", "5730")[0], /^5\.8 GHz: inside the O3 video band/);
  assert.deepEqual(drive(e, "warn", "5670", "5710"), ["none"]);
});

test("a running hostapd or wpa_supplicant is never touched: refused with its pid", () => {
  for (const comm of ["hostapd", "wpa_supplicant"]) {
    const e = fakeRoot({ conf: "mode=hotspot\n", procs: { 321: comm, 322: "dji_network" } });
    const [line] = drive(e, "up");
    assert.match(line, new RegExp(`^rc=-3 ${comm} is already running \\(pid 321\\).*nothing was touched`), "NET_FAIL_BUSY");
    assert.deepEqual(commands(e), []);
  }
});

test("a zombie DJI hostapd no longer owns the radio", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n", procs: { 321: { comm: "hostapd", start: 4242, state: "Z" } } });
  assert.match(drive(e, "up")[0], /^rc=0 /);
});

test("bad ssid, psk and channel are refused before anything runs", () => {
  const bad: [string[], RegExp][] = [
    [["hotspot", "x".repeat(33), "secret123", "6"], /ssid must be 1 to 32 bytes/],
    [["hotspot", "", "secret123", "6"], /ssid must be 1 to 32 bytes/],
    [["hotspot", "a\"b", "secret123", "6"], /ssid cannot contain/],
    [["join", "a\\b", "secret123", "6"], /ssid cannot contain/],
    [["hotspot", "a\nb", "secret123", "6"], /ssid cannot contain/],
    [["hotspot", "net", "short", "6"], /psk must be empty/],
    [["hotspot", "net", "x".repeat(64), "6"], /psk must be empty/],
    [["join", "net", "pass\"word1", "6"], /psk cannot contain/],
    [["hotspot", "net", "secret123", "14"], /channel must be 1 to 13 \(2\.4 GHz\) or 36, 40, 44 or 48 \(5 GHz\)/],
    [["hotspot", "net", "secret123", "0"], /channel must be 1 to 13/],
    [["hotspot", "net", "secret123", "52"], /channel must be 1 to 13/],
    [["hotspot", "net", "secret123", "149"], /channel must be 1 to 13/],
  ];
  for (const [args, re] of bad) {
    const e = fakeRoot();
    assert.match(drive(e, "cfg", ...args)[0], re);
    assert.deepEqual(commands(e), [], args.join(" "));
  }
  assert.equal(drive(fakeRoot(), "cfg", "join", "net", "secret123", "99")[0].slice(0, 5), "rc=0 ");
});

test("AP: an ssid line that reads like the state is not the state", () => {
  const e = fakeRoot({ conf: "mode=hotspot\nap_ssid=state=ENABLED\n" });
  setDry(e, "hostapd_cli", "ssid[0]=state=ENABLED\nstate=DISABLED\n");
  assert.match(drive(e, "up")[0], /^rc=-1 /);
  assert.ok(!commands(e).some((l) => l.includes("dnsmasq")));
});

test("without an interface: the board ini is created once, never over DJI's, then the module is loaded", () => {
  const e = fakeRoot({ iface: false, conf: "mode=hotspot\n" });
  assert.deepEqual(drive(e, "up"), ["rc=0 wlan0", "ip=192.168.4.1"]);
  assert.equal(readFileSync(join(e.root, "data/misc/wifi/wifi_board_config.ini"), "utf8"), "world\n");
  // no other name ever appeared in DJI's directory: the copy was unnamed until it became the INI
  assert.deepEqual(readdirSync(join(e.root, "data/misc/wifi")), ["wifi_board_config.ini"]);
  assert.deepEqual(commands(e).slice(0, 2), [
    "/system/bin/insmod /system/lib/modules/cfg80211.ko",
    "/system/bin/insmod /system/lib/modules/sprdwl_ng.ko",
  ]);
  const d = fakeRoot({ iface: false, boardIni: true, conf: "mode=hotspot\n" });
  drive(d, "up");
  assert.equal(readFileSync(join(d.root, "data/misc/wifi/wifi_board_config.ini"), "utf8"), "dji\n");
  const loaded = fakeRoot({ iface: false, conf: "mode=hotspot\n" });
  mkdirSync(join(loaded.root, "sys/module/sprdwl_ng"), { recursive: true });
  mkdirSync(join(loaded.root, "sys/module/cfg80211"), { recursive: true });
  drive(loaded, "up");
  assert.ok(!commands(loaded).some((l) => l.includes("insmod")));
  const noDir = fakeRoot({ iface: false, conf: "mode=hotspot\n" });
  rmSync(join(noDir.root, "data/misc/wifi"), { recursive: true });
  assert.match(drive(noDir, "up")[0], /^rc=-1 cannot write \/data\/misc\/wifi\/wifi_board_config\.ini/);
  assert.ok(!existsSync(join(noDir.root, "data/misc/wifi")), "DJI's directory is not created");
  assert.ok(!commands(noDir).some((l) => l.includes("insmod")));
});

test("stale daemons of ours are stopped by pidfile first; a foreign process of the same name is not", () => {
  const ours = (comm: string): Proc => ({ comm, start: 777, conf: true });
  const e = fakeRoot({ conf: "mode=hotspot\n", procs: { 555: ours("hostapd"), 556: ours("dnsmasq"), 600: "sh" }, pidfiles: { "hostapd.pid": "555 777", "dnsmasq.pid": "556 777", "wpa_supplicant.pid": "600 777" } });
  assert.deepEqual(drive(e, "up"), ["rc=0 wlan0", "ip=192.168.4.1"]);
  assert.deepEqual(commands(e).slice(0, 2), ["kill hostapd 555", "kill dnsmasq 556"]);
  assert.ok(!commands(e).some((l) => l.includes("kill") && l.includes("600")));
});

test("a pidfile does not prove ownership: a reused pid (other start time), DJI's config or no start time is never signalled", () => {
  const cases: [string, Proc | string, string][] = [
    ["start time differs", { comm: "hostapd", start: 999, conf: true }, "555 777"],
    ["not our config", { comm: "hostapd", start: 777 }, "555 777"],
    ["no start time recorded", { comm: "hostapd", start: 777, conf: true }, "555"],
  ];
  for (const [why, proc, pidfile] of cases) {
    const e = fakeRoot({ conf: "mode=hotspot\n", procs: { 555: proc }, pidfiles: { "hostapd.pid": pidfile } });
    const [line] = drive(e, "up");
    assert.match(line, /^rc=-3 hostapd is already running \(pid 555\)/, why);
    assert.deepEqual(commands(e), [], why);
    assert.ok(!existsSync(join(e.run, "hostapd.pid")), why);
  }
});

test("down is idempotent; it touches the interface only when we brought it up; configs with the psk are removed", () => {
  const idle = fakeRoot({ conf: "mode=hotspot\n" });
  assert.deepEqual(drive(idle, "down"), ["down"]);
  assert.deepEqual(commands(idle), []);
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  drive(e, "updown");
  const cmds = commands(e);
  assert.deepEqual(cmds.slice(-2), ["/system/bin/ip addr flush dev wlan0", "/system/bin/ip link set wlan0 down"]);
  assert.equal(cmds.filter((l) => l.endsWith("link set wlan0 down")).length, 1);
  for (const f of ["hostapd.conf", "dnsmasq.conf", "wpa_supplicant.conf"]) assert.ok(!existsSync(join(e.run, f)));
  const stale = fakeRoot({ procs: { 555: { comm: "hostapd", start: 777, conf: true } }, pidfiles: { "hostapd.pid": "555 777" } });
  drive(stale, "down");
  assert.deepEqual(commands(stale), ["kill hostapd 555", "/system/bin/ip addr flush dev wlan0", "/system/bin/ip link set wlan0 down"]);
  assert.ok(!existsSync(join(stale.run, "hostapd.pid")));
});

test("down with stale pidfiles leaves the interface alone, and so does a foreign hostapd (DJI's Wi-Fi)", () => {
  const gone = fakeRoot({ pidfiles: { "hostapd.pid": "555 777", "wpa_supplicant.pid": "556 777" } });
  drive(gone, "down");
  assert.deepEqual(commands(gone), []);
  assert.ok(!existsSync(join(gone.run, "hostapd.pid")));
  const reused = fakeRoot({ procs: { 555: { comm: "hostapd", start: 999 } }, pidfiles: { "hostapd.pid": "555 777" } });
  drive(reused, "down");
  assert.deepEqual(commands(reused), []);
  const both = fakeRoot({ procs: { 555: { comm: "hostapd", start: 777, conf: true }, 600: "wpa_supplicant" }, pidfiles: { "hostapd.pid": "555 777" } });
  drive(both, "down");
  assert.deepEqual(commands(both), ["kill hostapd 555"]);
});

test("udhcpc's script: bound and renew set the leased address, deconfig clears it, the rest changes nothing", () => {
  const e = fakeRoot();
  const lease = { interface: "wlan0", ip: "192.168.1.50", lease: "3600" };
  assert.deepEqual(driveEnv(e, { ...lease, mask: "16" }, "dhcp", "bound"), ["rc=0"]);
  assert.deepEqual(driveEnv(e, { ...lease, mask: "x" }, "dhcp", "renew"), ["rc=0"]);
  assert.deepEqual(driveEnv(e, lease, "dhcp", "deconfig"), ["rc=0"]);
  assert.deepEqual(commands(e), [
    "/system/bin/ip addr flush dev wlan0", "/system/bin/ip addr add 192.168.1.50/16 dev wlan0",
    "/system/bin/ip addr flush dev wlan0", "/system/bin/ip addr add 192.168.1.50/24 dev wlan0",
    "/system/bin/ip addr flush dev wlan0",
  ]);
  const q = fakeRoot();
  for (const ev of ["leasefail", "nak"]) assert.deepEqual(driveEnv(q, lease, "dhcp", ev), ["rc=0"]);
  assert.deepEqual(driveEnv(q, { ip: "1.2.3.4" }, "dhcp", "bound"), ["rc=1"]);
  assert.deepEqual(driveEnv(q, {}, "dhcp", "toggle"), ["rc=-1"]);
  // nak takes the address back as well
  assert.deepEqual(commands(q), ["/system/bin/ip addr flush dev wlan0"]);
});

test("udhcpc's script: a lease that cannot be recorded fails the event (the holder could not renew it)", () => {
  const e = fakeRoot();
  assert.deepEqual(driveEnv(e, { interface: "wlan0", ip: "192.168.1.50" }, "dhcp", "bound"), ["rc=1"]);
  mkdirSync(join(e.run, "dhcp.lease"));
  assert.deepEqual(driveEnv(e, { interface: "wlan0", ip: "192.168.1.50", lease: "3600" }, "dhcp", "bound"), ["rc=1"]);
});

/** CLOCK_BOOTTIME in ms, the clock the program records leases on */
const monoMs = () => Number(execFileSync(BIN, ["now"], { encoding: "utf8" }));

test("the lease: the script records it, the holder renews the same address at half time, a renewal keeps the address", () => {
  const e = fakeRoot();
  driveEnv(e, { interface: "wlan0", ip: "192.168.1.50", lease: "3600" }, "dhcp", "bound");
  const [ifname, ip, secs] = file(e, "dhcp.lease").trim().split(" ");
  assert.deepEqual([ifname, ip, secs], ["wlan0", "192.168.1.50", "3600"]);
  // not yet half way: nothing runs
  assert.deepEqual(drive(e, "keep"), ["rc=1"]);
  assert.equal(commands(e).filter((l) => l.includes("udhcpc")).length, 0);
  // a 60 s lease obtained 40 s ago: past half time, the renewal is tried; not yet run out, the link holds
  writeFileSync(join(e.run, "dhcp.lease"), `wlan0 192.168.1.50 60 ${monoMs() - 40000}\n`);
  assert.deepEqual(drive(e, "keep"), ["rc=1"]);
  assert.equal(commands(e).at(-1), `/system/xbin/busybox udhcpc -n -q -t 4 -T 3 -r 192.168.1.50 -i wlan0 -s ${BIN}`);
  const before = commands(e).length;
  assert.deepEqual(driveEnv(e, { interface: "wlan0", TG_DHCP_RENEWING: "1" }, "dhcp", "deconfig"), ["rc=0"]);
  assert.equal(commands(e).length, before);
  // run out: the link is lost, nothing more is asked
  writeFileSync(join(e.run, "dhcp.lease"), `wlan0 192.168.1.50 1 ${monoMs() - 5000}\n`);
  assert.deepEqual(drive(e, "keep"), ["rc=0"]);
  assert.equal(commands(e).length, before);
  // no lease recorded, or one without an end: nothing to go by, the link is not kept
  const none = fakeRoot();
  assert.deepEqual(drive(none, "keep"), ["rc=0"]);
  writeFileSync(join(none.run, "dhcp.lease"), "wlan0 192.168.1.50 0 1\n");
  assert.deepEqual(drive(none, "keep"), ["rc=0"]);
  assert.deepEqual(commands(none), []);
});

test("a daemon whose pidfile cannot be written is stopped and the bring-up fails: teardown finds only what is recorded", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n", procs: { 556: { comm: "dnsmasq", start: 777, conf: true } } });
  mkdirSync(join(e.run, "dnsmasq.pid"));
  const [line] = drive(e, "up");
  assert.match(line, /^rc=-1 cannot record dnsmasq \(pid 556\)/);
  assert.ok(commands(e).includes("kill dnsmasq 556"));
});

/** alive and not a zombie: kill(pid, 0) succeeds for a zombie that nobody reaps */
const running = (pid: number) => {
  try {
    return !/^[ZXx]$/.test(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "").split(" ")[0]);
  } catch {
    return false;
  }
};

// the real runner: TG_WIFI_DRY_RUN unset
function runner(e: Env, ...args: string[]) {
  const t0 = Date.now();
  const lines = driveEnv(e, { TG_WIFI_DRY_RUN: "" }, "run", ...args);
  return { lines, ms: Date.now() - t0 };
}

test("a command's exit status and output (stdout and stderr, first line in the message)", () => {
  const e = fakeRoot();
  assert.deepEqual(runner(e, "2000", "0", "0", "1", "/bin/sh", "-c", "echo out; echo err >&2; exit 3").lines,
    ["rc=3", "out=out", "err", "err=the command failed (exit 3): out"]);
  assert.deepEqual(runner(e, "2000", "0", "0", "1", join(e.root, "missing")).lines.slice(0, 1), ["rc=127"]);
});

test("a command past its timeout is killed with its process group", async () => {
  const e = fakeRoot();
  const pidfile = join(e.root, "bg.pid");
  const r = runner(e, "300", "0", "0", "0", "/bin/sh", "-c", `sleep 30 & echo $! > "$1"; wait`, "sh", pidfile);
  assert.deepEqual(r.lines, ["rc=-2", "err=the command failed (timed out after 300 ms)"]);
  assert.ok(r.ms < 5000, `took ${r.ms} ms`);
  const bg = Number(readFileSync(pidfile, "utf8"));
  // the runner waits for the command only; its killed child may take a moment to go
  await until("the timed-out command's background child ended", () => !running(bg));
});

test("a stop kills a stoppable command only; captures leave no file behind", () => {
  const e = fakeRoot();
  const stopped = runner(e, "10000", "1", "1", "0", "/bin/sh", "-c", "sleep 30");
  assert.deepEqual(stopped.lines, ["rc=-4", "err=the command failed (interrupted)"]);
  assert.ok(stopped.ms < 5000, `took ${stopped.ms} ms`);
  assert.deepEqual(runner(e, "10000", "0", "1", "0", "/bin/sh", "-c", "echo noise; sleep 0.2; exit 0").lines, ["rc=0"]);
  assert.deepEqual(runner(e, "10000", "0", "0", "1", "/bin/sh", "-c", "echo kept").lines, ["rc=0", "out=kept"]);
  assert.deepEqual(readdirSync(e.run), []);
});

test("two programs capturing at once (the holder and `network signal`) each read their own command's output", async () => {
  const e = fakeRoot();
  // Promise.withResolvers is not in the TypeScript lib this repo targets
  const run = (script: string, ...args: string[]) => new Promise<string>((ok) => {
    const c = spawn(BIN, ["run", "5000", "0", "0", "1", "/bin/sh", "-c", script, "sh", ...args], { env: { ...envOf(e), TG_WIFI_DRY_RUN: "" } });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.on("close", () => ok(out.trim()));
  });
  const started = join(e.root, "started"), done = join(e.root, "done");
  // the slow command writes its output only after the fast one has finished, both captures open
  const slow = run(`touch "$1"; while [ ! -e "$2" ]; do sleep 0.02; done; echo a`, started, done);
  await until("slow command started", () => existsSync(started));
  const fast = await run("echo bbbbbbbbbbbbbbbb");
  writeFileSync(done, "");
  assert.deepEqual([await slow, fast], ["rc=0\nout=a", "rc=0\nout=bbbbbbbbbbbbbbbb"]);
});

function cli(e: Env, ...args: string[]) {
  const r = spawnSync(CLI, args, { env: envOf(e), timeout: 20000 });
  return { code: r.status, out: r.stdout.toString(), err: r.stderr.toString() };
}

const fields = (text: string) => Object.fromEntries(text.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
/** the holder's pid as `up` printed it: never 0 or 1, which process.kill would read as a group or init */
function holderPid(text: string) {
  const pid = Number(fields(text).pid);
  assert.ok(Number.isInteger(pid) && pid > 1, `holder pid in ${JSON.stringify(text)}`);
  return pid;
}
async function until(what: string, ok: () => boolean) {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(ok(), what);
}
const startTime = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "").split(" ")[19]);
const stateFile = (e: Env) => join(e.run, "network.state");
const withoutChanged = (s: Record<string, string>) => Object.fromEntries(Object.entries(s).filter(([k]) => k !== "changed"));

test("CLI: up hotspot prints the state, leaves a holder process and the state file; up again changes nothing; down ends it", () => {
  const e = fakeRoot({ conf: "mode=hotspot\nap_ssid=Goggles 5\nap_psk=secret123\n" });
  const up = cli(e, "up");
  assert.equal(up.code, 0, up.err);
  const s = fields(up.out);
  assert.deepEqual({ ...s, pid: "", start: "", since: "" },
    { state: "up", link: "wifi", mode: "hotspot", pid: "", start: "", interface: "wlan0", address: "192.168.4.1", ssid: "Goggles 5", since: "", band: "both", country: "US", changed: "1" });
  const pid = Number(s.pid);
  assert.ok(running(pid));
  assert.equal(readFileSync(`/proc/${pid}/comm`, "utf8").trim(), "network");
  const { starter_pid, starter_start, ...stored } = fields(readFileSync(stateFile(e), "utf8"));
  assert.match(s.start, /^[1-9]\d*$/);
  assert.equal(s.start, String(startTime(pid)));
  assert.match(starter_pid, /^[1-9]\d*$/);
  assert.match(starter_start, /^[1-9]\d*$/);
  assert.notEqual(starter_pid, s.pid);
  assert.deepEqual(stored, withoutChanged(s));
  assert.ok(!readFileSync(stateFile(e), "utf8").includes("secret123"));
  assert.equal(statModeOf(stateFile(e)), 0o644);
  const before = commands(e).length;

  const again = cli(e, "up");
  assert.equal(again.code, 0);
  assert.deepEqual(fields(again.out), { ...s, changed: "0" });
  assert.equal(cli(e, "up", "hotspot").code, 0);
  const other = cli(e, "up", "join");
  assert.equal(other.code, 1);
  assert.match(other.err, /already up as hotspot: run `network down` before `network up join`/);
  assert.equal(commands(e).length, before);

  assert.deepEqual(fields(cli(e, "status").out), { ...withoutChanged(s), configured: "hotspot" });
  const json = JSON.parse(cli(e, "status", "--json").out);
  assert.deepEqual(json, {
    state: "up", link: "wifi", mode: "hotspot", pid, interface: "wlan0", address: "192.168.4.1", ssid: "Goggles 5", since: Number(s.since),
    band_setting: "both", allowed_mhz: null, band: "5", channel: 36, freq_mhz: 5180, band_warning: null, configured: "hotspot", country: "US",
  });

  const down = cli(e, "down");
  assert.equal(down.out.trim(), "down");
  assert.ok(!running(pid));
  assert.ok(!existsSync(stateFile(e)));
  assert.deepEqual(commands(e).slice(-2), ["/system/bin/ip addr flush dev wlan0", "/system/bin/ip link set wlan0 down"]);
  assert.equal(commands(e).filter((l) => l.endsWith("link set wlan0 down")).length, 1);
  assert.equal(cli(e, "down").out.trim(), "already down");
  assert.equal(fields(cli(e, "status").out).state, "down");
  assert.deepEqual(JSON.parse(cli(e, "status", "--json").out),
    {
      state: "down", link: null, mode: null, pid: null, interface: null, address: null, ssid: null, since: null,
      band_setting: "both", allowed_mhz: null, band: null, channel: null, freq_mhz: null, band_warning: null, configured: "hotspot", country: null,
    });
});

test("CLI: up join takes the configured network; an explicit mode overrides the configured one", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home Net\npsk=hunter2hunter2\n" });
  const up = fields(cli(e, "up").out);
  assert.equal(up.mode, "join");
  assert.equal(up.address, "192.168.1.50");
  assert.equal(cli(e, "down").out.trim(), "down");
  const ap = fields(cli(e, "up", "hotspot").out);
  assert.equal(ap.mode, "hotspot");
  assert.equal(ap.ssid, "tinkerglass", "the hotspot has its own name, not the joined network's");
  cli(e, "down");
});

test("CLI: bad usage is exit 2; there is no mode off: a fresh install is configured for the hotspot", () => {
  const e = fakeRoot();
  assert.equal(cli(e).code, 2);
  assert.equal(cli(e, "up", "both").code, 2);
  assert.equal(cli(e, "up", "off").code, 2);
  assert.equal(cli(e, "up", "ap").code, 2, "ap was the stored name of the hotspot");
  assert.equal(cli(e, "status", "--yaml").code, 2);
  assert.equal(fields(cli(e, "status").out).configured, "hotspot");
  assert.deepEqual(commands(e), []);
});

test("CLI: DJI's Wi-Fi running refuses with exit 1 and leaves no state", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n", procs: { 321: "hostapd" } });
  const r = cli(e, "up");
  assert.equal(r.code, 1);
  assert.match(r.err, /hostapd is already running \(pid 321\).*nothing was touched/);
  assert.ok(!existsSync(stateFile(e)));
  assert.deepEqual(commands(e), []);
});

test("CLI: a failed bring-up leaves no state; a bad name is refused before anything runs", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=a\"b\n" });
  const r = cli(e, "up");
  assert.equal(r.code, 1);
  assert.match(r.err, /ssid cannot contain/);
  assert.ok(!existsSync(stateFile(e)));
  assert.deepEqual(commands(e), []);
});

test("removing a running join's settings does not replace it with the default hotspot", async () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home Net\npsk=secret123\n" });
  try {
    assert.equal(fields(cli(e, "up").out).mode, "join");
    rmSync(e.conf);
    await until("link down", () => !existsSync(stateFile(e)));
    assert.ok(!commands(e).some((s) => s.startsWith("/system/bin/hostapd ")));
    assert.ok(!readFileSync(join(e.run, "network.log"), "utf8").includes("bring it up with them"));
  } finally { cli(e, "down"); }
});

test("CLI: a link that fails while it comes up is undone and leaves no state", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home Net\npsk=hunter2hunter2\n" });
  writeFileSync(join(e.root, "dry/wpa_cli"), "wpa_state=SCANNING\n");
  const r = cli(e, "up");
  assert.equal(r.code, 1);
  assert.match(r.err, /wpa_supplicant exited right after starting/);
  assert.ok(!existsSync(stateFile(e)));
  assert.ok(!existsSync(join(e.run, "wpa_supplicant.conf")));
  assert.equal(commands(e).at(-1), "/system/bin/ip link set wlan0 down");
});

test("CLI: SIGTERM to the holder takes the link down; a holder whose state names another process leaves it alone", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const pid = holderPid(cli(e, "up").out);
  process.kill(pid, "SIGTERM");
  await until("holder exited", () => !running(pid));
  assert.ok(!existsSync(stateFile(e)));
  assert.deepEqual(commands(e).slice(-2), ["/system/bin/ip addr flush dev wlan0", "/system/bin/ip link set wlan0 down"]);

  const f = fakeRoot({ conf: "mode=hotspot\n" });
  const second = holderPid(cli(f, "up").out);
  const text = readFileSync(stateFile(f), "utf8").replace(`pid=${second}`, "pid=1");
  writeFileSync(stateFile(f), text);
  await until("holder exited", () => !running(second));
  assert.ok(existsSync(stateFile(f)));
  assert.ok(!commands(f).some((l) => l.endsWith("link set wlan0 down")));
});

test("CLI: a stale state file (its process gone) reads as down and is replaced by up", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  writeFileSync(stateFile(e), "state=up\nlink=wifi\nmode=join\npid=999999\ninterface=wlan0\naddress=1.2.3.4\nssid=x\nsince=1\n");
  assert.equal(fields(cli(e, "status").out).state, "down");
  const up = fields(cli(e, "up").out);
  assert.equal(up.mode, "hotspot");
  assert.equal(up.changed, "1");
  cli(e, "down");
});

test("CLI: toggle starts, then stops", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  assert.equal(cli(e, "toggle").code, 0);
  assert.equal(fields(cli(e, "status").out).state, "up");
  assert.equal(cli(e, "toggle").out.trim(), "down");
  assert.equal(fields(cli(e, "status").out).state, "down");
});

test("CLI: the switch alone decides: toggle on brings the link up with no settings saved, or a stored mode=off", () => {
  for (const conf of [undefined, "mode=off\n", "mode=mesh\n"]) {
    const e = fakeRoot({ conf });
    const r = cli(e, "toggle");
    assert.equal(r.code, 0, `${conf}: ${r.err}`);
    const s = fields(cli(e, "status").out);
    assert.deepEqual([s.state, s.mode, s.configured], ["up", "hotspot", "hotspot"], String(conf));
    assert.equal(cli(e, "toggle").out.trim(), "down");
  }
});

test("CLI: the switch starts the mode last chosen, which only the Mode setting changes", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home Net\npsk=hunter2hunter2\n" });
  const modeOf = () => fields(cli(e, "status").out);
  assert.equal(fields(cli(e, "toggle").out).mode, "join");
  assert.equal(cli(e, "toggle").out.trim(), "down");
  assert.equal(fields(cli(e, "toggle").out).mode, "join", "down and up again: still the chosen mode");
  cli(e, "down");
  writeFileSync(e.conf, "mode=hotspot\nssid=Home Net\npsk=hunter2hunter2\n");
  assert.equal(modeOf().configured, "hotspot");
  assert.equal(fields(cli(e, "toggle").out).mode, "hotspot");
  cli(e, "down");
  assert.equal(fields(cli(e, "up", "join").out).mode, "join", "a one-shot named up runs that mode");
  cli(e, "down");
  assert.equal(modeOf().configured, "hotspot", "a one-shot named up changes no setting");
  assert.equal(fields(cli(e, "toggle").out).mode, "hotspot", "the switch goes back to the chosen mode");
  cli(e, "down");
  writeFileSync(e.conf, "mode=join\n");
  assert.equal(cli(e, "toggle").code, 1);
  assert.equal(modeOf().configured, "join", "a refused press does not fall back to the other mode");
});

function signalOf(e: Env, ...args: string[]) {
  const r = cli(e, "signal", ...args);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
}

function setDry(e: Env, program: string, text: string) {
  writeFileSync(join(e.root, "dry", program), text);
}

const statusFile = (e: Env) => join(e.run, "status");
const statusText = (e: Env) => (existsSync(statusFile(e)) ? readFileSync(statusFile(e), "utf8") : "");

test("Home status: the hotspot with its devices, a join with its signal, nothing once down", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\nap_ssid=Goggles 5\n" });
  const up = fields(cli(e, "up").out);
  const holder = `pid=${up.pid}\nstart=${up.start}\n`;
  assert.equal(statusText(e), `${holder}tone=green\nvalue=Goggles 5\ndetail=192.168.4.1  ·  0 devices\nshort=Hotspot\ntag=AP\n` +
    "glyph=router\npill=router green -\npill=person grey 0\n");
  mkdirSync(join(e.root, "proc/net"), { recursive: true });
  writeFileSync(join(e.root, "proc/net/arp"), "IP address       HW type     Flags       HW address            Mask     Device\n" +
    "192.168.4.60     0x1         0x2         aa:bb:cc:dd:ee:01     *        wlan0\n" +
    "192.168.4.61     0x1         0x0         00:00:00:00:00:00     *        wlan0\n" +
    "192.168.4.62     0x1         0x2         aa:bb:cc:dd:ee:03     *        wlan0\n" +
    "10.0.0.2         0x1         0x2         aa:bb:cc:dd:ee:04     *        rndis0\n");
  writeFileSync(join(e.run, "dnsmasq.leases"), "1764940000 aa:bb:cc:dd:ee:01 192.168.4.60 laptop 01:aa\n1764940000 aa:bb:cc:dd:ee:03 192.168.4.62 * *\n");
  await until("devices on Home", () => statusText(e).includes("device="));
  assert.equal(statusText(e), `${holder}tone=green\nvalue=Goggles 5\ndetail=192.168.4.1  ·  2 devices\nshort=Hotspot\ntag=AP\n` +
    "glyph=router\npill=router green -\npill=person green 2\ndevice=192.168.4.60\tlaptop\ndevice=192.168.4.62\t\n");
  cli(e, "down");
  assert.ok(!existsSync(statusFile(e)), "down: Home shows the idle reading");

  const j = fakeRoot({ conf: "mode=join\nssid=Home Net\npsk=hunter2hunter2\n" });
  const joined = fields(cli(j, "up").out);
  setDry(j, "wpa_cli", "wpa_state=COMPLETED\nAVG_RSSI=-72\nFREQUENCY=2437\n");
  await until("signal on Home", () => statusText(j).includes("dBm"));
  assert.equal(statusText(j), `pid=${joined.pid}\nstart=${joined.start}\ntone=amber\nvalue=Home Net\ndetail=192.168.1.50  ·  -72 dBm\n` +
    "short=Joined\ntag=JOIN\nglyph=signal\nlevel=2\npill=signal amber - 2\npill=person grey -\n");
  setDry(j, "wpa_cli", "wpa_state=COMPLETED\nAVG_RSSI=-50\nFREQUENCY=2437\n");
  await until("a strong signal", () => statusText(j).includes("level=4"));
  assert.match(statusText(j), /^tone=green$/m);
  process.kill(Number(joined.pid), "SIGKILL");
  await until("holder gone", () => !running(Number(joined.pid)));
  assert.match(statusText(j), new RegExp(`^pid=${joined.pid}\nstart=${joined.start}\n`), "a dead holder's status names it: Home reads it as idle");
});

test("Home status: a press that brings nothing up says why and what to do, until the next state change", () => {
  const e = fakeRoot({ conf: "mode=join\n" });
  assert.equal(cli(e, "toggle").code, 1);
  assert.equal(statusText(e), "tone=red\nvalue=Not connected\ndetail=Set the network name and password in the web app\nshort=Failed\n" +
    "tag=ERROR\nglyph=signal\npill=signal red -\npill=person grey -\n");
  assert.match(readFileSync(join(e.run, "network.log"), "utf8"), /ssid must be 1 to 32 bytes/, "the log keeps the program's reason");
  const psk = fakeRoot({ conf: "mode=join\nssid=home\npsk=short\n" });
  assert.equal(cli(psk, "toggle").code, 1);
  assert.match(statusText(psk), /^tone=red\nvalue=Check the settings\ndetail=psk must be empty \(open network\) or 8 to 63 characters\n/);
  assert.ok(!existsSync(stateFile(e)));
  writeFileSync(e.conf, "mode=hotspot\n");
  const up = fields(cli(e, "toggle").out);
  assert.match(statusText(e), new RegExp(`^pid=${up.pid}\nstart=${up.start}\ntone=green\n`));
  cli(e, "down");
  assert.ok(!existsSync(statusFile(e)), "down: Home shows the idle reading");

  const dji = fakeRoot({ conf: "mode=hotspot\n", procs: { 321: "hostapd" } });
  assert.equal(cli(dji, "toggle").code, 1);
  assert.match(statusText(dji), /^tone=red\nvalue=DJI's Wi-Fi is on\ndetail=Turn the goggles' own Wi-Fi off first; nothing was touched\n/);
});

test("the failed starter still owns its reservation when it publishes the reason", async () => {
  const e = fakeRoot({conf: "mode=join\n"});
  const gate = join(e.run, "pause.home.fail");
  writeFileSync(gate, "");
  const p = spawn(CLI, ["toggle"], {env: envOf(e)});
  const done = new Promise<number | null>(ok => p.once("close", ok));
  try {
    await until("publishing the refusal", () => existsSync(join(e.run, "home.fail.paused")));
    assert.ok(existsSync(stateFile(e)), "a newer startup could otherwise publish before this error");
    assert.equal(fields(readFileSync(stateFile(e), "utf8")).pid, String(p.pid));
  } finally { rmSync(gate); await done; }
  assert.match(statusText(e), /tone=red/);
  assert.ok(!existsSync(stateFile(e)));
});

test("signal: join reads wpa_cli signal_poll (AVG_RSSI first) and gives band and channel", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=home\npsk=password1\n" });
  cli(e, "up");
  setDry(e, "wpa_cli", "RSSI=-60\nLINKSPEED=72\nNOISE=9999\nFREQUENCY=5180\nAVG_RSSI=-53\n");
  assert.deepEqual(signalOf(e), {
    link: "wifi", mode: "join", band_setting: "both", allowed_mhz: null, band: "5", channel: 36, freq_mhz: 5180, band_warning: null,
    rssi_dbm: -53, link_mbps: 72, signal_error: null,
  });
  setDry(e, "wpa_cli", "RSSI=-71\nFREQUENCY=2437\n");
  const g = signalOf(e, "--json");
  assert.deepEqual([g.band, g.channel, g.rssi_dbm, g.link_mbps, g.freq_mhz], ["2.4", 6, -71, null, 2437]);
  assert.match(g.band_warning, /^2\.4 GHz: the O3 uplink band/);
  setDry(e, "wpa_cli", "RSSI=-40\nFREQUENCY=5955\n");
  assert.deepEqual([signalOf(e).band, signalOf(e).channel], ["6", 1]);
  cli(e, "down");
});

test("signal: FAIL from signal_poll falls back to /proc/net/wireless (dotted dBm, unsigned encoding)", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=home\npsk=password1\n" });
  cli(e, "up");
  setDry(e, "wpa_cli", "FAIL\n");
  mkdirSync(join(e.root, "proc/net"), { recursive: true });
  const head = "Inter-| sta-|   Quality        |   Discarded packets\n face | tus | link level noise |  nwid\n";
  writeFileSync(join(e.root, "proc/net/wireless"), `${head} wlan0: 0000   70.  -52.  -256        0\n`);
  let g = signalOf(e);
  assert.deepEqual([g.rssi_dbm, g.band, g.signal_error], [-52, null, null]);
  writeFileSync(join(e.root, "proc/net/wireless"), `${head} wlan0: 0000   70   204  0        0\n`);
  assert.equal(signalOf(e).rssi_dbm, -52);
  writeFileSync(join(e.root, "proc/net/wireless"), `${head} wlan1: 0000   70.  -52.  -256        0\n`);
  g = signalOf(e);
  assert.deepEqual([g.rssi_dbm, g.signal_error], [null, "no signal reading"]);
  cli(e, "down");
});

test("signal: ap picks the viewing client's station through the ARP table, else the weakest, never an average", () => {
  const e = fakeRoot({ conf: "mode=hotspot\nhotspot_5g=0\nchannel=11\n" });
  cli(e, "up");
  setDry(e, "hostapd_cli", "freq=2437\nchannel=6\naa:bb:cc:dd:ee:01\nflags=[AUTH]\nsignal=-48\naa:bb:cc:dd:ee:02\nflags=[AUTH]\nsignal=-67\n");
  mkdirSync(join(e.root, "proc/net"), { recursive: true });
  writeFileSync(join(e.root, "proc/net/arp"), "IP address       HW type     Flags       HW address            Mask     Device\n192.168.4.50     0x1         0x2         AA:BB:CC:DD:EE:02     *        wlan0\n192.168.4.51     0x1         0x2         aa:bb:cc:dd:ee:01     *        wlan0\n");
  assert.deepEqual([signalOf(e, "--peer", "192.168.4.50").rssi_dbm, signalOf(e, "--peer", "192.168.4.51").rssi_dbm], [-67, -48]);
  const g = signalOf(e, "--peer", "192.168.4.99");
  assert.deepEqual([g.link, g.mode, g.rssi_dbm, g.channel, g.band], ["wifi", "hotspot", -67, 6, "2.4"]);
  assert.equal(signalOf(e).rssi_dbm, -67);
  setDry(e, "hostapd_cli", "");
  const h = signalOf(e);
  assert.deepEqual([h.rssi_dbm, h.channel, h.signal_error], [null, 11, "no signal reading"]);
  assert.equal(cli(e, "signal", "--peer", "x;y").code, 2);
  assert.equal(cli(e, "signal", "--peer").code, 2);
  assert.equal(cli(e, "signal", "--peer", "192.168.4.50", "--json").code, 0);
  assert.equal(cli(e, "signal", "--json", "--json").code, 2);
  cli(e, "down");
});

test("signal: the link down is an answer with a reason, not a failure; the configured band shows", () => {
  const e = fakeRoot({ conf: "mode=hotspot\nband=5low\n" });
  const g = signalOf(e, "--json");
  assert.deepEqual([g.link, g.mode, g.rssi_dbm, g.signal_error, g.band_setting, g.allowed_mhz],
    [null, null, null, "the link is down", "5low", [5180, 5200, 5220, 5240]]);
});

test("status --json: band setting, allowed list, where the radio is and the O3 warning", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=home\npsk=password1\nband=5low\n" });
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\nfreq=5240\n");
  const up = fields(cli(e, "up").out);
  assert.equal(up.band, "5low");
  const s = JSON.parse(cli(e, "status", "--json").out);
  assert.deepEqual({ ...s, pid: 0, since: 0 }, {
    state: "up", link: "wifi", mode: "join", pid: 0, interface: "wlan0", address: "192.168.1.50", ssid: "home", since: 0,
    band_setting: "5low", allowed_mhz: [5180, 5200, 5220, 5240], band: "5", channel: 48, freq_mhz: 5240, band_warning: null,
    configured: "join", country: null,
  });
  assert.equal(s.pid, Number(up.pid));
  cli(e, "down");
  const d = JSON.parse(cli(e, "status", "--json").out);
  assert.deepEqual([d.state, d.pid, d.band_setting, d.freq_mhz, d.band_warning], ["down", null, "5low", null, null]);
});

test("CLI: a join that moves outside its band (firmware roaming) is taken down by the holder", async () => {
  const e = fakeRoot({ conf: "mode=join\nssid=home\npsk=password1\nband=5low\n" });
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\nfreq=5240\n");
  const pid = holderPid(cli(e, "up").out);
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\nfreq=5765\n");
  await until("holder exited", () => !running(pid));
  assert.ok(!existsSync(stateFile(e)));
  assert.match(readFileSync(join(e.run, "network.log"), "utf8"), /wifi join: moved to channel 153 \(5765 MHz\), outside band=5low, taking it down/);
  assert.deepEqual(commands(e).slice(-2), ["/system/bin/ip addr flush dev wlan0", "/system/bin/ip link set wlan0 down"]);
});

/** A live process named like the holder that, unlike a holder, does not watch the state file. Built here: a
 *  copied `sleep` is no fixture where coreutils is one multicall binary (uutils, busybox), which exits at once
 *  when started under another name. */
function fakeHolder() {
  const bin = join(TMP, "fake", "network");
  if (!existsSync(bin)) {
    mkdirSync(dirname(bin), { recursive: true });
    execFileSync("cc", ["-x", "c", "-o", bin, "-"], { input: "#include <unistd.h>\nint main(void) { sleep(30); return 0; }\n" });
  }
  const c = spawn(bin);
  assert.ok(c.pid && c.pid > 1);
  return { pid: c.pid, start: startTime(c.pid), stop: () => c.kill("SIGKILL") };
}

const stateOf = (kind: string, pid: number, start: number) =>
  `state=${kind}\nlink=wifi\nmode=hotspot\npid=${pid}\nstart=${start}\ninterface=wlan0\naddress=192.168.4.1\nssid=x\nsince=1\n`;

test("CLI: reusing a holder returns the current address without claiming the link", () => {
  const e = fakeRoot();
  const owner = fakeHolder();
  try {
    writeFileSync(stateFile(e), stateOf("up", owner.pid, owner.start).replace("interface=wlan0", "interface=lo"));
    const out = execFileSync(CLI, ["up"], { env: { ...envOf(e), TG_WIFI_DRY_RUN: "" }, encoding: "utf8" });
    const s = fields(out);
    assert.deepEqual([s.address, s.changed, s.pid, s.start], ["127.0.0.1", "0", String(owner.pid), String(owner.start)]);
  } finally {
    owner.stop();
  }
});

test("CLI: a state whose pid now belongs to another process (other start time) reads as down and is never signalled", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const other = fakeHolder();
  try {
    writeFileSync(stateFile(e), stateOf("up", other.pid, other.start + 1));
    assert.equal(fields(cli(e, "status").out).state, "down");
    assert.equal(cli(e, "down").out.trim(), "already down");
    assert.ok(running(other.pid), "down did not signal a process it cannot prove is the holder");
    // no start time at all (a state of an older build) is not a holder either
    writeFileSync(stateFile(e), stateOf("up", other.pid, other.start).replace(/^start=.*\n/m, ""));
    assert.equal(fields(cli(e, "status").out).state, "down");
    assert.ok(running(other.pid));
  } finally {
    other.stop();
  }
});

test("CLI: up behind another up that fails fails too, instead of starting a second attempt", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const other = fakeHolder();
  try {
    writeFileSync(stateFile(e), stateOf("starting", other.pid, other.start));
    const c = spawn(CLI, ["up"], { env: envOf(e) });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    const done = new Promise<number | null>((ok) => c.on("close", (code) => ok(code)));
    await sleep(500);
    assert.equal(c.exitCode, null, "up did not wait for the other up");
    other.stop();
    rmSync(stateFile(e));
    assert.equal(await done, 1);
    assert.match(err, /another network up \(pid \d+\) did not bring the link up/);
    assert.deepEqual(commands(e), []);
  } finally {
    other.stop();
  }
});

test("CLI: --restart brings nothing up unless the state reserves it for this very process", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const r = cli(e, "up", "--restart");
  assert.equal(r.code, 1);
  assert.match(r.err, /a network down came first/);
  const other = fakeHolder();
  try {
    writeFileSync(stateFile(e), stateOf("starting", other.pid, other.start));
    assert.equal(cli(e, "up", "hotspot", "--restart").code, 1);
    assert.equal(fields(readFileSync(stateFile(e), "utf8")).pid, String(other.pid));
  } finally {
    other.stop();
  }
  assert.deepEqual(commands(e), []);
});

test("CLI: a down stopped while it waits for the lock changes nothing", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const pid = holderPid(cli(e, "up").out);
  // one process group holds the lock (flock and the shell it runs): ready once it says so, killed as a whole
  const lock = spawn("flock", [`${stateFile(e)}.lock`, "/bin/sh", "-c", "echo ready; exec sleep 30"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise((ok) => lock.stdout.once("data", ok));
    const c = spawn(CLI, ["down"], { env: envOf(e) });
    const done = new Promise<number | null>((ok) => c.on("close", (code) => ok(code)));
    await sleep(300);
    c.kill("SIGTERM");
    assert.equal(await done, 1);
    assert.equal(stateNow(e).state, "up");
    assert.ok(running(pid));
  } finally {
    process.kill(-lock.pid!, "SIGKILL");
    await new Promise((ok) => lock.once("close", ok));
  }
  cli(e, "down");
});

test("CLI: two up at once on a stale state bring the link up once", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  writeFileSync(stateFile(e), "state=starting\nlink=wifi\nmode=hotspot\npid=999999\nstart=1\ninterface=\naddress=\nssid=\nsince=1\n");
  const run = () => new Promise<{ code: number | null; out: string }>((ok) => {
    const c = spawn(CLI, ["up"], { env: envOf(e) });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.on("close", (code) => ok({ code, out }));
  });
  const all = await Promise.all([run(), run(), run(), run()]);
  assert.deepEqual(all.map((r) => r.code), [0, 0, 0, 0]);
  assert.equal(all.filter((r) => /changed=1/.test(r.out)).length, 1);
  assert.equal(commands(e).filter((l) => l.includes("hostapd") && !l.includes("hostapd_cli")).length, 1);
  cli(e, "down");
});

test("CLI: SIGTERM to up at any point leaves either an up link or nothing, never a holder behind a failed up", async () => {
  for (let i = 0; i < 20; i++) {
    const e = fakeRoot({ conf: "mode=hotspot\n" });
    const c = spawn(CLI, ["up"], { env: envOf(e) });
    const done = new Promise<number | null>((ok) => c.on("close", (code) => ok(code)));
    await new Promise((ok) => setTimeout(ok, i * 3));
    c.kill("SIGTERM");
    const code = await done;
    await new Promise((ok) => setTimeout(ok, 400));
    if (code === 0) {
      assert.equal(fields(cli(e, "status").out).state, "up", `run ${i}`);
      cli(e, "down");
    } else {
      assert.ok(!existsSync(stateFile(e)), `run ${i}: exit ${code} left a state`);
      // whatever touched the interface was undone
      const c = commands(e);
      assert.ok(c.length === 0 || c.slice(-2).join("\n") === RESET.join("\n"), `run ${i}: ${c.join("\n")}`);
    }
  }
});

const RESET = ["/system/bin/ip addr flush dev wlan0", "/system/bin/ip link set wlan0 down"];

test("CLI: down --holder releases only the holder up reported; a replacement link is left up, untouched", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const first = fields(cli(e, "up").out);
  assert.equal(first.changed, "1");
  const holder = `--holder=${first.pid}:${first.start}`;
  // the user replaces the link meanwhile
  assert.equal(cli(e, "down").out.trim(), "down");
  const second = fields(cli(e, "up").out);
  const state = readFileSync(stateFile(e), "utf8");
  const before = commands(e).length;
  for (const stale of [holder, `--holder=${second.pid}:1`]) {
    const r = cli(e, "down", stale);
    assert.equal(r.code, 0);
    assert.equal(r.out, "changed=0\n");
    assert.match(r.err, /^network: the link is held by \d+:\d+ now, not \d+:\d+: left up$/m);
    assert.ok(running(Number(second.pid)));
    assert.equal(readFileSync(stateFile(e), "utf8"), state);
    assert.equal(commands(e).length, before);
  }
  const mine = cli(e, "down", `--holder=${second.pid}:${second.start}`);
  assert.equal(mine.code, 0);
  assert.equal(mine.out, "changed=1\n");
  assert.ok(!running(Number(second.pid)));
  assert.ok(!existsSync(stateFile(e)));
  assert.deepEqual(commands(e).slice(-2), RESET);
  const none = cli(e, "down", holder);
  assert.equal(none.out, "changed=0\n");
  assert.match(none.err, /no link is up/);
  for (const bad of ["--holder=", "--holder=12", "--holder=12:", "--holder=x:1", "--holder=1:5", "--holder=12:0", "--holder=12:3x", "--holder=-2:3"])
    assert.equal(cli(e, "down", bad).code, 2, bad);
});

test("CLI: a holder that exited but is not reaped (a zombie) is no holder", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  // `network` without arguments exits at once; the shell becomes sleep, which never reaps it
  const sh = spawn("/bin/sh", ["-c", `"${CLI}" 2>/dev/null & echo $!; exec sleep 10`]);
  try {
    const zombie = Number(await new Promise<string>((ok) => sh.stdout.once("data", (d) => ok(String(d)))));
    await until("zombie", () => existsSync(`/proc/${zombie}`) && !running(zombie));
    assert.equal(readFileSync(`/proc/${zombie}/comm`, "utf8").trim(), "network");
    writeFileSync(stateFile(e), `state=up\nlink=wifi\nmode=hotspot\npid=${zombie}\nstart=${startTime(zombie)}\ninterface=wlan0\naddress=192.168.4.1\nssid=x\nsince=1\n`);
    assert.equal(fields(cli(e, "status").out).state, "down");
    const up = fields(cli(e, "up").out);
    assert.equal(up.changed, "1");
    cli(e, "down");
  } finally {
    sh.kill("SIGKILL");
  }
});

test("CLI: down after a holder died without its teardown resets the interface its state recorded, never under DJI's Wi-Fi", () => {
  const dead = (iface: string) => `state=up\nlink=wifi\nmode=hotspot\npid=999999\nstart=1\ninterface=${iface}\naddress=192.168.4.1\nssid=x\nsince=1\n`;
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  writeFileSync(stateFile(e), dead("wlan0"));
  assert.equal(cli(e, "down").out.trim(), "already down");
  assert.deepEqual(commands(e), RESET);
  assert.ok(!existsSync(stateFile(e)));
  const dji = fakeRoot({ conf: "mode=hotspot\n", procs: { 321: "hostapd" } });
  writeFileSync(stateFile(dji), dead("wlan0"));
  cli(dji, "down");
  assert.deepEqual(commands(dji), []);
  const usb = fakeRoot({ conf: "mode=hotspot\n" });
  writeFileSync(stateFile(usb), dead("rndis0"));
  cli(usb, "down");
  assert.deepEqual(commands(usb), []);
});

test("CLI: a holder whose state an older down removed exits without touching the link", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const pid = holderPid(cli(e, "up").out);
  const before = commands(e).length;
  rmSync(stateFile(e));
  await until("holder exited", () => !running(pid));
  assert.equal(commands(e).length, before);
});

test("CLI: up waits while the holder tears the link down instead of reporting it up", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const first = fields(cli(e, "up").out);
  // what the holder writes before its teardown
  writeFileSync(stateFile(e), readFileSync(stateFile(e), "utf8").replace("state=up", "state=stopping"));
  const c = spawn(CLI, ["up"], { env: envOf(e) });
  let out = "";
  c.stdout.on("data", (d) => (out += d));
  const done = new Promise<number | null>((ok) => c.on("close", (code) => ok(code)));
  await new Promise((ok) => setTimeout(ok, 500));
  assert.equal(out, "", "up returned while the link was stopping");
  process.kill(holderPid(`pid=${first.pid}`), "SIGTERM");
  assert.equal(await done, 0);
  const second = fields(out);
  assert.equal(second.changed, "1");
  assert.notEqual(second.pid, first.pid);
  cli(e, "down");
});

/** the state file as the holder left it; it may be replaced or removed while it is read */
function stateNow(e: Env): Record<string, string> {
  try {
    return fields(readFileSync(stateFile(e), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

test("CLI: a mode change while up applies at once: a new holder brings the link up in the new mode", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\nssid=Home Net\npsk=hunter2hunter2\n" });
  const ap = fields(cli(e, "up").out);
  assert.equal(ap.mode, "hotspot");
  writeFileSync(e.conf, "mode=join\nssid=Home Net\npsk=hunter2hunter2\n");
  await until("up as join", () => stateNow(e).state === "up" && stateNow(e).mode === "join");
  const joined = stateNow(e);
  assert.ok(!running(Number(ap.pid)));
  assert.notEqual(joined.pid, ap.pid);
  assert.deepEqual([joined.address, joined.ssid], ["192.168.1.50", "Home Net"]);
  assert.ok(!existsSync(join(e.run, "hostapd.conf")));
  assert.ok(!existsSync(join(e.run, "dnsmasq.conf")));
  const c = commands(e);
  const hostapd = c.findIndex((l) => l.includes("hostapd")), reset = c.findIndex((l, i) => i > hostapd && l.endsWith("link set wlan0 down"));
  const wpa = c.findIndex((l) => l.includes("wpa_supplicant"));
  assert.ok(hostapd >= 0 && reset > hostapd && wpa > reset, c.join("\n"));
  assert.match(readFileSync(join(e.run, "network.log.1"), "utf8"), /wifi hotspot: the settings changed \(mode join\), taking it down to bring it up with them/);

  writeFileSync(e.conf, "mode=hotspot\nssid=Home Net\npsk=hunter2hunter2\n");
  await until("up as hotspot again", () => stateNow(e).state === "up" && stateNow(e).mode === "hotspot");
  assert.ok(!running(Number(joined.pid)));
  cli(e, "down");
});

test("CLI: a mode named on up is no change; the other mode's settings are none either; the link's own are", async () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home Net\npsk=hunter2hunter2\n" });
  const ap = fields(cli(e, "up", "hotspot").out);
  writeFileSync(e.conf, "mode=join\nssid=Home Net\npsk=other-password\n");
  await sleep(2500);
  assert.equal(stateNow(e).pid, ap.pid, "the join password is not the hotspot's");
  // the hotspot's own settings restart it, still as the hotspot `up hotspot` asked for
  writeFileSync(e.conf, "mode=join\nssid=Home Net\npsk=other-password\nhotspot_5g=0\nchannel=11\nap_ssid=Elsewhere\n");
  await until("a new hotspot", () => stateNow(e).state === "up" && stateNow(e).pid !== ap.pid);
  assert.deepEqual([stateNow(e).mode, stateNow(e).ssid], ["hotspot", "Elsewhere"]);
  assert.match(readFileSync(join(e.run, "hostapd.conf"), "utf8"), /^channel=11$/m);
  cli(e, "down");

  const f = fakeRoot({ conf: "mode=hotspot\nssid=Home Net\n" });
  const first = fields(cli(f, "up").out);
  writeFileSync(f.conf, "mode=hotspot\nssid=Other Net\nband=auto\n");
  await sleep(2500);
  assert.equal(stateNow(f).pid, first.pid);
  writeFileSync(f.conf, "mode=hotspot\nssid=Other Net\nhotspot_5g=0\nchannel=11\n");
  await until("a new hotspot", () => stateNow(f).state === "up" && stateNow(f).pid !== first.pid);
  assert.match(readFileSync(join(f.run, "hostapd.conf"), "utf8"), /^channel=11$/m);
  cli(f, "down");
});

test("udhcpc's script: a new address drops the old record first; an add that fails leaves no lease to keep the link for", () => {
  const e = fakeRoot();
  const lease = { interface: "wlan0", lease: "3600" };
  assert.deepEqual(driveEnv(e, { ...lease, ip: "192.168.1.50" }, "dhcp", "bound"), ["rc=0"]);
  assert.deepEqual(readdirSync(e.run).filter((f) => f.endsWith(".tmp")), []);
  // the flush succeeds, the add after it fails
  mkdirSync(join(e.root, "dry/ip.then"));
  writeFileSync(join(e.root, "dry/ip.then/ip.exit"), "2\n");
  assert.deepEqual(driveEnv(e, { ...lease, ip: "192.168.1.51", TG_DHCP_RENEWING: "1" }, "dhcp", "renew"), ["rc=1"]);
  assert.deepEqual(commands(e).slice(-2), ["/system/bin/ip addr flush dev wlan0", "/system/bin/ip addr add 192.168.1.51/24 dev wlan0"]);
  assert.ok(!existsSync(join(e.run, "dhcp.lease")));
  assert.deepEqual(drive(e, "keep"), ["rc=0"]);
});

test("udhcpc's script: a lease record that cannot be replaced is kept whole, never truncated", () => {
  if (process.getuid?.() === 0) return;     // root writes into a read-only directory
  const e = fakeRoot();
  const lease = { interface: "wlan0", ip: "192.168.1.50", lease: "3600" };
  driveEnv(e, lease, "dhcp", "bound");
  const before = file(e, "dhcp.lease");
  chmodSync(e.run, 0o555);
  try {
    assert.deepEqual(driveEnv(e, lease, "dhcp", "renew"), ["rc=1"]);
  } finally {
    chmodSync(e.run, 0o755);
  }
  assert.equal(file(e, "dhcp.lease"), before);
});

test("JOIN: a lease record a dead holder left is dropped before DHCP: only this run's counts", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home\n" });
  writeFileSync(join(e.run, "dhcp.lease"), `wlan0 10.0.0.9 3600 ${monoMs()}\n`);
  assert.deepEqual(drive(e, "up"), ["rc=0 wlan0", "ip=192.168.1.50"]);
  assert.ok(!existsSync(join(e.run, "dhcp.lease")));
});

test("JOIN with a band: a channel the AP widened into the O3 video band while DHCP ran fails the join, everything undone", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=Home\nband=5\n" });
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\nfreq=5700\n");
  mkdirSync(join(e.root, "dry/busybox.then"));
  writeFileSync(join(e.root, "dry/busybox.then/wpa_cli"), "wpa_state=COMPLETED\nfreq=5700\nFREQUENCY=5700\nWIDTH=80 MHz\nCENTER_FRQ1=5690\n");
  assert.match(drive(e, "up")[0], /^rc=-4 connected to "Home" on channel 140 \(5700 MHz, 80 MHz wide: 5650 to 5730 MHz\), outside band=5 /);
  assert.ok(!existsSync(join(e.run, "wpa_supplicant.conf")));
  assert.deepEqual(commands(e).slice(-2), RESET);
});

test("udhcpc's script runs its commands in udhcpc's process group: a kill of the DHCP run reaches them", async () => {
  for (const shared of [true, false]) {
    const e = fakeRoot();
    const mark = join(e.root, "late");
    const inner = `${shared ? "TG_SHARE_GROUP=1 " : ""}"$1" run 5000 0 0 0 /bin/sh -c 'sleep 0.6; touch "$1"' sh "$2"`;
    assert.equal(runner(e, "300", "0", "0", "0", "/bin/sh", "-c", inner, "sh", BIN, mark).lines[0], "rc=-2");
    await sleep(1200);
    // without the shared group the address command outlives the kill (what the script must not do)
    assert.equal(existsSync(mark), !shared, shared ? "the script's command was killed with the DHCP run" : "control");
  }
});

function cliEnv(e: Env, env: Record<string, string>, ...args: string[]) {
  const r = spawnSync(CLI, args, { env: { ...envOf(e), ...env }, timeout: 20000 });
  return { code: r.status, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("CLI: a join that loses its network is kept while it reassociates, then taken down", async () => {
  const e = fakeRoot({ conf: "mode=join\nssid=home\n" });
  const up = cliEnv(e, { TG_WIFI_REASSOC_MS: "1500" }, "up");
  assert.equal(up.code, 0, up.err);
  const pid = holderPid(up.out);
  setDry(e, "wpa_cli", "wpa_state=SCANNING\n");
  await sleep(600);
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\n");
  await sleep(2500);
  assert.ok(running(pid), "a short loss is a reassociation");
  setDry(e, "wpa_cli", "wpa_state=SCANNING\n");
  await until("holder exited", () => !running(pid));
  assert.ok(!existsSync(stateFile(e)));
  assert.match(readFileSync(join(e.run, "network.log"), "utf8"), /wifi join: not connected to the network for 1 s, taking it down/);
  assert.deepEqual(commands(e).slice(-2), RESET);
});

test("CLI: a holder that cannot mark its teardown keeps the state lock until the link is down", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const pid = holderPid(cli(e, "up").out);
  // the holder's temporary state file cannot be created
  mkdirSync(join(e.run, `network.state.${pid}.tmp`));
  process.kill(pid, "SIGTERM");
  await until("holder exited", () => !running(pid));
  assert.ok(!existsSync(stateFile(e)));
  assert.match(readFileSync(join(e.run, "network.log"), "utf8"), /cannot mark the link stopping .*: holding the state lock while it goes down/);
  assert.deepEqual(commands(e).slice(-2), RESET);
  assert.equal(fields(cli(e, "up").out).changed, "1");
  cli(e, "down");
});

test("CLI: down without the state lock changes nothing; without a run directory there is nothing to take down", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const owner = fakeHolder();
  try {
    const state = stateOf("up", owner.pid, owner.start);
    writeFileSync(stateFile(e), state);
    mkdirSync(`${stateFile(e)}.lock`);
    for (const args of [["down"], ["down", `--holder=${owner.pid}:${owner.start}`]]) {
      const r = cli(e, ...args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.err, /cannot lock the network state: .*: nothing changed/);
      assert.ok(running(owner.pid));
      assert.equal(readFileSync(stateFile(e), "utf8"), state);
    }
    assert.deepEqual(commands(e), []);
  } finally {
    owner.stop();
  }
  const none = cliEnv(e, { TG_RUN_DIR: join(e.root, "none") }, "down");
  assert.deepEqual([none.code, none.out], [0, "already down\n"]);
});

test("CLI: an up that waits for another's startup leaves that startup's log in place", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const other = fakeHolder();
  try {
    writeFileSync(stateFile(e), stateOf("starting", other.pid, other.start));
    writeFileSync(join(e.run, "network.log"), "1 the other up's reason\n");
    const c = spawn(CLI, ["up"], { env: envOf(e) });
    const done = new Promise<number | null>((ok) => c.on("close", (code) => ok(code)));
    await sleep(500);
    other.stop();
    rmSync(stateFile(e));
    assert.equal(await done, 1);
    assert.match(readFileSync(join(e.run, "network.log"), "utf8"), /^1 the other up's reason\n/);
    assert.ok(!existsSync(join(e.run, "network.log.1")));
  } finally {
    other.stop();
  }
});

test("signal --peer: only a complete ARP entry on the hotspot's interface names the station", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  cli(e, "up");
  setDry(e, "hostapd_cli", "aa:bb:cc:dd:ee:01\nflags=[AUTH]\nsignal=-48\naa:bb:cc:dd:ee:02\nflags=[AUTH]\nsignal=-67\n");
  mkdirSync(join(e.root, "proc/net"), { recursive: true });
  writeFileSync(join(e.root, "proc/net/arp"), "IP address       HW type     Flags       HW address            Mask     Device\n" +
    "192.168.4.52     0x1         0x2         aa:bb:cc:dd:ee:01     *        eth0\n192.168.4.52     0x1         0x2         aa:bb:cc:dd:ee:02     *        wlan0\n" +
    "192.168.4.53     0x1         0x0         aa:bb:cc:dd:ee:01     *        wlan0\n");
  // .52 on wlan0 is the -67 station, not the eth0 row before it; .53 is incomplete: the weakest
  assert.deepEqual([signalOf(e, "--peer", "192.168.4.52").rssi_dbm, signalOf(e, "--peer", "192.168.4.53").rssi_dbm], [-67, -67]);
  setDry(e, "hostapd_cli", "aa:bb:cc:dd:ee:01\nflags=[AUTH]\nsignal=-67\naa:bb:cc:dd:ee:02\nflags=[AUTH]\nsignal=-48\n");
  assert.equal(signalOf(e, "--peer", "192.168.4.52").rssi_dbm, -48);
  cli(e, "down");
});

test("udhcpc's script: nak drops the lease record (the server took the address back); leasefail keeps it", () => {
  const e = fakeRoot();
  const lease = { interface: "wlan0", ip: "192.168.1.50", lease: "3600" };
  driveEnv(e, lease, "dhcp", "bound");
  assert.deepEqual(driveEnv(e, { ...lease, TG_DHCP_RENEWING: "1" }, "dhcp", "leasefail"), ["rc=0"]);
  assert.ok(existsSync(join(e.run, "dhcp.lease")));
  assert.deepEqual(driveEnv(e, { ...lease, TG_DHCP_RENEWING: "1" }, "dhcp", "nak"), ["rc=0"]);
  assert.equal(commands(e).at(-1), "/system/bin/ip addr flush dev wlan0");
  assert.ok(!existsSync(join(e.run, "dhcp.lease")));
  assert.deepEqual(drive(e, "keep"), ["rc=0"]);
});

test("a command ended by a signal is cleaned up with its process group", async () => {
  const e = fakeRoot();
  const pidfile = join(e.root, "bg.pid");
  const r = runner(e, "10000", "0", "0", "0", "/bin/sh", "-c", `sleep 30 & echo $! > "$1"; kill -9 $$`, "sh", pidfile);
  assert.equal(r.lines[0], "rc=-3");
  const bg = Number(readFileSync(pidfile, "utf8"));
  await until("the signalled command's background child ended", () => !running(bg));
});

test("JOIN: after DHCP the join must still be connected and, with a band, show a frequency inside it", () => {
  const lost = fakeRoot({ conf: "mode=join\nssid=Home\n" });
  mkdirSync(join(lost.root, "dry/busybox.then"));
  writeFileSync(join(lost.root, "dry/busybox.then/wpa_cli"), "wpa_state=SCANNING\n");
  assert.match(drive(lost, "up")[0], /^rc=-1 the connection to "Home" dropped while DHCP ran/);
  assert.deepEqual(commands(lost).slice(-2), RESET);
  const blind = fakeRoot({ conf: "mode=join\nssid=Home\nband=5low\n" });
  setDry(blind, "wpa_cli", "wpa_state=COMPLETED\nfreq=5240\n");
  mkdirSync(join(blind.root, "dry/busybox.then"));
  writeFileSync(join(blind.root, "dry/busybox.then/wpa_cli"), "wpa_state=COMPLETED\n");
  assert.match(drive(blind, "up")[0], /^rc=-1 connected to "Home", but wpa_supplicant reported no frequency after DHCP: band=5low/);
});

test("CLI: a banded join that reports no frequency is kept for the join allowance, then taken down", async () => {
  const e = fakeRoot({ conf: "mode=join\nssid=home\nband=5low\n" });
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\nfreq=5240\n");
  const up = cliEnv(e, { TG_WIFI_REASSOC_MS: "1500" }, "up");
  assert.equal(up.code, 0, up.err);
  const pid = holderPid(up.out);
  setDry(e, "wpa_cli", "wpa_state=COMPLETED\n");
  await until("holder exited", () => !running(pid));
  assert.match(readFileSync(join(e.run, "network.log"), "utf8"), /wifi join: no frequency reported for 1 s: band=5low cannot be checked, taking it down/);
});

test("CLI: down after a holder died resets the interface it recorded, also when a lower-numbered one appeared since", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  mkdirSync(join(e.root, "sys/class/net/wlan1/phy80211"), { recursive: true });
  writeFileSync(stateFile(e), "state=up\nlink=wifi\nmode=hotspot\npid=999999\nstart=1\ninterface=wlan1\naddress=192.168.4.1\nssid=x\nsince=1\n");
  assert.equal(cli(e, "down").out.trim(), "already down");
  assert.deepEqual(commands(e), ["/system/bin/ip addr flush dev wlan1", "/system/bin/ip link set wlan1 down"]);
});

test("config: a channel is digits only, as the panel reads it", () => {
  const e = fakeRoot({ conf: "mode=hotspot\nchannel=+11\nchannel_5g=+36\n" });
  assert.match(drive(e, "config")[0], /channel=36 /);
});

/** Holds the state lock from another process group until `release()`: ready once it says so. */
async function holdLock(e: Env) {
  const p = spawn("flock", [`${stateFile(e)}.lock`, "/bin/sh", "-c", "echo ready; exec sleep 30"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((ok) => p.stdout.once("data", ok));
  return async () => {
    process.kill(-p.pid!, "SIGKILL");
    await new Promise((ok) => p.once("close", ok));
  };
}

test("CLI: a restart of a named mode yields to a mode saved meanwhile: the saved mode is brought up", async () => {
  // the holder of `up hotspot` (configured hotspot) decided a restart; the user saves mode=join before the new up reads it
  const e = fakeRoot({ conf: "mode=join\nssid=home\n" });
  const release = await holdLock(e);
  const c = spawn(CLI, ["up", "hotspot", "--restart=hotspot"], { env: envOf(e) });
  const out = new Promise<string>((ok) => { let s = ""; c.stdout.on("data", (b) => (s += b)); c.on("close", () => ok(s)); });
  try {
    writeFileSync(stateFile(e), stateOf("starting", c.pid!, startTime(c.pid!)));
  } finally {
    await release();
  }
  assert.equal(fields(await out).mode, "join");
  assert.ok(!commands(e).some((l) => l.includes("hostapd")));
  cli(e, "down");
  // the configured mode as the old link had it: the named mode still counts
  const same = fakeRoot({ conf: "mode=join\nssid=home\n" });
  const unlock = await holdLock(same);
  const d = spawn(CLI, ["up", "hotspot", "--restart=join"], { env: envOf(same) });
  const outSame = new Promise<string>((ok) => { let s = ""; d.stdout.on("data", (b) => (s += b)); d.on("close", () => ok(s)); });
  try {
    writeFileSync(stateFile(same), stateOf("starting", d.pid!, startTime(d.pid!)));
  } finally {
    await unlock();
  }
  assert.equal(fields(await outSame).mode, "hotspot");
  cli(same, "down");
});

test("CLI: a down while the new holder waits to take over cancels it at once, not after the stop wait", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  writeFileSync(join(e.run, "pause.handoff"), "");
  const c = spawn(CLI, ["up"], { env: envOf(e) });
  const up = new Promise<number | null>((ok) => c.on("close", (code) => ok(code)));
  await until("the new holder is about to take over", () => existsSync(join(e.run, "handoff.paused")));
  const d = spawn(CLI, ["down"], { env: envOf(e) });
  const down = new Promise<number | null>((ok) => d.on("close", (code) => ok(code)));
  await until("down marked the link stopping", () => stateNow(e).state === "stopping");
  const t0 = Date.now();
  rmSync(join(e.run, "pause.handoff"));
  assert.equal(await down, 0);
  assert.ok(Date.now() - t0 < 3000, `down took ${Date.now() - t0} ms`);
  assert.equal(await up, 1);
  assert.ok(!existsSync(stateFile(e)));
  // the starter, the only one that knew the interface, reset it before it exited
  assert.deepEqual(commands(e).slice(-2), RESET);
});

test("CLI: a holder that outlives SIGTERM is killed and its interface reset by down", async () => {
  const bin = join(TMP, "stubborn", "network");
  mkdirSync(dirname(bin), { recursive: true });
  execFileSync("cc", ["-x", "c", "-o", bin, "-"], { input: "#include <signal.h>\n#include <unistd.h>\nint main(void) { signal(SIGTERM, SIG_IGN); sleep(30); return 0; }\n" });
  const h = spawn(bin);
  try {
    await sleep(100);
    const e = fakeRoot({ conf: "mode=hotspot\n" });
    writeFileSync(stateFile(e), stateOf("up", h.pid!, startTime(h.pid!)));
    assert.equal(cli(e, "down").out.trim(), "down");
    assert.deepEqual(commands(e), RESET);
  } finally {
    h.kill("SIGKILL");
  }
});

test("the control sockets directory is a real one of ours: a symlink there refuses the bring-up", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  mkdirSync(join(e.root, "elsewhere"));
  symlinkSync(join(e.root, "elsewhere"), join(e.run, "sockets"));
  assert.match(drive(e, "up")[0], /^rc=-1 .*sockets is not a directory of ours/);
  assert.ok(!commands(e).some((l) => l.includes("hostapd ")));
});

test("CLI: the log is never written through a symlink, and one past its limit starts anew", () => {
  const e = fakeRoot();
  const other = join(e.root, "other.txt");
  writeFileSync(other, "keep\n");
  symlinkSync(other, join(e.run, "network.log"));
  assert.equal(cli(e, "down").code, 0);
  assert.equal(readFileSync(other, "utf8"), "keep\n");
  rmSync(join(e.run, "network.log"));
  writeFileSync(join(e.run, "network.log"), "x".repeat(70000));
  assert.equal(cli(e, "down").code, 0);
  assert.equal(statSync(join(e.run, "network.log.1")).size, 70000);
  assert.ok(statSync(join(e.run, "network.log")).size < 1000);
});

test("signal: join keeps the link speed when the RSSI comes from /proc/net/wireless", () => {
  const e = fakeRoot({ conf: "mode=join\nssid=home\n" });
  cli(e, "up");
  setDry(e, "wpa_cli", "RSSI=9999\nLINKSPEED=433\nFREQUENCY=5180\n");
  mkdirSync(join(e.root, "proc/net"), { recursive: true });
  writeFileSync(join(e.root, "proc/net/wireless"), "Inter-| sta-|   Quality\n face | tus | link level noise\n wlan0: 0000   70.  -52.  -256        0\n");
  const g = signalOf(e);
  assert.deepEqual([g.rssi_dbm, g.link_mbps], [-52, 433]);
  cli(e, "down");
});

test("signal: ap asks hostapd for the viewing client's own record; a cut-off station list gives no weakest", () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  cli(e, "up");
  mkdirSync(join(e.root, "proc/net"), { recursive: true });
  writeFileSync(join(e.root, "proc/net/arp"), "IP address       HW type     Flags       HW address            Mask     Device\n192.168.4.50     0x1         0x2         aa:bb:cc:dd:ee:02     *        wlan0\n");
  setDry(e, "hostapd_cli", "aa:bb:cc:dd:ee:02\nflags=[AUTH]\nsignal=-61\n");
  assert.equal(signalOf(e, "--peer", "192.168.4.50").rssi_dbm, -61);
  assert.ok(commands(e).some((l) => l.endsWith(" sta aa:bb:cc:dd:ee:02")));
  const station = (i: number) => `aa:bb:cc:dd:${String(i % 100).padStart(2, "0")}:01\nflags=[AUTH]\nsignal=-50\n${"x=0\n".repeat(60)}`;
  setDry(e, "hostapd_cli", Array.from({ length: 100 }, (_, i) => station(i)).join(""));
  const g = signalOf(e);
  assert.deepEqual([g.rssi_dbm, g.signal_error], [null, "no signal reading"]);
  cli(e, "down");
});

test("CLI: a down that cannot mark the link stopping changes nothing (a holder taking over could not see it)", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const pid = holderPid(cli(e, "up").out);
  const state = readFileSync(stateFile(e), "utf8");
  writeFileSync(join(e.run, "pause.down.mark"), "");
  const d = spawn(CLI, ["down"], { env: envOf(e) });
  let err = "";
  d.stderr.on("data", (b) => (err += b));
  const down = new Promise<number | null>((ok) => d.on("close", (code) => ok(code)));
  await until("down is about to mark the link", () => existsSync(join(e.run, "down.mark.paused")));
  mkdirSync(join(e.run, `network.state.${d.pid}.tmp`));
  rmSync(join(e.run, "pause.down.mark"));
  assert.equal(await down, 1);
  assert.match(err, /cannot mark the link stopping .*: nothing changed/);
  assert.ok(running(pid));
  assert.equal(readFileSync(stateFile(e), "utf8"), state);
  cli(e, "down");
});

test("a command that writes without pause still ends at its deadline", () => {
  const e = fakeRoot();
  const r = runner(e, "300", "0", "0", "1", "/bin/sh", "-c", "yes & yes & yes & yes & yes & yes & yes & yes & wait");
  assert.equal(r.lines[0], "rc=-2");
  assert.ok(r.ms < 5000, `took ${r.ms} ms`);
});

/** A run dir whose socket paths fit sun_path (108 bytes) whatever TMPDIR is; the test removes it. */
function shortRunDir() {
  const run = mkdtempSync("/tmp/tgw-");
  mkdirSync(join(run, "sockets"));
  return run;
}

/** Resolves once the fixture says "ready"; rejects when it fails to start, exits first or takes over 5 s. */
function fixtureReady(p: ReturnType<typeof spawn>) {
  return new Promise<void>((ok, fail) => {
    const t = setTimeout(() => fail(new Error("the fixture was not ready within 5 s")), 5000);
    const done = (e?: Error) => { clearTimeout(t); if (e) fail(e); else ok(); };
    p.stdout!.once("data", () => done());
    p.once("error", done);
    p.once("exit", (code) => done(new Error(`the fixture exited (${code}) before it was ready`)));
  });
}

test("the holder asks wpa_supplicant directly, from an address no filesystem holds", async () => {
  const e = fakeRoot();
  const server = join(TMP, "fake_wpa");
  if (!existsSync(server))
    execFileSync("cc", ["-x", "c", "-o", server, "-"], { input: `#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
int main(int argc, char **argv) {
  (void)argc;
  int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
  struct sockaddr_un a = { .sun_family = AF_UNIX };
  snprintf(a.sun_path, sizeof a.sun_path, "%s", argv[1]);
  if (bind(fd, (struct sockaddr *)&a, sizeof a)) return 1;
  puts("ready");
  fflush(stdout);
  for (;;) {
    char b[64];
    struct sockaddr_un from;
    socklen_t l = sizeof from;
    ssize_t n = recvfrom(fd, b, sizeof b - 1, 0, (struct sockaddr *)&from, &l);
    if (n < 0) return 1;
    b[n] = 0;
    const char *r = !strcmp(b, "STATUS") ? "wpa_state=COMPLETED\\nfreq=5180\\n" : "FAIL\\n";
    sendto(fd, r, strlen(r), 0, (struct sockaddr *)&from, l);
  }
}
` });
  const run = shortRunDir();
  const s = spawn(server, [join(run, "sockets/wlan0")], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await fixtureReady(s);
    assert.deepEqual(driveEnv(e, { TG_WIFI_DRY_RUN: "", TG_RUN_DIR: run }, "assoc", "wlan0"), ["associated=1 freq=5180"]);
    assert.deepEqual(readdirSync(join(run, "sockets")), ["wlan0"]);
  } finally {
    s.kill("SIGKILL");
    rmSync(run, { recursive: true, force: true });
  }
});

test("a wpa_supplicant that stopped reading its socket fails the probe instead of hanging the holder", async () => {
  const e = fakeRoot();
  const stuck = join(TMP, "stuck_wpa");
  if (!existsSync(stuck))
    execFileSync("cc", ["-x", "c", "-o", stuck, "-"], { input: `#include <stdio.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
int main(int argc, char **argv) {
  (void)argc;
  int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
  struct sockaddr_un a = { .sun_family = AF_UNIX };
  snprintf(a.sun_path, sizeof a.sun_path, "%s", argv[1]);
  if (bind(fd, (struct sockaddr *)&a, sizeof a)) return 1;
  /* its receive queue full, and nobody reads it: senders until a fresh one cannot send at all (one sender alone
   * runs out of its own send buffer first) */
  for (int sent = 1; sent;) {
    int w = socket(AF_UNIX, SOCK_DGRAM, 0);
    if (connect(w, (struct sockaddr *)&a, sizeof a)) return 1;
    sent = 0;
    while (send(w, "x", 1, MSG_DONTWAIT) == 1) sent++;
  }
  puts("ready");
  fflush(stdout);
  pause();
}
` });
  const run = shortRunDir();
  const s = spawn(stuck, [join(run, "sockets/wlan0")], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await fixtureReady(s);
    const t0 = Date.now();
    assert.deepEqual(driveEnv(e, { TG_WIFI_DRY_RUN: "", TG_RUN_DIR: run }, "assoc", "wlan0"), ["associated=0 freq=0"]);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  } finally {
    s.kill("SIGKILL");
    rmSync(run, { recursive: true, force: true });
  }
});

test("CLI: a new holder that cannot take the state lock at all publishes nothing; the starter undoes the link", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  writeFileSync(join(e.run, "pause.handoff"), "");
  const c = spawn(CLI, ["up"], { env: envOf(e) });
  let err = "";
  c.stderr.on("data", (b) => (err += b));
  const up = new Promise<number | null>((ok) => c.on("close", (code) => ok(code)));
  await until("the new holder is about to take over", () => existsSync(join(e.run, "handoff.paused")));
  rmSync(`${stateFile(e)}.lock`);
  mkdirSync(`${stateFile(e)}.lock`);     // the lock cannot even be opened now
  rmSync(join(e.run, "pause.handoff"));
  assert.equal(await up, 1);
  assert.match(err, /cannot lock the network state to hand the link over: it was taken down again/);
  assert.match(statusText(e), /tone=red\nvalue=Could not start\ndetail=cannot lock the network state/);
  assert.ok(!existsSync(stateFile(e)));
  assert.deepEqual(commands(e).slice(-2), RESET);
});

test("CLI: an up that joined another up shares its fate when a down cancels it: no second attempt after the down", async () => {
  for (const gone of ["stopping", "removed"]) {
    const e = fakeRoot({ conf: "mode=hotspot\n" });
    const other = fakeHolder();
    try {
      writeFileSync(stateFile(e), stateOf("starting", other.pid, other.start));
      // held right after it saw the attempt under the lock: the attempt is gone before its first look without it
      writeFileSync(join(e.run, "pause.up.wait"), "");
      const c = spawn(CLI, ["up"], { env: envOf(e) });
      let err = "";
      c.stderr.on("data", (d) => (err += d));
      const done = new Promise<number | null>((ok) => c.on("close", (code) => ok(code)));
      await until("up saw the other attempt", () => existsSync(join(e.run, "up.wait.paused")));
      if (gone === "stopping") writeFileSync(stateFile(e), stateOf("stopping", other.pid, other.start));
      other.stop();
      rmSync(stateFile(e), { force: true });
      rmSync(join(e.run, "pause.up.wait"));
      assert.equal(await done, 1, gone);
      assert.match(err, /another network up \(pid \d+\) (did not bring the link up|was taken down by a network down)/);
      assert.deepEqual(commands(e), [], gone);
    } finally {
      other.stop();
    }
  }
});

test("CLI: an up waiter cannot report success for a replacement of its cancelled attempt", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const pause = (name: string) => join(e.run, `pause.${name}`);
  function startUp() {
    const c = spawn(CLI, ["up"], { env: envOf(e) });
    let err = "", out = "";
    c.stderr.on("data", (d) => (err += d));
    c.stdout.on("data", (d) => (out += d));
    return new Promise<{ code: number | null; err: string; out: string }>((ok) =>
      c.on("close", (code) => ok({ code, err, out })));
  }
  const paused = (name: string) => until(`${name} paused`, () => existsSync(join(e.run, `${name}.paused`)));
  writeFileSync(pause("handoff"), "");
  const first = startUp();
  try {
    await paused("handoff");
    writeFileSync(pause("up.wait"), "");
    const waiter = startUp();
    await paused("up.wait");
    writeFileSync(pause("down.mark"), "");
    const down = spawn(CLI, ["down"], { env: envOf(e) });
    const stopped = new Promise<number | null>((ok) => down.on("close", ok));
    await paused("down.mark");
    rmSync(pause("down.mark"));
    rmSync(pause("handoff"));
    assert.equal((await first).code, 1);
    assert.equal(await stopped, 0);
    assert.equal(cli(e, "up").code, 0);
    rmSync(pause("up.wait"));
    const result = await waiter;
    assert.equal(result.code, 1, `waiter reported ${result.out || result.err}`);
    assert.match(result.err, /another network up .* replaced/);
  } finally {
    for (const name of ["handoff", "up.wait", "down.mark"]) rmSync(pause(name), { force: true });
    await first;
    cli(e, "down");
  }
});

test("CLI: a down resets the interface of a holder that died during its wait, before its own teardown", async () => {
  const e = fakeRoot({ conf: "mode=hotspot\n" });
  const other = fakeHolder();
  try {
    writeFileSync(stateFile(e), stateOf("up", other.pid, other.start));
    // the fake holder dies on SIGTERM without any teardown of its own
    assert.equal(cli(e, "down").out.trim(), "down");
    assert.deepEqual(commands(e), RESET);
  } finally {
    other.stop();
  }
});

test("tg: a switch with a value is refused before anything reaches the goggles", () => {
  const tg = join(HERE, "../../../host/cli/src/main.ts");
  // every adb call is recorded and fails: none may happen
  const calls = join(TMP, "adb.calls"), adb = join(TMP, "fake-adb");
  writeFileSync(adb, `#!/bin/sh\necho "$@" >> "${calls}"\nexit 1\n`, { mode: 0o755 });
  for (const [args, why] of [
    [["network", "--show-psk=false"], /--show-psk takes no value/],
    [["network", "--mode=hotspot", "--show-psk=false"], /--show-psk takes no value/],
    [["config", "network", "mode=hotspot", "--show-secrets=false"], /--show-secrets takes no value/],
  ] as const) {
    const r = spawnSync(process.execPath, [tg, ...args], { encoding: "utf8", timeout: 20000, env: { ...process.env, ADB: adb } });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr + r.stdout, why);
  }
  assert.ok(!existsSync(calls), "adb was called");
});
