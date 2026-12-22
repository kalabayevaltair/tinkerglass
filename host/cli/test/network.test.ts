import assert from "node:assert/strict";
import { test } from "node:test";
import { installedNetwork, networkChanges, networkJson, networkText } from "../src/network.ts";
import { DEFAULTS } from "../../../mods/network/web/settings.ts";
import { main } from "../src/cli.ts";

const flags = (o: Record<string, string>) => o;

test("tg config network refuses the retired off mode before opening a device", async () => {
  const said: { text: string; data: unknown }[] = [];
  const code = await main(["config", "network", "mode=off", "--serial=none"], (text, data) => { said.push({ text, data }); });
  assert.equal(code, 1);
  assert.equal(said.length, 1);
  assert.match(said[0].text, /mode: "off" must be hotspot or join/);
  const refused = (said[0].data as { refused: { key: string; value?: string }[] }).refused;
  assert.deepEqual(refused.map((p) => [p.key, p.value]), [["mode", "off"]]);
});

test("tg config network refuses channel_5g=off with hotspot_5g=on in the refused shape, before opening a device", async () => {
  const said: { text: string; data: unknown }[] = [];
  const code = await main(["config", "network", "hotspot_5g=on", "channel_5g=off", "--serial=none"], (text, data) => { said.push({ text, data }); });
  assert.equal(code, 1);
  const refused = (said[0].data as { refused: { key: string; value?: string; reason: string }[] }).refused;
  assert.deepEqual(refused, [{ key: "channel_5g", value: "off", reason: "conflicts with hotspot_5g=on" }]);
});

test("tg network turns flags into checked settings", () => {
  assert.deepEqual(networkChanges(flags({ mode: "join", ssid: "home net", psk: "", channel: "11" })),
    { mode: "join", ssid: "home net", psk: "", channel: 11 });
  assert.throws(() => networkChanges(flags({ mode: "ap" })), /--mode must be hotspot or join/);
  assert.throws(() => networkChanges(flags({ psk: "short" })), /--psk must be empty .* or 8 to 63/);
  assert.throws(() => networkChanges(flags({ ssid: "a".repeat(33) })), /--ssid must be 1 to 32 bytes/);
  assert.throws(() => networkChanges(flags({ channel: "14" })), /--channel must be 1 to 13/);
  assert.throws(() => networkChanges(flags({ channel: "36" })), /--channel must be 1 to 13/);
  assert.deepEqual(networkChanges(flags({ channel_5g: "36", band: "5low", country: "DE" })), { hotspot_5g: true, channel_5g: "36", band: "5low", country: "DE" });
  assert.deepEqual(networkChanges(flags({channel_5g: "off"})), {hotspot_5g: false});
  assert.throws(() => networkChanges(flags({ channel_5g: "52" })), /--channel_5g must be 36, 40, 44, 48/);
  assert.throws(() => networkChanges(flags({ band: "5.8" })), /--band must be both, 5low, 5, 24/);
  assert.deepEqual(networkChanges(flags({ band: "auto" })), { band: "both" });
  assert.throws(() => networkChanges(flags({ mode: "off" })), /--mode must be hotspot or join/);
  assert.throws(() => networkChanges(flags({ country: "de" })), /--country must be a two-letter country code/);
});

test("the password is shown only when asked for", () => {
  const n = { ...DEFAULTS, mode: "hotspot" as const, ap_psk: "my secret pass" };
  assert.doesNotMatch(networkText(n, false), /my secret pass/);
  assert.doesNotMatch(JSON.stringify(networkJson(n, false)), /my secret pass/);
  assert.equal(networkJson(n, false).pskState, "set");
  assert.match(networkText(n, true), /my secret pass/);
  assert.equal(networkJson(n, true).ap_psk, "my secret pass");
  assert.match(networkText({ ...n, ap_psk: DEFAULTS.ap_psk }, false), /public default: change it/);
  assert.match(networkText(n, false), /address: {3}192\.168\.4\.1/);
  assert.equal(networkJson({ ...n, mode: "join" }, false).address, null);
});

test("the join band and default hotspot country show", () => {
  const n = { ...DEFAULTS, mode: "hotspot" as const, channel_5g: "36", band: "5low" as const };
  const text = networkText(n, false);
  assert.match(text, /channel: {3}36 \(5 GHz, --channel_5g, hotspot only\)/);
  assert.match(text, /band: {6}5low: 5 GHz channels 36 to 48 only/);
  assert.match(text, /country: +US \(5 GHz hotspot/);
  assert.doesNotMatch(networkText({ ...n, country: "US" }, false), /warning/);
  assert.match(networkText({ ...n, hotspot_5g: false }, false), /channel: {3}6 \(2\.4 GHz, --channel, hotspot only\)/);
  assert.doesNotMatch(networkText({ ...n, country: "US", band: "24" }, false), /refuses/);
});

test("tg network refuses unknown and incomplete options without repeating a password, and goggles without the network mod", async () => {
  for (const [argv, why] of [
    [["--password=sentinel-passphrase"], /unknown option '--password'/],
    [["--password=prefix'sentinel-passphrase"], /unknown option '--password'/],
    [["--psk"], /option '--psk <value>' argument missing/],
    [["sentinel-passphrase"], /too many arguments/],
  ] as const) {
    const said: string[] = [];
    // the serial comes first: after --psk it would be taken as the password
    assert.equal(await main(["network", "--serial=none", ...argv], (text) => { said.push(text); }), 1, argv.join(" "));
    assert.match(said.join("\n"), why);
    assert.doesNotMatch(said.join("\n"), /sentinel-passphrase/, argv.join(" "));
  }
  assert.throws(() => installedNetwork({}), /no network mod/);
  assert.equal(installedNetwork({ mode: "hotspot" }).mode, "hotspot");
});

