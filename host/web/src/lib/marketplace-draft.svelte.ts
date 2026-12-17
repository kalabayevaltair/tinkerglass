import type { InstalledMods } from "#core/mod/installed.ts";
import type { ModMaturity } from "#core/mod/manifest.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import type { TrustRole } from "#core/mod/trust.ts";
import type { CatalogMod } from "./mod-proxy.ts";
import type { MarketplacePreview } from "./app.svelte.ts";

export type CatalogOrigin = "local" | "remote" | "installed" | "updates";
export type CatalogSort = "name" | "stars" | "downloads" | "attestations" | "author";

/** Client-side catalog filter, sort and list state preserved across mod detail navigation. */
export class CatalogDraft {
  mods = $state<CatalogMod[]>([]);
  loaded = $state(false);
  /** Owner of the latest load: a response from an older component instance must not replace it. */
  loadRevision = 0;
  variants = $state<Record<string, string>>({});
  query = $state("");
  origin = $state<CatalogOrigin[]>([]);
  status = $state<ModMaturity[]>([]);
  trust = $state<TrustRole[]>([]);
  sort = $state<CatalogSort>("name");
  preselected = new Set<string>();
  recommendedDone = new Set<string>();

  reset() {
    this.variants = {};
    this.query = "";
    this.origin = [];
    this.status = [];
    this.trust = [];
    this.sort = "name";
    this.preselected.clear();
    this.recommendedDone.clear();
  }
}

/** Installer selection and preview state preserved while inspecting mod detail pages in the same tab. */
export class MarketplaceDraft {
  selectedMods = $state<KnownMod[]>([]);
  selectedLocal = $state<string[]>([]);
  files = $state<File[]>([]);
  remove = $state<string[]>([]);
  preview = $state<MarketplacePreview | null>(null);
  snapshot = $state<InstalledMods | null>(null);
  catalog = new CatalogDraft();
  /** Bumped by every change to the selection: a preview prepared for an older one is dropped. */
  revision = 0;

  invalidate() {
    this.revision++;
    this.preview = null;
  }

  reset() {
    this.revision++;
    this.selectedMods = [];
    this.selectedLocal = [];
    this.files = [];
    this.remove = [];
    this.preview = null;
    this.snapshot = null;
    this.catalog.reset();
  }
}

export const marketplaceDraft = new MarketplaceDraft();
export const modsCatalogDraft = new CatalogDraft();
