// The little the layout needs to know about the connection (the firmware warning on every
// page); app.svelte.ts and the demo set it.
import type { FirmwareInfo } from "#core/contract.ts";

export const connection = $state<{ connected: boolean; fw: FirmwareInfo | null }>({ connected: false, fw: null });
