/*
 * Install transaction. The host uploads an extracted version to the stage dir:
 *
 *   <stage>/index          the index of the new version (see index.h)
 *   <stage>/files/<path>   every file the index lists
 *
 * commit verifies every hash before touching /vendor, writes the new version
 * next to the running one, labels it, swaps `current` atomically and puts
 * /vendor back to read-only. An interruption before the swap leaves the old
 * version in place. The previous version stays until `finalize` (after the
 * new one reported healthy) or `rollback`.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#include "tgd.h"
#include "boot.h"

/* RAM installs (--ram) write into a tmpfs that tgd mounts over the vendor
 * root: no init rc, gone after a reboot. g_ram is set while the vendor root is
 * that tmpfs; then "vendor rw/ro" are no-ops. */
static int g_ram;

static int vendor_rw(void) { return g_ram ? 0 : plat_remount(TG_PATH_VENDOR_MOUNT, 1); }

/* Put /vendor back to read-only and verify it. */
static int vendor_ro_real(void) {
    sync();
    int r = plat_remount(TG_PATH_VENDOR_MOUNT, 0);
    if (r < 0 || plat_is_ro(TG_PATH_VENDOR_MOUNT) != 1) {
        tgc_log('E', "tgd", "/vendor is NOT read-only");
        return -1;
    }
    return 0;
}

/* Always called on the way out of a /vendor write. */
static int vendor_ro(void) { return g_ram ? 0 : vendor_ro_real(); }

/* A directory on /vendor (or in the RAM root), mode and label from the contract. */
static int vendor_dir(const char *real, mode_t mode, const char *label) {
    char why[300];
    int r = tree_dir(real, mode, label, 1, 0, why, sizeof why);
    if (r != 0) tgc_log('E', "tgd", "%s", why);
    return r == 0 ? 0 : -1;
}

/* mkdir -p for the parents of `rel` inside `base`. */
static int make_parents(const char *base, const char *rel) {
    char tmp[TGC_PATH_MAX];
    snprintf(tmp, sizeof tmp, "%s", rel);
    for (char *s = tmp; (s = strchr(s, '/')); s++) {
        *s = 0;
        char d[TGC_PATH_MAX];
        snprintf(d, sizeof d, "%s/%s", base, tmp);
        if (!tgc_is_dir(d) && vendor_dir(d, TG_TREE_VENDOR_MODE, TG_TREE_VENDOR_LABEL) < 0) return -1;
        *s = '/';
    }
    return 0;
}

static void vendor_root(char *out, size_t n) { tgc_path(out, n, TG_PATH_VENDOR_ROOT); }

static long long vendor_free(void) { return plat_free_bytes(TG_PATH_VENDOR_MOUNT); }

/* The install receipt, state/install_id: "<ram|vendor> <id> <dir> <previous|->" for the latest
 * commit. Settle and revert need its ID and dir, so a stale installer acts on nothing. */
static int discard_receipt(void) {
    char p[TGC_PATH_MAX], parent[TGC_PATH_MAX];
    PJ(p, TG_PATH_STATE, TG_FILE_INSTALL_ID);
    if (unlink(p) < 0) return errno == ENOENT ? 0 : -1;
    P(parent, TG_PATH_STATE);
    return tgc_fsync_dir(parent);
}

/* 0 ok; 1 written, but its directory not synced. */
static int save_receipt(const char *id, const char *dir, const char *previous) {
    char p[TGC_PATH_MAX], parent[TGC_PATH_MAX], line[256];
    PJ(p, TG_PATH_STATE, TG_FILE_INSTALL_ID);
    P(parent, TG_PATH_STATE);
    snprintf(line, sizeof line, "%s %s %s %s\n", g_ram ? "ram" : "vendor", id, dir, previous[0] ? previous : "-");
    if (tgc_write_str(p, line) < 0) return -1;
    return tgc_fsync_dir(parent) < 0 ? 1 : 0;
}

static int valid_install_id(const char *s) {
    if (!s || strlen(s) != 32) return 0;
    for (size_t i = 0; i < 32; i++)
        if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return 0;
    return 1;
}

static int new_install_id(char id[33], const char *dir, const char *previous, const char *given) {
    if (given) snprintf(id, 33, "%s", given);
    else {
        unsigned char bytes[16];
        if (getentropy(bytes, sizeof bytes) < 0) return -1;
        for (size_t i = 0; i < sizeof bytes; i++) snprintf(id + 2 * i, 3, "%02x", bytes[i]);
    }
    char p[TGC_PATH_MAX], why[300];
    const char *dirs[] = { TG_PATH_DATA_ROOT, TG_PATH_STATE };
    for (size_t i = 0; i < sizeof dirs / sizeof dirs[0]; i++) {
        tgc_path(p, sizeof p, dirs[i]);
        if (tree_dir(p, TG_TREE_DATA_MODE, TG_TREE_DATA_LABEL, 1, 0, why, sizeof why) < 0) return -1;
    }
    /* test builds with a second receipt slot left it behind; nothing reads it any more */
    PJ(p, TG_PATH_STATE, "install_id.next");
    unlink(p);
    return save_receipt(id, dir, previous);
}

/* 1 if the receipt is for `dir` (and `id`, if given) in this target; `previous` gets its
 * rollback target ("" when settled). */
static int read_receipt(const char *dir, const char *id, char previous[96]) {
    char p[TGC_PATH_MAX], line[256], mode[7], token[33], installed[96], prev[96], extra;
    PJ(p, TG_PATH_STATE, TG_FILE_INSTALL_ID);
    if (tgc_read(p, line, sizeof line) <= 0 || sscanf(line, "%6s %32[0-9a-f] %95s %95s %c", mode, token, installed, prev, &extra) != 4 ||
        strlen(token) != 32 || strcmp(mode, g_ram ? "ram" : "vendor") || strcmp(installed, dir) || (id && strcmp(id, token))) return 0;
    if (!strcmp(prev, "-")) prev[0] = 0;
    else if (prev[0] != 'v' || !tgc_valid_token(prev, 95)) return 0;
    if (previous) strcpy(previous, prev);
    return 1;
}

static int lock_vendor(void) {
    if (tgd_lock_vendor(LOCK_EX) < 0) return -1;
    return signal(SIGIO, SIG_IGN) == SIG_ERR ? -1 : 0;
}

/* Every path we change is built on the vendor root, so it must be a directory, not a symlink;
 * under the vendor lock nothing else can rebind it. 0 ok, 1 absent, -1 otherwise. */
static int check_root(void) {
    char root[TGC_PATH_MAX];
    struct stat st;
    vendor_root(root, sizeof root);
    if (lstat(root, &st) < 0) return errno == ENOENT ? 1 : -1;
    if (S_ISDIR(st.st_mode)) return 0;
    tgc_log('E', "tgd", "%s is not a directory%s", TG_PATH_VENDOR_ROOT, S_ISLNK(st.st_mode) ? " (symlink)" : "");
    return -1;
}

/* Start a RAM install: mount a tmpfs over the vendor root. The mount point
 * must exist on /vendor; creating it (once, empty) is the only /vendor write
 * a RAM install can cause. */
static int enter_ram(char *err, size_t n) {
    char root[TGC_PATH_MAX];
    vendor_root(root, sizeof root);
    int r = check_root();
    if (r < 0) { snprintf(err, n, "%s is not a directory", TG_PATH_VENDOR_ROOT); return -1; }
    if (plat_is_tmpfs(root)) return 0;
    char current[96], previous[96];
    if (tgd_current_dir(current, sizeof current) < 0) { snprintf(err, n, "cannot read current"); return -1; }
    if (current[0] && read_receipt(current, NULL, previous) && previous[0]) {
        snprintf(err, n, "finish or revert the pending real update before starting a RAM try");
        return -1;
    }
    if (r > 0) {
        tgc_log('I', "tgd", "creating the empty mount point %s (one time)", TG_PATH_VENDOR_ROOT);
        if (plat_remount(TG_PATH_VENDOR_MOUNT, 1) < 0) {
            vendor_ro_real();
            snprintf(err, n, "cannot remount /vendor read-write");
            return -1;
        }
        int r = vendor_dir(root, TG_TREE_VENDOR_MODE, TG_TREE_VENDOR_LABEL);
        if (vendor_ro_real() < 0) { snprintf(err, n, "/vendor is NOT read-only"); return -1; }
        if (r < 0) { snprintf(err, n, "cannot create %s", TG_PATH_VENDOR_ROOT); return -1; }
    }
    if (plat_mount_tmpfs(root, TG_LIMIT_RAM_BYTES) < 0) { snprintf(err, n, "cannot mount a tmpfs on %s", TG_PATH_VENDOR_ROOT); return -1; }
    if (vendor_dir(root, TG_TREE_VENDOR_MODE, TG_TREE_VENDOR_LABEL) < 0) {
        plat_umount(root);
        snprintf(err, n, "cannot label the RAM root");
        return -1;
    }
    tgc_log('I', "tgd", "RAM install area mounted on %s", TG_PATH_VENDOR_ROOT);
    return 0;
}

/* Refuse to discard or swap away a USB-aware runtime while run/hub/usb_host remains
 * unresolved after bounded recovery via the current version's hub. 0 clear, -1 unresolved. */
static int usb_recovery_gate(const char *root, const char *cur, char *err, size_t n) {
    char marker[TGC_PATH_MAX];
    PJ(marker, TG_PATH_RUN, TG_FILE_HUB_USB_HOST);
    if (!tgc_exists(marker)) return 0;
    char cur_hub[TGC_PATH_MAX] = "";
    if (cur && cur[0]) snprintf(cur_hub, sizeof cur_hub, "%s/%s/%s", root, cur, TG_FILE_HUB);
    if (cores_usb_restore(cur_hub) < 0) {
        snprintf(err, n, "USB peripheral recovery incomplete (%s still present)", TG_FILE_HUB_USB_HOST);
        return -1;
    }
    return 0;
}

/* End a RAM install (before a real install or an uninstall): stop its
 * session, stock UI back, unmount. What is on /vendor below shows again. 1: done, but init does
 * not report the stock UI running (tgd_stop_to_stock). */
static int leave_ram(char *err, size_t n) {
    char root[TGC_PATH_MAX];
    vendor_root(root, sizeof root);
    if (check_root() < 0) { snprintf(err, n, "%s is not a directory", TG_PATH_VENDOR_ROOT); return -1; }
    if (!plat_is_tmpfs(root)) return 0;
    int stock = tgd_stop_to_stock();
    if (stock < 0) { snprintf(err, n, "the RAM session did not stop"); return -1; }
    char cur[96] = "";
    if (tgd_current_dir(cur, sizeof cur) < 0) cur[0] = 0;
    if (usb_recovery_gate(root, cur, err, n) < 0) return -1;
    if (plat_umount(root) < 0) { snprintf(err, n, "cannot unmount the RAM install"); return -1; }
    tgc_log('I', "tgd", "RAM install removed");
    /* the directory below is another one */
    if (check_root() < 0) { snprintf(err, n, "%s is not a directory", TG_PATH_VENDOR_ROOT); return -1; }
    return stock;
}

/* End a RAM try now, as a restart would: its session stops, the stock UI comes
 * back and the version on /vendor (if any) is current again. */
int cmd_leave_ram(void) {
    char err[200];
    if (lock_vendor() < 0) return tgd_fail("cannot lock /vendor: %s", strerror(errno));
    int was = tgd_is_ram(), rc = leave_ram(err, sizeof err);
    if (rc < 0) return tgd_fail("%s", err);
    g_ram = 0;
    if (rc > 0) {
        tgd_fail("RAM try ended, but the stock UI does not run (init did not start it)");
        return 3;
    }
    puts(was ? "RAM try ended: the stock UI is back; the version on /vendor (if any) is current again" : "no RAM try was running");
    return 0;
}

static int verify_stage(const idx_t *x, const char *stage, long long *total, char *err, int errlen) {
    *total = 0;
    for (int i = 0; i < x->nfiles; i++) {
        char p[TGC_PATH_MAX], hex[65];
        long long size;
        snprintf(p, sizeof p, "%s/files/%s", stage, x->files[i].path);
        if (tgc_sha256_file(p, hex, &size) < 0) {
            snprintf(err, (size_t)errlen, "staged file missing: %s", x->files[i].path);
            return -1;
        }
        if (size != x->files[i].size || strcmp(hex, x->files[i].sha)) {
            snprintf(err, (size_t)errlen, "hash mismatch: %s", x->files[i].path);
            return -1;
        }
        *total += size;
    }
    return 0;
}

static int write_version(const idx_t *x, const char *stage, const char *dst, const char *index_src) {
    if (vendor_dir(dst, TG_TREE_VENDOR_MODE, TG_TREE_VENDOR_LABEL) < 0) return -1;
    for (int i = 0; i < x->nfiles; i++) {
        const idx_file *f = &x->files[i];
        char src[TGC_PATH_MAX], out[TGC_PATH_MAX];
        snprintf(src, sizeof src, "%s/files/%s", stage, f->path);
        snprintf(out, sizeof out, "%s/%s", dst, f->path);
        if (make_parents(dst, f->path) < 0) return -1;
        if (tgc_copy_file(src, out, f->mode) < 0) {
            tgc_log('E', "tgd", "copy %s: %s", f->path, strerror(errno));
            return -1;
        }
        if (plat_set_label(out, idx_label_context(f->label)) < 0) return -1;
    }
    char out[TGC_PATH_MAX];
    snprintf(out, sizeof out, "%s/%s", dst, TG_FILE_INDEX);
    if (tgc_copy_file(index_src, out, 0644) < 0 || plat_set_label(out, TG_LABEL_FILE) < 0) return -1;
    return tgc_fsync_dir(dst);
}

static int prepare_rc(const char *src) {
    char rc[TGC_PATH_MAX], tmp[TGC_PATH_MAX];
    tgc_path(rc, sizeof rc, TG_PATH_BOOT_RC);
    struct stat st;
    if (lstat(rc, &st) == 0) { if (!S_ISREG(st.st_mode)) return -1; }
    else if (errno != ENOENT) return -1;
    if (!src) return 0;
    static char want[16384], have[sizeof want];   /* tgd is one thread; the rc is ~6 KiB */
    long wl = tgc_read(src, want, sizeof want);
    if (wl <= 0 || wl >= (long)sizeof want - 1) return -1;   /* only a whole file is compared */
    if (tgc_read(rc, have, sizeof have) == wl && !memcmp(want, have, (size_t)wl)) return 0;
    snprintf(tmp, sizeof tmp, "%s.new", rc);
    unlink(tmp);
    if (tgc_copy_file(src, tmp, 0644) < 0 || plat_set_label(tmp, TG_LABEL_FILE) < 0) { unlink(tmp); return -1; }
    return 1;
}

static int remove_rc(void) {
    char rc[TGC_PATH_MAX], root[TGC_PATH_MAX];
    tgc_path(rc, sizeof rc, TG_PATH_BOOT_RC);
    if (!tgc_exists(rc)) return 0;
    if (unlink(rc) < 0) return -1;
    tgc_path(root, sizeof root, TG_PATH_VENDOR_ROOT);
    tgc_fsync_dir(root);
    tgc_log('I', "tgd", "removed %s", TG_PATH_BOOT_RC);
    return 0;
}

/* The second half of prepare_rc, once current points at the version (go): its rc is published,
 * or removed when it has none. The prepared copy never stays behind. */
static int finish_rc(int go, int ready, int has_rc) {
    char rc[TGC_PATH_MAX], tmp[TGC_PATH_MAX];
    tgc_path(rc, sizeof rc, TG_PATH_BOOT_RC);
    snprintf(tmp, sizeof tmp, "%s.new", rc);
    int r = !go ? 0 : ready > 0 ? rename(tmp, rc) : !has_rc ? remove_rc() : 0;
    if (ready > 0) unlink(tmp);
    return r;
}

/* -1 not swapped; 1 swapped, but the directory could not be synced. */
static int swap_current(const char *dirname) {
    char root[TGC_PATH_MAX], tmp[TGC_PATH_MAX], cur[TGC_PATH_MAX];
    tgc_path(root, sizeof root, TG_PATH_VENDOR_ROOT);
    snprintf(tmp, sizeof tmp, "%s/.current.new", root);
    tgc_path(cur, sizeof cur, TG_PATH_CURRENT);
    if (!dirname[0]) {
        if (unlink(cur) < 0) return -1;
    } else {
        unlink(tmp);
        if (symlink(dirname, tmp) < 0) return -1;
        if (rename(tmp, cur) < 0) { unlink(tmp); return -1; }
    }
    if (tgc_fsync_dir(root) == 0) return 0;
    tgc_log('E', "tgd", "cannot sync %s: %s", root, strerror(errno));
    return 1;
}

/* A Linux write lease is refused while *any* other open file description exists,
 * including one held only by an executable or mmap. No PID list or /proc access needed. */
static int busy_file(const char *path, const struct stat *st, int type, struct FTW *walk) {
    (void)walk;
    if (type == FTW_D) return 0;
    if (type != FTW_F || !S_ISREG(st->st_mode)) return 1;
    int fd = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return 1;
    int busy = fcntl(fd, F_SETLEASE, F_WRLCK) < 0;
    close(fd);
    return busy;
}

static int busy(const char *path) { return nftw(path, busy_file, 16, FTW_PHYS) != 0; }

/* a commit's unpublished copy */
#define BUILD ".build-"

/* Names of trees no published version uses: an aborted commit's copy, and what earlier builds
 * withdrew (`.tmp-<dir>`, `.retired-<boot id>-<n>-<dir>`). Deleted once idle, like a version. */
static int leftover(const char *s) {
    return !strncmp(s, BUILD, strlen(BUILD)) || !strncmp(s, ".tmp-", 5) || !strncmp(s, ".retired-", 9);
}

static int version_name(const char *s) { return s[0] == 'v' && tgc_valid_token(s, 95); }

/* Delete an idle tree at once: 0 removed, 1 kept (busy), -1 failed. The lease check cannot
 * see an open or exec that resolved a path just before it (docs/architecture.md); under the
 * vendor lock no session launch can, which leaves a stray external exec. */
static int remove_idle(const char *root, const char *name) {
    char p[TGC_PATH_MAX];
    snprintf(p, sizeof p, "%s/%s", root, name);
    if (busy(p)) {
        tgc_log('I', "tgd", "kept %s: cannot prove all its files are idle", name);
        return 1;
    }
    if (tgc_rm_rf(p) < 0) {
        tgc_log('E', "tgd", "cannot remove %s: %s", name, strerror(errno));
        return -1;
    }
    tgc_log('I', "tgd", "removed %s", name);
    return 0;
}

#define PRUNE_VERSIONS 1   /* also idle published versions other than keep1/keep2 */

/* Always deletes idle leftovers. A busy published version keeps its name: a session not yet
 * switched launches from it by absolute path; a later prune deletes it once idle. `kept`
 * counts the busy entries. */
static int prune_versions(const char *keep1, const char *keep2, int flags, int *kept) {
    char root[TGC_PATH_MAX];
    vendor_root(root, sizeof root);
    DIR *d = opendir(root);
    if (!d) {
        if (errno == ENOENT) return 0;
        tgc_log('E', "tgd", "cannot list %s: %s", root, strerror(errno));
        return -1;
    }
    int rc = 0;
    for (;;) {
        errno = 0;
        struct dirent *e = readdir(d);
        if (!e) {
            if (errno) { tgc_log('E', "tgd", "cannot list %s: %s", root, strerror(errno)); rc = -1; }
            break;
        }
        const char *s = e->d_name;
        if (!leftover(s)) {
            if (!(flags & PRUNE_VERSIONS) || !version_name(s)) continue;
            if ((keep1 && !strcmp(s, keep1)) || (keep2 && !strcmp(s, keep2))) continue;
        }
        int r = remove_idle(root, s);
        if (r < 0) rc = -1;
        else if (r > 0 && kept) (*kept)++;
    }
    closedir(d);
    return rc;
}

/* Earlier versions kept the data tree in /data/vendor. On some units init relabels it to
 * vendor_data_file early in the boot (seen on one 01.00.1600 unit, not on another), and `tgd
 * boot` in dji_services then cannot open it; /data/tinkerglass doesn't depend on that.
 * The tree a version before this one left there moves over once: config, data, state and log
 * (run and stage are rebuilt). An entry the new tree already has stays where it is and goes
 * with the old tree. */
static void move_legacy_data(void) {
    char old[TGC_PATH_MAX], from[TGC_PATH_MAX], to[TGC_PATH_MAX];
    tgc_path(old, sizeof old, TG_PATH_LEGACY_DATA_ROOT);
    if (!tgc_is_dir(old)) return;
    static const char *const keep[][2] = {
        { "config", TG_PATH_CONFIG }, { "data", TG_PATH_DATA },
        { "state", TG_PATH_STATE }, { "log", TG_PATH_LOG },
    };
    for (size_t i = 0; i < sizeof keep / sizeof keep[0]; i++) {
        tgc_join(from, sizeof from, old, keep[i][0]);
        tgc_path(to, sizeof to, keep[i][1]);
        if (!tgc_is_dir(from) || tgc_exists(to)) continue;
        if (rename(from, to) < 0)
            tgc_log('W', "tgd", "move %s to %s: %s", from, to, strerror(errno));
    }
    if (tgc_rm_rf(old) < 0) tgc_log('W', "tgd", "cannot remove the old data tree %s", old);
    else tgc_log('I', "tgd", "data tree moved from %s to %s", TG_PATH_LEGACY_DATA_ROOT, TG_PATH_DATA_ROOT);
}

int cmd_commit(const char *stage_arg, int ram, const char *forced_id) {
    char stage[TGC_PATH_MAX], index_src[TGC_PATH_MAX], err[300];
    if (forced_id && !valid_install_id(forced_id)) return tgd_fail("install id must be 32 lowercase hex digits");
    if (lock_vendor() < 0) return tgd_fail("cannot lock /vendor: %s", strerror(errno));
    tgc_path(stage, sizeof stage, stage_arg);
    snprintf(index_src, sizeof index_src, "%s/%s", stage, TG_FILE_INDEX);

    idx_t x;
    if (idx_load(&x, index_src, err, sizeof err) < 0) return tgd_fail("index: %s", err);

    long long total;
    if (verify_stage(&x, stage, &total, err, sizeof err) < 0) { idx_free(&x); return tgd_fail("%s", err); }

    char root[TGC_PATH_MAX], dirname[96], old[96], prev[96] = "", tmp[TGC_PATH_MAX], dst[TGC_PATH_MAX];
    idx_dirname(&x, dirname, sizeof dirname);
    vendor_root(root, sizeof root);
    snprintf(tmp, sizeof tmp, "%s/" BUILD "%s", root, dirname);
    snprintf(dst, sizeof dst, "%s/%s", root, dirname);

    if (ram) {
        if (total > TG_LIMIT_RAM_BYTES / 3) {
            idx_free(&x);
            return tgd_fail("too big for a RAM install (%lld KB)", total / 1024);
        }
        if (plat_is_tmpfs(root) && !tgc_is_dir(dst) && plat_free_bytes(TG_PATH_VENDOR_ROOT) < total + 64 * 1024) {
            idx_free(&x);
            return tgd_fail("the RAM try is full (what it replaced stays until it ends): end it, then retry");
        }
    } else {
        long long need = total + 4 * 1024 * 1024;
        if (vendor_free() < need && plat_is_tmpfs(root)) {
            idx_free(&x);
            return tgd_fail("not enough space on /vendor (%lld KB needed): end the RAM try first "
                            "(restart the goggles or tg dev push --undo), then retry", total / 1024);
        }
        if (vendor_free() < need && check_root() == 0) {
            char cur[96], rollback[96] = "";
            if (tgd_current_dir(cur, sizeof cur) < 0) {
                idx_free(&x);
                return tgd_fail("cannot read %s: %s", TG_PATH_CURRENT, strerror(errno));
            }
            int known = !cur[0] || read_receipt(cur, NULL, rollback);
            if (vendor_rw() == 0) prune_versions(cur, rollback, known ? PRUNE_VERSIONS : 0, NULL);
            if (vendor_ro() < 0) { idx_free(&x); return tgd_fail("/vendor is NOT read-only"); }
        }
        if (vendor_free() < need) {
            idx_free(&x);
            return tgd_fail("not enough space on /vendor (%lld KB needed)", total / 1024);
        }
    }

    /* switch between RAM and /vendor only after the stage is known good */
    if ((ram ? enter_ram(err, sizeof err) : leave_ram(err, sizeof err)) < 0) { idx_free(&x); return tgd_fail("%s", err); }
    g_ram = ram;
    if (tgd_current_dir(old, sizeof old) < 0) {
        idx_free(&x);
        return tgd_fail("cannot read %s: %s", TG_PATH_CURRENT, strerror(errno));
    }
    /* The rollback target `prev` is the last version known good: an unsettled current's own
     * target, else current; none for an identical retry of a settled one. Without a receipt for
     * current its target is unknown, so no other version is deleted. */
    int identical = !strcmp(old, dirname), known = !old[0] || read_receipt(old, NULL, prev);
    if (!identical && (!prev[0] || !strcmp(prev, dirname))) strcpy(prev, old);

    tgc_log('I', "tgd", "commit %s (%d files, %lld KB)%s", dirname, x.nfiles, total / 1024,
            ram ? " to RAM" : "");
    if (vendor_rw() < 0) { idx_free(&x); vendor_ro(); return tgd_fail("cannot remount /vendor read-write"); }

    int fail = 0, has_rc = x.rc[0] != 0;
    const char *what = "";
    if (!fail && vendor_dir(root, TG_TREE_VENDOR_MODE, TG_TREE_VENDOR_LABEL) < 0) { fail = 1; what = "create vendor root"; }
    int same = !fail && tgc_is_dir(dst);   /* identical content is already installed */
    if (!fail && !same) {
        if (tgc_rm_rf(tmp) < 0) {   /* an aborted commit's: never published */
            fail = 1; what = "clear temporary version";
        } else if (write_version(&x, stage, tmp, index_src) < 0 || rename(tmp, dst) < 0) {
            fail = 1; what = "write version";
            tgc_rm_rf(tmp);
        }
        tgc_fsync_dir(root);
    }
    int rc_ready = 0;
    if (!fail && !ram) {
        char rcsrc[TGC_PATH_MAX];
        snprintf(rcsrc, sizeof rcsrc, "%s/%s", dst, x.rc);
        rc_ready = prepare_rc(has_rc ? rcsrc : NULL);
        if (rc_ready < 0) { fail = 1; what = "prepare boot rc"; }
    }
    /* before the receipt creates the new state directory, or the old state would stay behind */
    if (!fail) move_legacy_data();
    char id[33] = "";
    int receipt = fail ? -1 : new_install_id(id, dirname, prev, forced_id);
    if (!fail && receipt != 0) { fail = 1; what = receipt > 0 ? "receipt directory not synced" : "record install ID"; }
    int sw = fail ? -1 : identical ? 0 : swap_current(dirname);
    if (finish_rc(sw >= 0 && !ram, rc_ready, has_rc) < 0) {
        fail = 1;
        what = identical || swap_current(old) == 0 ? "publish boot rc; current unchanged" : "publish boot rc; could not restore current";
    }
    if (!fail && sw) { fail = 1; what = sw > 0 ? "sync current (it is swapped)" : "swap current"; }
    /* the new version is current: a cleanup error is logged, it does not fail the commit */
    if (!fail) prune_versions(dirname, prev, known ? PRUNE_VERSIONS : 0, NULL);
    int ro_fail = vendor_ro() < 0;

    char terr[300] = "";
    if (!fail && tgd_tree_ensure(&x, terr, sizeof terr) != 0) tgc_log('E', "tgd", "data tree: %s", terr);
    if (!fail) {
        char b[300], p[TGC_PATH_MAX];
        tgd_build_id(b, sizeof b);
        strncat(b, "\n", sizeof b - strlen(b) - 1);
        tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_BUILD);
        tgc_write_str(p, b);
        if (!ram && !has_rc && tgd_arm(0, err, sizeof err) < 0) { fail = 1; what = err; }
        tgc_rm_rf(stage);
    }
    idx_free(&x);
    char published[96];
    if ((fail || ro_fail) && receipt >= 0 && tgd_current_dir(published, sizeof published) == 0 && !strcmp(published, dirname)) {
        /* exit 3: the receipt (state/install_id) is this commit's; a host settles or reverts with it */
        tgd_fail("receipt %s published for %s (previous: %s), but %s%s", id, dirname, prev[0] ? prev : "none",
                 fail ? what : "read-only remount failed", ro_fail ? "; /vendor is NOT read-only" : "");
        return 3;
    }
    if (fail) return tgd_fail("commit failed: %s%s", what, ro_fail ? "; /vendor is NOT read-only" : "");
    if (ro_fail) return tgd_fail("installed, but /vendor is NOT read-only");
    /* the install ID, directory and rollback target are in the receipt (state/install_id) */
    printf("installed %s%s (install id %s, previous %s)%s%s\n", dirname, ram ? " in RAM" : "", id, prev[0] ? prev : "none",
           terr[0] ? "; data tree: " : "", terr);
    return 0;
}

int cmd_finalize(const char *expect, const char *id, int arm) {
    char cur[96];
    if (lock_vendor() < 0) return tgd_fail("cannot lock /vendor: %s", strerror(errno));
    g_ram = tgd_is_ram();
    if (check_root() < 0) return tgd_fail("%s is not a directory", TG_PATH_VENDOR_ROOT);
    if (tgd_current_dir(cur, sizeof cur) < 0) return tgd_fail("cannot read %s: %s", TG_PATH_CURRENT, strerror(errno));
    if (!cur[0]) return tgd_fail("nothing installed");
    if (expect && strcmp(cur, expect)) return tgd_fail("current is %s, not %s: a later install replaced it", cur, expect);
    if (id && !read_receipt(cur, id, NULL)) return tgd_fail("a later install replaced it, or the install ID is missing");
    if (expect && !tgd_session_healthy(cur)) return tgd_fail("no healthy session running %s", cur);
    if (id && save_receipt(id, cur, "") != 0) return tgd_fail("cannot mark the version healthy");
    if (!id && discard_receipt() < 0) return tgd_fail("cannot clear the pending install");
    if (vendor_rw() < 0) { vendor_ro(); return tgd_fail("cannot remount /vendor read-write"); }
    int clean = prune_versions(cur, NULL, PRUNE_VERSIONS, NULL) == 0;
    if (vendor_ro() < 0) return tgd_fail("%s/vendor is NOT read-only", clean ? "" : "cleanup failed (see the log); ");
    /* /vendor is read-only again: a cleanup failure is a warning, the install stands */
    char berr[300] = "";
    if (expect && tgd_arm(arm, berr, sizeof berr) < 0) return tgd_fail("%s settled, but boot start: %s", cur, berr);
    printf("kept %s%s%s\n", cur, clean ? "" : "; cleanup failed (see the log)",
           !expect ? "" : arm ? "; boot start armed" : "; boot start off");
    return 0;
}

/* Exit 3 when `current` changed although something failed: a host reads current itself. */
static int rollback_result(int swapped, const char *current, const char *err) {
    if (!err) { printf("rolled back to %s\n", current); return 0; }
    tgd_fail("%s (current: %s)", err, current[0] ? current : "none");
    return swapped ? 3 : 1;
}

int cmd_rollback(const char *from, const char *id, const char *to) {
    char cur[96], other[96] = "", root[TGC_PATH_MAX];
    if (lock_vendor() < 0) return tgd_fail("cannot lock /vendor: %s", strerror(errno));
    g_ram = tgd_is_ram();
    vendor_root(root, sizeof root);
    int r = check_root();
    if (r != 0) return tgd_fail("%s", r > 0 ? "nothing installed" : "the vendor root is not a directory");
    if (tgd_current_dir(cur, sizeof cur) < 0) return tgd_fail("cannot read %s: %s", TG_PATH_CURRENT, strerror(errno));
    if (from && strcmp(cur, from))
        return tgd_fail("current is %s, not %s: a later install replaced it", cur[0] ? cur : "nothing", from);
    char previous[96] = "";
    if (id && !read_receipt(cur, id, previous)) return tgd_fail("a later install replaced it, or the install ID is missing");
    if (to && strcmp(to, previous)) return tgd_fail("not this install's rollback target");
    DIR *d = opendir(root);
    if (!d) return tgd_fail("cannot list %s: %s", root, strerror(errno));
    struct dirent *e;
    int n = 0;
    while ((e = readdir(d))) {
        if (!version_name(e->d_name) || !strcmp(e->d_name, cur) || (to && strcmp(e->d_name, to))) continue;
        snprintf(other, sizeof other, "%s", e->d_name);
        n++;
    }
    closedir(d);
    if (n != 1) return tgd_fail(n ? "more than one other version" : "no previous version to roll back to");
    char path[TGC_PATH_MAX], indexed[96], why[200] = "not a file", rcsrc[TGC_PATH_MAX] = "";
    struct stat st;
    snprintf(path, sizeof path, "%s/%s", root, other);
    if (lstat(path, &st) < 0 || !S_ISDIR(st.st_mode)) return tgd_fail("rollback target is not a directory");
    snprintf(path, sizeof path, "%s/%s/%s", root, other, TG_FILE_INDEX);
    idx_t x;
    /* idx_read: the target runs its own runtime, whose SDK may differ from this one's */
    if (lstat(path, &st) < 0 || !S_ISREG(st.st_mode) || idx_read(&x, path, why, sizeof why) < 0)
        return tgd_fail("invalid index for rollback target %s: %s", other, why);
    idx_dirname(&x, indexed, sizeof indexed);
    if (x.rc[0]) snprintf(rcsrc, sizeof rcsrc, "%s/%s/%s", root, other, x.rc);
    idx_free(&x);
    if (strcmp(indexed, other)) return tgd_fail("index does not match rollback target %s", other);
    if (from && tgd_stop_to_stock() < 0) return tgd_fail("session did not stop");
    if (usb_recovery_gate(root, cur, why, sizeof why) < 0)
        return tgd_fail("%s; not rolling back to %s", why, other);
    if (vendor_rw() < 0) { vendor_ro(); return rollback_result(0, cur, "cannot remount /vendor read-write"); }
    /* the target's own boot rc, as its commit published it: the replaced version's may not fit it */
    int rc_ready = g_ram ? 0 : prepare_rc(rcsrc[0] ? rcsrc : NULL);
    int sw = rc_ready < 0 ? -1 : swap_current(other), rc_fail = rc_ready < 0;
    if (finish_rc(sw >= 0 && !g_ram, rc_ready, rcsrc[0] != 0) < 0) {
        rc_fail = 1;
        if (swap_current(cur) >= 0) sw = -1;
    }
    if (sw == 0 && !rc_fail) {
        if (discard_receipt() < 0) tgc_log('W', "tgd", "could not remove the reverted install's receipt");
        prune_versions(other, NULL, PRUNE_VERSIONS, NULL);
    }
    int ro_fail = vendor_ro() < 0;
    /* as a commit of a version without an rc: no trigger stays armed for a boot rc that is gone */
    char aerr[200] = "";
    int arm_fail = sw >= 0 && !rc_fail && !g_ram && !rcsrc[0] && tgd_arm(0, aerr, sizeof aerr) < 0;
    if (sw < 0)
        return rollback_result(0, cur, rc_fail ? (ro_fail ? "rollback failed: boot rc; /vendor is NOT read-only" : "rollback failed: boot rc")
                                               : (ro_fail ? "rollback failed; /vendor is NOT read-only" : "rollback failed"));
    tgc_log('I', "tgd", "rolled back from %s to %s", cur, other);
    if (rc_fail)
        return rollback_result(1, other, ro_fail ? "rolled back, but the boot rc is not published and /vendor is NOT read-only"
                                                 : "rolled back, but the boot rc is not published");
    if (arm_fail) {
        char msg[300];
        snprintf(msg, sizeof msg, "rolled back, but %s%s", aerr, ro_fail ? "; /vendor is NOT read-only" : "");
        return rollback_result(1, other, msg);
    }
    if (sw > 0 || ro_fail)
        return rollback_result(1, other, sw > 0 && ro_fail ? "rolled back, but not synced and /vendor is NOT read-only"
                                         : sw > 0 ? "rolled back, but current is not synced"
                                                  : "rolled back, but /vendor is NOT read-only");
    return rollback_result(1, other, NULL);
}

/* Everything but busy versions and leftovers; the root itself when nothing stays. */
static int rm_vendor_tree(const char *root, int *left) {
    char cur[TGC_PATH_MAX];
    tgc_path(cur, sizeof cur, TG_PATH_CURRENT);
    int fail = unlink(cur) < 0 && errno != ENOENT;
    if (prune_versions(NULL, NULL, PRUNE_VERSIONS, left) < 0) fail = 1;
    DIR *d = opendir(root);
    if (!d) return -1;
    struct dirent *e;
    while ((e = readdir(d))) {
        const char *s = e->d_name;
        if (!strcmp(s, ".") || !strcmp(s, "..") || version_name(s) || leftover(s)) continue;
        char p[TGC_PATH_MAX];
        snprintf(p, sizeof p, "%s/%s", root, s);
        if (tgc_rm_rf(p) < 0) fail = 1;
    }
    closedir(d);
    if (!*left && rmdir(root) < 0) fail = 1;
    return fail ? -1 : 0;
}

int cmd_uninstall(int purge) {
    if (lock_vendor() < 0) return tgd_fail("cannot lock /vendor: %s", strerror(errno));
    if (tgd_stop_to_stock() < 0) return tgd_fail("session did not stop");

    char err[200], root[TGC_PATH_MAX], cur[96] = "";
    vendor_root(root, sizeof root);
    if (tgd_current_dir(cur, sizeof cur) < 0) cur[0] = 0;
    if (usb_recovery_gate(root, cur, err, sizeof err) < 0) return tgd_fail("%s; not uninstalling", err);
    int was_ram = tgd_is_ram();
    if (leave_ram(err, sizeof err) < 0) return tgd_fail("%s", err);
    g_ram = 0;

    /* the trigger goes first: whatever fails below, the next boot must not try
     * to load an rc that is on its way out */
    int fail = boot_trigger_remove() < 0, ro_fail = 0, left = 0;
    vendor_root(root, sizeof root);
    int r = check_root();
    if (r < 0) return tgd_fail("%s is not a directory", TG_PATH_VENDOR_ROOT);
    if (r == 0) {
        if (vendor_rw() < 0) { vendor_ro(); return tgd_fail("cannot remount /vendor read-write"); }
        if (remove_rc() < 0) fail = 1;
        if (rm_vendor_tree(root, &left) < 0) fail = 1;
        ro_fail = vendor_ro() < 0;
        if (left) tgc_log('I', "tgd", "%d busy version(s) stay on /vendor until idle", left);
    }

    /* user config and data stay unless purged; state, run and the temp folder go (this
     * tgd may run from there: its inode stays) */
    const char *gone[] = { TG_PATH_STATE, TG_PATH_RUN, TG_PATH_TMP };
    for (size_t i = 0; i < sizeof gone / sizeof gone[0]; i++) {
        char p[TGC_PATH_MAX];
        tgc_path(p, sizeof p, gone[i]);
        tgc_rm_rf(p);
    }
    /* what 0.4.0 and earlier kept in the data root, now in the temp folder */
    static const char *const old[] = { "stage", "uploads" };
    for (size_t i = 0; i < sizeof old / sizeof old[0]; i++) {
        char p[TGC_PATH_MAX];
        tgc_join(p, sizeof p, TG_PATH_DATA_ROOT, old[i]);
        tgc_rm_rf(p);
    }
    if (purge) {
        char p[TGC_PATH_MAX];
        tgc_path(p, sizeof p, TG_PATH_DATA_ROOT);
        tgc_rm_rf(p);
        tgc_path(p, sizeof p, TG_PATH_LEGACY_DATA_ROOT);
        tgc_rm_rf(p);
    } else {
        tgc_log('I', "tgd", "uninstalled (config and data kept)");
    }
    if (fail) return tgd_fail("uninstall incomplete%s", ro_fail ? "; /vendor is NOT read-only" : "");
    if (ro_fail) return tgd_fail("uninstalled, but /vendor is NOT read-only");
    printf("removed%s%s", was_ram ? " (and the RAM try)" : "", purge ? " with config and data" : "; config and data kept");
    if (left) printf("; %d version(s) still in use stay on /vendor until idle (the next install deletes them)", left);
    putchar('\n');
    return 0;
}
