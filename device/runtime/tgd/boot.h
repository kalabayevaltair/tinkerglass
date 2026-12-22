/* Boot trigger: the one-shot saved command in /cache/upgrade_test that makes
 * init parse /vendor/tinkerglass/boot.rc on the next boot, and the gates that
 * keep the platform out of boots it does not belong in.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef BOOT_H
#define BOOT_H

#include <stddef.h>

/* The fixed command upgrade_test runs (compiled in, never read from a file). */
const char *boot_payload(void);

/* 1 when this boot must not start the platform (charger boot, aging mode, or a
 * bootmode we cannot read); the reason goes to why. */
int boot_mode_skip(char *why, size_t n);

/* 1 when both trigger files are present, intact and carry our command. */
int boot_trigger_present(void);
/* 0 when this domain may not read the trigger files (the ADB shell where SELinux stays enforcing:
 * /cache is cache_file); boot_trigger_present() then says nothing. */
int boot_trigger_readable(void);
/* Plant (merge) both files for the next boot and verify them by reading back.
 * 0 ok, -1 with a reason in the log, BOOT_TRIGGER_FOREIGN when a saved command
 * that is not ours is pending (it is never overwritten). */
#define BOOT_TRIGGER_FOREIGN (-2)
int boot_trigger_plant(void);
/* Plant unless our trigger is already in place (no flash write then). */
int boot_trigger_ensure(void);
/* Remove our command from both files, keeping other tags; a pending command
 * that is not ours is left alone. 0 ok. */
int boot_trigger_remove(void);

#endif
