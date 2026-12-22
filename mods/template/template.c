/*
 * template — the smallest useful tinkerglass mod. Copy this folder to
 * mods/<your_id>/, rename the id in mod.json and TG_MOD, then `tg dev build`
 * and `tg dev push <your_id>` to try it on the goggles (RAM only, gone after a
 * reboot).
 *
 * It shows the things most mods need:
 *   - reading a setting from config/<id>.conf (edited in the web app),
 *   - interposing a libc function (here: logging when a file is opened),
 *   - adding a More-menu entry with a C callback through the menu service,
 *   - a row on the goggles' Home: mod.json "home" declares it, the status file
 *     written here fills it (docs/mods.md, Home).
 *   (Entries that just start a binary need no C at all: see "menu" in a
 *   mod.json such as mods/pcdisplay.)
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

#include "tg.h"
#include "tg_status.h"

TG_MOD("template");

static const tg_host *H;
static int g_watch;               /* setting "watch_opens" */
static int g_count;
static char g_status[256];        /* run/template/status */

/* (A) interpose a libc function; keep it fast, it runs on the UI's threads */
__attribute__((visibility("default"))) int open(const char *path, int flags, ...) {
    va_list ap;
    va_start(ap, flags);
    int mode = (flags & O_CREAT) ? va_arg(ap, int) : 0;
    va_end(ap);
    if (g_watch && path && strstr(path, "extern_bitmap")) TG_LOG(H, TG_DEBUG, "open %s", path);
    return (int)syscall(__NR_openat, AT_FDCWD, path, flags, mode);
}

/* (C) what Home shows: pid and start are this dji_glasses, so the reading ends with the session
 * that wrote it */
static void status_write(void) {
    char text[192], value[40] = "Ready";
    if (g_count) snprintf(value, sizeof value, "Selected %d time%s", g_count, g_count == 1 ? "" : "s");
    int n = tg_status_self(text, sizeof text);
    if (n < 0 || (size_t)n >= sizeof text) return;
    snprintf(text + n, sizeof text - n, "tone=%s\nvalue=%s\ndetail=watch_opens is %s\n",
             g_count ? "green" : "blue", value, g_watch ? "on" : "off");
    if (*g_status && tg_status_store(g_status, text) < 0) TG_LOG(H, TG_WARN, "cannot write %s", g_status);
}

/* (B) a menu entry with a callback */
static void on_select(void *ctx) {
    (void)ctx;
    TG_LOG(H, TG_INFO, "selected %d time(s)", ++g_count);
    status_write();
}

__attribute__((visibility("default"))) int tg_mod_init(const tg_host *host) {
    H = host;
    char v[8], run[200];
    g_watch = H->cfg_get(NULL, "watch_opens", v, sizeof v) > 0 && v[0] == '1';
    if (H->path(TG_PATH_KIND_RUN, NULL, run, sizeof run) > 0) snprintf(g_status, sizeof g_status, "%s/" TG_HOME_STATUS, run);
    status_write();

    const tg_menu_api *menu = H->service_get(TG_SERVICE_MENU, TG_MENU_VERSION);
    if (menu) {
        tg_menu_item it = { .id = "template.hello", .label = "Template", .subtitle = "Writes a log line",
                            .on_select = on_select, .priority = 900 };
        menu->add(&it);
    }
    TG_LOG(H, TG_INFO, "ready (watch_opens=%d)", g_watch);
    return 0;
}
