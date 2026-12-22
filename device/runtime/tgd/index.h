/* The installed-set index: a strict, line-based file written by the host
 * planner and checked by tgd. Format (one record per line, single spaces):
 *
 *   tinkerglass-index 1
 *   version <token>
 *   id <8 hex>
 *   sdk <semver>
 *   file <relpath> <mode octal> <label exec|lib|file|config> <sha256> <size>
 *   preload <relpath>          LD_PRELOAD order; the first one is the loader
 *   mod <id> <version> <kind>
 *   dir <name>                 run/<name> and data/<name> dirs to create
 *   boot_rc <relpath>          fixed rc init parses after ctl.loadrc (boot start)
 *
 * The flat layout (TG_FLAT) has absolute paths, as its files lie in /vendor and /data, no labels,
 * and tells the hosts more. Its records that differ (host/core/src/flat.ts writes them):
 *
 *   tinkerglass-flat 1
 *   file <vendor|data> <path> <mode octal> <sha256> <size>
 *   preload <path> <path in the bundle>
 *   layout|data|boot_so <value>        not used here
 *
 * Unknown record types, duplicates, bad paths or missing references make the
 * whole index invalid. SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef INDEX_H
#define INDEX_H

#include "tg_contract.h"

#define IDX_MAX_FILES TG_LIMIT_MAX_FILES
#define IDX_MAX_PRELOAD 32
#define IDX_MAX_MODS 64
#define IDX_TOKEN 64

typedef struct {
    char path[TG_LIMIT_MAX_PATH + 1];
    unsigned mode;
    char label[16];
    char sha[65];
    long long size;
} idx_file;

typedef struct {
    char id[IDX_TOKEN];
    char version[IDX_TOKEN];
    char kind[16];
} idx_mod;

typedef struct {
    char version[IDX_TOKEN];
    char id[16];
    char sdk[IDX_TOKEN];
    int nfiles;
    idx_file *files;          /* heap, IDX_MAX_FILES */
    int npreload;
    char preload[IDX_MAX_PRELOAD][TG_LIMIT_MAX_PATH + 1];
    int nmods;
    idx_mod mods[IDX_MAX_MODS];
    int ndirs;
    char dirs[IDX_MAX_MODS][IDX_TOKEN];
    char rc[TG_LIMIT_MAX_PATH + 1];   /* empty: no boot start */
} idx_t;

#ifdef TG_FLAT
#define IDX_HEADER "tinkerglass-flat"
#define IDX_LOADER TG_FLAT_LOADER
#define IDX_TGD TG_FLAT_TGD
#else
#define IDX_HEADER "tinkerglass-index"
#define IDX_LOADER TG_FILE_LOADER
#define IDX_TGD TG_FILE_TGD
#endif

/* Parse; returns 0 or -1 with a message in err. */
int idx_load(idx_t *x, const char *path, char *err, int errlen);
/* idx_load without the SDK check: for reading what an install of any version is (status). */
int idx_read(idx_t *x, const char *path, char *err, int errlen);
void idx_free(idx_t *x);
const idx_file *idx_find(const idx_t *x, const char *relpath);
/* The SELinux context for a label key, or NULL */
const char *idx_label_context(const char *key);
/* Directory name of this version under the vendor root: v<version>-<id> */
void idx_dirname(const idx_t *x, char *out, int n);

#endif
