import type { IconName } from "#web/components/Icon.svelte";

const MOD_ICONS = new Map<string, IconName>([
  ["pcdisplay", "monitor"],
  ["background", "image"],
  ["sounds", "bolt"],
  ["osd_fonts", "type"],
  ["analog", "radio"],
  ["network", "wifi"],
  ["screencast", "cast"],
  ["aircraft_list", "plane"],
]);

/** Resolve the icon for a mod ID, defaulting to a generic puzzle icon. */
export function modIcon(id: string): IconName {
  return MOD_ICONS.get(id) ?? "puzzle";
}
