// After the control link went, the page connects again in the default order (app.svelte.ts,
// fallBack); it returns to the link once the mods run again (backToLink).

/** Back from ADB to the link: the tinkerglass USB mode with the mods running, and nothing that
 *  keeps ADB (goggles that speak an older protocol). */
export const linkCanTakeOver = (o: { running: boolean; usbActive: boolean; outdated: boolean }) =>
  o.running && o.usbActive && !o.outdated;
