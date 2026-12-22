/*
 * tgc — shared helpers for tgd and the loader: paths, files, the ring log,
 * SHA-256. Plain libc (bionic on the device, glibc for the
 * host tests). SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TGC_H
#define TGC_H

#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/types.h>

#include "tg_contract.h"

#define TGC_PATH_MAX 512

/* Map an absolute device path to the real one. On the device this is the
 * identity; host test builds (-DTG_HOST) prefix $TG_ROOT so the whole tree
 * lives in a temp directory. Returns out. */
char *tgc_path(char *out, size_t n, const char *abs);
/* tgc_path of "<dir>/<name>" */
char *tgc_join(char *out, size_t n, const char *dir, const char *name);
/* The installed version's directory: TG_CURRENT_DIR when set (by tgd on the flat layout),
 * else the contract's TG_PATH_CURRENT (/vendor/tinkerglass/current). Cached after first call. */
const char *tgc_current_dir(void);
/* From now on tgc_path maps the data tree (paths.data_root) to the one versions up to 0.3.0 kept
 * (paths.legacy_data_root), if that is the tree in use: it has a state folder, and data_root has
 * none (a commit moves it over) or 0.3.0 or older is installed (a downgrade or a rollback leaves
 * both trees). For the host's server reading an older install (`tinkerglass_link --socket`); checked
 * again at each call. 1 when mapped. */
int tgc_legacy_data(void);

/* The temp folder (paths.tmp): what the ADB shell runs from outside /vendor (a host's server, tgd's
 * copy of itself). Never mapped to the legacy tree. Every user gets its path here. The first of our processes that asks after a boot empties
 * it (under a lock; its own program is kept if it lives inside), so a host starts its server (which
 * asks at once) before it writes anything else there. 0, or -1 with errno. */
int tgc_tmp_dir(char *out, size_t n);
/* name is a host's folder in the temp folder (host-*) changed within limits.tmp_host_fresh_s: another
 * host may be uploading its server there now, so no cleanup removes it. */
int tgc_tmp_fresh_host(const char *dir, const char *name);

int tgc_exists(const char *path);          /* real path */
int tgc_is_dir(const char *path);
long tgc_read(const char *path, char *buf, size_t n);   /* NUL-terminated; -1 on error */
int tgc_write_atomic(const char *path, const void *data, size_t len, mode_t mode);
int tgc_write_str(const char *path, const char *s);     /* atomic, 0644 */
long tgc_read_long(const char *path, long dflt);
int tgc_write_long(const char *path, long v);
int tgc_mkdirs(const char *path, mode_t mode);
int tgc_rm_rf(const char *path);
int tgc_fsync_dir(const char *dir);
int tgc_copy_file(const char *src, const char *dst, mode_t mode);

/* The session's line in run/session (tgd writes it; `version` is the supervisor's build) and the
 * loader's report in run/health; `tgd status` and core.link read them back (state.c). Fields are
 * only ever added at the end: an older tgd reads a newer line. */
#define TGC_SESSION_FMT "mode=%s tgd=%d ui=%d started=%lld healthy=%d dir=%s version=%s"
#define TGC_HEALTH_FMT "pid=%d loaded=%d expected=%d frames=%ld t=%d"

/* 1 if a session (tgd start/boot) currently holds the session lock. */
int tgc_session_running(void);

/* Ask the running session for a reboot, or (off) for the power button's power-off: it stops its
 * part first, then does it (session.c). One request for `tgd power`, core.link and the settings
 * app. 0 when asked; -1 with ESRCH when no session runs (only it may set sys.powerctl). */
int tgc_power_request(int off);

int64_t tgc_now_ms(void);        /* wall clock */
int64_t tgc_mono_ms(void);       /* monotonic, includes suspend */
void tgc_sleep_ms(int ms);
void tgc_iso_time(char *out, size_t n, int64_t ms);

/* Ring log: one line per call, rotated to .1 at TG_LIMIT_LOG_BYTES. Safe to
 * call from several processes (O_APPEND, single write per line). */
void tgc_log(char level, const char *comp, const char *fmt, ...)
    __attribute__((format(printf, 3, 4)));
void tgc_vlog(char level, const char *comp, const char *fmt, va_list ap);
/* Also echo log lines to stderr (tgd commands run from a shell). */
void tgc_log_echo(int on);

/* SHA-256 */
typedef struct { uint32_t s[8]; uint64_t n; uint8_t b[64]; size_t bl; } tgc_sha256;
void tgc_sha256_init(tgc_sha256 *c);
void tgc_sha256_update(tgc_sha256 *c, const void *data, size_t len);
void tgc_sha256_final(tgc_sha256 *c, uint8_t out[32]);
int tgc_sha256_file(const char *path, char hex[65], long long *size);

/* Validation */
int tgc_valid_relpath(const char *p);        /* [A-Za-z0-9._/-], no .., no leading / */
int tgc_valid_token(const char *s, size_t max);  /* [A-Za-z0-9._+-] */

/* ---- mod settings -------------------------------------------------------------------------
 * One implementation for every reader and writer: the loader's cfg_get, the settings app,
 * core.link and `tgd config`. The schema is the installed version's settings file (from each
 * mod.json's config: "<type>\t<mod>\t<key>\t<default>\t<label>[\t<options>]", a field's
 * "live\t<mod>\t<key>" right after it); the values live in config/<mod>.conf as key=value lines,
 * only those set. A value is checked against its field: an unknown enum option, or a bool or
 * number that is not one, becomes the default; numbers are clamped to their range. */
#define TGC_CFG_KEY 40
#define TGC_CFG_VALUE 96
typedef struct {
    char type[8];                        /* bool, int, enum, string */
    char key[TGC_CFG_KEY];
    char def[TGC_CFG_VALUE];
    char label[64];
    char opts[1024];                     /* enum: "a|b|c" (16 options of 60 characters); int: "min|max|step[|unit]" */
    int live;
} tgc_cfg_field;

/* The fields of one mod (of every mod with NULL), in schema order; how many (at most max), -1
 * without a schema. */
int tgc_cfg_fields(const char *mod, tgc_cfg_field *out, int max);
/* One field; 1 found, 0 not. */
int tgc_cfg_field_get(const char *mod, const char *key, tgc_cfg_field *f);
/* The checked form of value v; returns 1 if it was replaced by the default. */
int tgc_cfg_normalize(const tgc_cfg_field *f, const char *v, char *out, size_t n);
/* The effective value: the stored one (checked) or the default; a key that is not in the schema
 * but stored comes back as stored. Its length, or -1 if neither. */
int tgc_cfg_get(const char *mod, const char *key, char *out, size_t n);
/* Read up to 32 keys from one config-file revision. Each out[i] holds n bytes. 0, or -1. */
int tgc_cfg_get_many(const char *mod, int count, const char *const *keys, char *const *out, size_t n);
/* Store some keys of one mod: checked, other lines kept, atomic, under a lock. A key that is not
 * in the schema is refused (bad names it, errno ENOENT). *reload: a changed key is not live.
 * 0, or -1 with errno. */
int tgc_cfg_set(const char *mod, int count, const char *const *keys, const char *const *values,
                int *reload, char *bad, size_t badn);
/* The ids of the mods with settings, '\n'-separated; how many. */
int tgc_cfg_mods(char *out, size_t n);

#endif
