/* Boot start of the flat layout (Goggles N3): /vendor/tg_bootstrap.so, preloaded from
 * /vendor/tg_boot.rc into the stock dji_services_exec binary /system/bin/dji_glasses. init's
 * existing transition puts that in u:r:dji_services:s0, which none of our own files could enter
 * (they are vendor_file); the constructor then replaces the process with `tgd boot`. Only the
 * service in our rc carries the TG_TG_BOOT marker: any other dji_glasses runs normally.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "tg_contract.h"

__attribute__((constructor)) static void tg_boot_bootstrap(void) {
    const char *boot = getenv("TG_TG_BOOT");
    if (!boot || !*boot) return;
    /* tgd's children must not inherit either */
    unsetenv("LD_PRELOAD");
    unsetenv("TG_TG_BOOT");
    execl(TG_FLAT_TGD, "tgd", "boot", (char *)NULL);
    dprintf(2, "tg_bootstrap: exec %s: %s\n", TG_FLAT_TGD, strerror(errno));
    _exit(127);
}
