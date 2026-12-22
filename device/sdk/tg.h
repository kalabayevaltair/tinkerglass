/*
 * tg.h — the tinkerglass mod SDK. The only header a mod includes.
 *
 * A mod that runs inside dji_glasses is a shared library built against bionic
 * (Android NDK, API 28). It must:
 *   - declare itself with TG_MOD("<id>");
 *   - export `int tg_mod_init(const tg_host *host)` with default visibility (mods
 *     build with -fvisibility=hidden), called once by the loader,
 *     in preload order, before dji_glasses' main();
 *   - not use constructors for setup (their order relative to the loader is not
 *     defined); do everything in tg_mod_init;
 *   - keep hooks fast: they run on the UI's threads.
 *
 * Everything else (logging, config, paths, the menu, the display) goes through
 * the tg_host table, so mods never hard-code device paths.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_H
#define TG_H

#include "tg_contract.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Declare the mod: id and SDK version, read by the loader with dlsym. */
#define TG_MOD(id_) \
    __attribute__((visibility("default"))) const char tg_mod_id[] = id_; \
    __attribute__((visibility("default"))) const int tg_mod_sdk_major = TG_SDK_MAJOR; \
    __attribute__((visibility("default"))) const int tg_mod_sdk_minor = TG_SDK_MINOR; \
    __attribute__((visibility("default"))) const int tg_mod_sdk_patch = TG_SDK_PATCH

/* Log levels */
#define TG_DEBUG 'D'
#define TG_INFO  'I'
#define TG_WARN  'W'
#define TG_ERROR 'E'

/* Path kinds for tg_host.path() */
enum tg_path_kind {
    TG_PATH_KIND_RUN = 1,    /* run/<mod>/    cleared on every start, RAM-like scratch */
    TG_PATH_KIND_DATA = 2,   /* data/<mod>/   user data, survives updates */
    TG_PATH_KIND_CONFIG = 3, /* config/<mod>.conf  key=value settings (read with cfg_get) */
    TG_PATH_KIND_FILES = 4,  /* the mod's installed files (read-only, /vendor) */
};

typedef struct tg_host {
    const char *sdk;         /* TG_SDK_VERSION of the loader */
    const char *mod_id;      /* this mod's id */

    /* Append one line to the shared ring log. Rate-limited; never blocks long. */
    void (*log)(char level, const char *component, const char *fmt, ...)
        __attribute__((format(printf, 3, 4)));

    /* Read config key of `mod` (NULL = this mod): the stored value, checked against the mod's
     * config in mod.json (an unknown choice or a bad number gives the default, numbers stay in
     * their range), or the default when it is not set. Returns length, or -1 if the key is
     * neither set nor in the schema. Reads the file each time: call it when the value is used. */
    int (*cfg_get)(const char *mod, const char *key, char *out, int outlen);

    /* Absolute path for `kind` of `mod` (NULL = this mod). Returns length or -1. */
    int (*path)(int kind, const char *mod, char *out, int outlen);

    /* Service registry: core modules register versioned APIs, mods look them up.
     * get() returns NULL when the service is missing or its version is older. */
    int (*service_register)(const char *name, int version, const void *api);
    const void *(*service_get)(const char *name, int version);

    /* Read several effective values from one config-file revision. Each output
     * points to an outlen-byte buffer. Returns 0, or -1 if a key is unavailable. */
    int (*cfg_get_many)(const char *mod, int count, const char *const *keys,
                        char *const *out, int outlen);
} tg_host;

/* Every mod exports this. Return 0 on success, negative on failure (logged;
 * the mod counts as not loaded and the start is reported unhealthy). */
int tg_mod_init(const tg_host *host);

/* Optional: called when this mod's settings (TG_CHANGED_CONFIG) or the files in its data folder
 * (TG_CHANGED_DATA: added, replaced or removed) changed, by the app, the CLI or the goggles'
 * settings screen. Runs on the loader's watcher thread, never the UI thread; a few hundred ms
 * after the change. */
#define TG_CHANGED_CONFIG 1
#define TG_CHANGED_DATA 2
void tg_mod_changed(int what);

#define TG_LOG(h, lvl, ...) ((h)->log((lvl), (h)->mod_id, __VA_ARGS__))

/* ---- core.menu ------------------------------------------------------- */

#define TG_SERVICE_MENU "menu"
#define TG_MENU_VERSION 1

typedef struct tg_menu_item {
    const char *id;          /* unique key */
    const char *label;       /* first line */
    const char *subtitle;    /* second line or NULL */
    const char *icon_path;   /* NC01 RGBA icon file or NULL */
    void (*on_select)(void *ctx);
    void *ctx;
    int priority;            /* lower = higher up */
} tg_menu_item;

typedef struct tg_menu_api {
    /* Add or replace an entry (by id). Copied; strings may be temporary. */
    int (*add)(const tg_menu_item *item);
    int (*remove)(const char *id);
} tg_menu_api;

/* ---- core.display ---------------------------------------------------- */

#define TG_SERVICE_DISPLAY "display"
#define TG_DISPLAY_VERSION 3

typedef struct tg_display_api {
    unsigned long (*frames)(void);   /* frames the GUI pushed since start */
    int (*gui_plane)(void);          /* GUI plane id, -1 until the first frame */
    int (*gui_hidden)(void);         /* 1 while an app hides the GUI (its lease at alpha 0) */
    /* Version 2. Run fn(arg) once on the UI's own thread (Embedded Wizard is not thread-safe:
     * DJI's widget objects may only be touched there), soon: between two batches of the UI's
     * signals. From any thread; fn must not block. 0 = queued, -1 = queue full. */
    int (*ui_post)(void (*fn)(void *arg), void *arg);
    /* Version 3. UI thread only: 1 while the overlay card is on the screen (not under a menu, the quick bar or a popup). */
    int (*overlay_shown)(void);
} tg_display_api;

#ifdef __cplusplus
}
#endif
#endif /* TG_H */
