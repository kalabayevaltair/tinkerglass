import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ATTESTATIONS_WRITE_SCOPE } from "../../proxy/src/admin-auth.ts";
import { parseAttestationBundle } from "../../core/src/mod/attestation.ts";
import { modSource } from "../../core/src/mod/source.ts";
import { archiveStatement, SIGSTORE, signStatement, tokenSubject, VOUCH_PREDICATE } from "../../core/src/sigstore-sign.ts";
import { authOptions, authorization, proxyUrl, requestProxy, type AuthOpts } from "./mod-proxy-admin.ts";
import { modReader, modSelection, modVariantOptions, type ModVariantOpts } from "./mod-reader.ts";
import { interactiveIdToken } from "./oidc.ts";
import { act, mod } from "./registry.ts";
import { Option } from "commander";
import proxyContract from "../../../contract/mod-proxy.json" with { type: "json" };

function openBrowser(url: string) {
  const [command, ...args] = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["cmd", "/c", "start", "", url.replace(/&/g, "^&")] : ["xdg-open", url];
  spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

interface AttestOpts extends AuthOpts, ModVariantOpts {
  out?: string;
  upload: boolean;
  identityToken?: string;
  oidcProvider?: keyof typeof SIGSTORE.connectors;
  browser: boolean;
}

const attest = mod.command("attest").description("sign a mod release with your own identity (sign in with GitHub, Google or Microsoft through Sigstore) and upload the attestation to the mod proxy")
  .argument("<repository>", "mod repository URL");
modVariantOptions(attest);
attest
  .option("--out <file>", "also write the attestation bundle here")
  .addOption(new Option("--no-upload", "only write the bundle, don't upload it").conflicts(["url", "key", "token"]));
// the proxy takes bundles that verify from anyone; an admin key or token also lets it keep ones it cannot verify
authOptions(attest);
attest
  .addOption(new Option("--identity-token <jwt>", "sign with this OIDC identity token instead of signing in").env("SIGSTORE_ID_TOKEN"))
  .addOption(new Option("--oidc-provider <name>", "identity provider to sign in with").choices(Object.keys(SIGSTORE.connectors)))
  .option("--no-browser", "print the sign-in URL instead of opening the browser")
  .action(act<AttestOpts>(async ({ opts, args, out, json }) => {
    // progress is for people; with --json the result is the only line on stdout and the sign-in URL goes to stderr
    const say = (line: string) => { if (!json) out(line); };
    const withToken = opts.key !== undefined || opts.token !== undefined;
    const push = opts.upload ? opts.url ?? proxyContract.public_url : undefined;
    const provider = opts.oidcProvider;
    const selection = modSelection(opts);
    const source = modSource(args[0]);

    // reading through the proxy that is pushed to also caches the release there, which its upload route needs
    const release = await modReader({ allowUntrusted: true, modProxy: push })(source, selection?.tag, selection);
    const manifest = release.mod.meta.manifest;
    say(`${manifest.id} ${manifest.version} ${release.tag} sha256:${release.digest}`);

    let token = opts.identityToken;
    if (!token) {
      say(opts.browser ? "opening the browser to sign in…" : "open the sign-in URL below");
      token = await interactiveIdToken({
        issuer: SIGSTORE.oidcIssuer, clientId: SIGSTORE.oidcClientId, connector: provider ? SIGSTORE.connectors[provider] : undefined,
        open: (url) => {
          if (json) process.stderr.write(`sign-in: ${url}\n`); else say(`sign-in: ${url}`);
          if (opts.browser) openBrowser(url);
        },
      });
    }
    const identity = tokenSubject(token);
    say(`signing as ${identity}`);

    const bundle = await signStatement(
      archiveStatement({ name: "tinkerglass-mod.zip", sha256: release.digest }, VOUCH_PREDICATE, {
        repository: source.url, tag: release.tag, mod: manifest.id, version: manifest.version,
      }), token);
    parseAttestationBundle(bundle, release.digest);
    const text = JSON.stringify(bundle);

    const written = opts.out ? resolve(opts.out) : undefined;
    if (written) writeFileSync(written, `${text}\n`, { flag: "wx" });
    let uploaded = false;
    if (push !== undefined) {
      const path = `/repos/github.com/${source.owner}/${source.repo}/-/releases/${encodeURIComponent(release.tag)}` +
        `/mods/${encodeURIComponent(manifest.id)}/variants/${release.digest}/attestations`;
      await requestProxy(proxyUrl(push, path), "POST", withToken ? authorization(opts, ATTESTATIONS_WRITE_SCOPE) : undefined, text, () => {});
      uploaded = true;
    }
    out(uploaded ? `uploaded to ${push}${written ? `, saved to ${written}` : ""}`
      : written ? `saved to ${written}` : text, {
      ok: true, identity, source: source.url, tag: release.tag, mod: manifest.id, sha256: release.digest,
      uploaded, ...(written ? { path: written } : {}), bundle,
    });
  }));

