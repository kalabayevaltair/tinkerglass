/* SPDX-License-Identifier: AGPL-3.0-or-later */
#include "plat.h"

#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#include "tgc.h"

#ifndef TG_HOST
#include <linux/input.h>
#include <sys/system_properties.h>
#include <sys/vfs.h>
#include <sys/xattr.h>
#define TMPFS_MAGIC_ 0x01021994
#endif

int plat_service(const char *name, int start) {
#ifdef TG_FLAT
    /* what DJI's own rc starts and stops the stock UI by; ctl.* needs permissive */
    if (!strcmp(name, TG_INIT_UI_SERVICE)) return plat_prop_set(TG_INIT_TRIGGER_PROPERTY, start ? "1" : "0");
#endif
    return plat_prop_set(start ? "ctl.start" : "ctl.stop", name);
}

int plat_service_state(const char *name, char *out, size_t n) {
    char prop[128];
    snprintf(prop, sizeof prop, "init.svc.%s", name);
    return plat_prop_get(prop, out, n);
}

#ifndef TG_HOST
/* ---- device ------------------------------------------------------------- */

int plat_prop_get(const char *name, char *out, size_t n) {
    char v[PROP_VALUE_MAX];
    int len = __system_property_get(name, v);
    if (len < 0) len = 0;
    snprintf(out, n, "%s", v);
    return len;
}

int plat_prop_set(const char *name, const char *value) {
    return __system_property_set(name, value) == 0 ? 0 : -1;
}

int plat_remount(const char *mountpoint, int rw) {
    unsigned long flags = MS_REMOUNT | (rw ? 0 : MS_RDONLY);
    if (mount(NULL, mountpoint, NULL, flags, NULL) == 0) return 0;
    tgc_log('E', "tgd", "remount %s %s failed: %s", mountpoint, rw ? "rw" : "ro", strerror(errno));
    return -1;
}

int plat_is_ro(const char *mountpoint) {
    struct statvfs st;
    if (statvfs(mountpoint, &st) < 0) return -1;
    return (st.f_flag & ST_RDONLY) ? 1 : 0;
}

int plat_self_context(char *out, size_t n) {
    int fd = open("/proc/self/attr/current", O_RDONLY | O_CLOEXEC);
    if (fd < 0) { out[0] = 0; return -1; }
    ssize_t r = read(fd, out, n - 1);
    close(fd);
    if (r <= 0) { out[0] = 0; return -1; }
    out[r] = 0;
    out[strcspn(out, "\n")] = 0;
    return 0;
}

int plat_set_label(const char *path, const char *label) {
    if (lsetxattr(path, "security.selinux", label, strlen(label) + 1, 0) == 0) return 0;
    tgc_log('E', "tgd", "label %s as %s failed: %s", path, label, strerror(errno));
    return -1;
}

int plat_get_label(const char *path, char *out, size_t n) {
    if (n < 2) return -1;
    ssize_t r = lgetxattr(path, "security.selinux", out, n - 1);
    if (r <= 0) return -1;
    out[r] = 0;
    while (r > 0 && out[r - 1] == 0) r--;   /* the kernel includes the NUL */
    return (int)r;
}

int plat_is_tmpfs(const char *path) {
    struct statfs st;
    return statfs(path, &st) == 0 && (unsigned long)st.f_type == TMPFS_MAGIC_;
}

int plat_mount_tmpfs(const char *path, long bytes) {
    char opts[64];
    snprintf(opts, sizeof opts, "mode=%o,size=%ld", TG_TREE_VENDOR_MODE, bytes);
    /* not nosuid: the kernel refuses a domain change on exec from a nosuid mount, and a RAM try
     * must run in the boot domain like /vendor (which isn't nosuid either). No setuid files:
     * tgd sets every mode itself (0755/0644). */
    if (mount("tmpfs", path, "tmpfs", MS_NODEV, opts) == 0) return 0;
    tgc_log('E', "tgd", "mount tmpfs on %s failed: %s", path, strerror(errno));
    return -1;
}

int plat_umount(const char *path) {
    if (umount2(path, MNT_DETACH | UMOUNT_NOFOLLOW) == 0) return 0;
    tgc_log('E', "tgd", "umount %s failed: %s", path, strerror(errno));
    return -1;
}

long long plat_free_bytes(const char *mountpoint) {
    struct statvfs st;
    if (statvfs(mountpoint, &st) < 0) return LLONG_MAX;
    return (long long)st.f_bavail * (long long)st.f_frsize;
}

#define BITS_LONG (sizeof(long) * 8)
#define NLONGS(x) (((x) + BITS_LONG - 1) / BITS_LONG)
static int test_bit(int bit, const unsigned long *a) {
    return (a[bit / BITS_LONG] >> (bit % BITS_LONG)) & 1;
}

/* The bypass key during a window. EVIOCGKEY reads the held state, but under
 * enforcing dji_services may only use EVIOCGVERSION/EVIOCGNAME on these nodes
 * (labeled `device`, an ioctl allowlist), and they have no autorepeat (EV=3).
 * So any event of the key during the window counts too: a tap, or the release
 * of a key that was held since power-on. EVIOCGKEY is tried once per device,
 * so a denial is logged once, not on every poll. */
int plat_key_bypass(int code, long window_ms) {
    enum { MAXDEV = 16 };
    int fds[MAXDEV], state_ok[MAXDEV], n = 0, hit = 0;
    unsigned long state[NLONGS(KEY_MAX + 1)];
    DIR *d = opendir(TG_PATH_INPUT_DIR);
    if (!d) return 0;
    struct dirent *e;
    while (n < MAXDEV && (e = readdir(d))) {
        if (strncmp(e->d_name, "event", 5) != 0) continue;
        char p[64];
        snprintf(p, sizeof p, "%s/%s", TG_PATH_INPUT_DIR, e->d_name);
        int fd = open(p, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
        if (fd < 0) continue;
        memset(state, 0, sizeof state);
        state_ok[n] = ioctl(fd, EVIOCGKEY(sizeof state), state) >= 0;
        if (state_ok[n] && test_bit(code, state)) hit = 1;
        fds[n++] = fd;
    }
    closedir(d);
    int64_t end = tgc_mono_ms() + window_ms;
    while (!hit) {
        for (int i = 0; i < n && !hit; i++) {
            struct input_event ev;
            while (!hit && read(fds[i], &ev, sizeof ev) == (ssize_t)sizeof ev)
                if (ev.type == EV_KEY && ev.code == code) hit = 1;
            if (!hit && state_ok[i]) {
                memset(state, 0, sizeof state);
                if (ioctl(fds[i], EVIOCGKEY(sizeof state), state) >= 0 && test_bit(code, state)) hit = 1;
            }
        }
        if (hit || tgc_mono_ms() >= end) break;
        tgc_sleep_ms(50);
    }
    for (int i = 0; i < n; i++) close(fds[i]);
    return hit;
}

#else
/* ---- host tests: properties, mounts and keys are files under $TG_ROOT --- */

static void prop_path(char *out, size_t n, const char *name) {
    char abs[TGC_PATH_MAX];
    snprintf(abs, sizeof abs, "/props/%s", name);
    tgc_path(out, n, abs);
}

int plat_prop_get(const char *name, char *out, size_t n) {
    char p[TGC_PATH_MAX];
    prop_path(p, sizeof p, name);
    long r = tgc_read(p, out, n);
    if (r <= 0) { if (n) out[0] = 0; return 0; }
    if (out[r - 1] == '\n') out[--r] = 0;
    return (int)r;
}

int plat_prop_set(const char *name, const char *value) {
    char p[TGC_PATH_MAX], dir[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, "/props");
    tgc_mkdirs(dir, 0755);
#ifdef TG_FLAT
    if (!strcmp(name, TG_INIT_TRIGGER_PROPERTY)) return plat_prop_set(strcmp(value, "1") ? "ctl.stop" : "ctl.start", TG_INIT_UI_SERVICE);
#endif
    /* simulated init: ctl.start/ctl.stop flip init.svc.<name> */
    if (!strcmp(name, "ctl.start") || !strcmp(name, "ctl.stop")) {
        char svc[160];
        snprintf(svc, sizeof svc, "init.svc.%s", value);
        prop_path(p, sizeof p, svc);
        tgc_write_str(p, !strcmp(name, "ctl.start") ? "running" : "stopped");
        /* record the request for tests */
        char log[TGC_PATH_MAX], line[256];
        tgc_path(log, sizeof log, "/props/ctl.log");
        snprintf(line, sizeof line, "%s %s\n", name, value);
        int fd = open(log, O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (fd >= 0) { ssize_t w = write(fd, line, strlen(line)); (void)w; close(fd); }
        return 0;
    }
    prop_path(p, sizeof p, name);
    return tgc_write_str(p, value);
}

static void mount_flag(char *out, size_t n, const char *mountpoint) {
    char abs[TGC_PATH_MAX];
    snprintf(abs, sizeof abs, "/mounts%s.rw", mountpoint);
    tgc_path(out, n, abs);
}

int plat_remount(const char *mountpoint, int rw) {
    char p[TGC_PATH_MAX], dir[TGC_PATH_MAX];
    char rofail[TGC_PATH_MAX];
    tgc_path(rofail, sizeof rofail, "/mounts/ro-fail");
    if (getenv("TG_TEST_REMOUNT_FAIL") || (!rw && tgc_exists(rofail))) return -1;
    mount_flag(p, sizeof p, mountpoint);
    snprintf(dir, sizeof dir, "%s", p);
    *strrchr(dir, '/') = 0;
    tgc_mkdirs(dir, 0755);
    {
        char log[TGC_PATH_MAX], line[TGC_PATH_MAX + 8];
        tgc_path(log, sizeof log, "/mounts/remount.log");
        snprintf(line, sizeof line, "%s %s\n", mountpoint, rw ? "rw" : "ro");
        int fd = open(log, O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (fd >= 0) { ssize_t w = write(fd, line, strlen(line)); (void)w; close(fd); }
    }
    if (rw) return tgc_write_str(p, "rw");
    unlink(p);
    return 0;
}

int plat_is_ro(const char *mountpoint) {
    char p[TGC_PATH_MAX];
    mount_flag(p, sizeof p, mountpoint);
    return tgc_exists(p) ? 0 : 1;
}

int plat_self_context(char *out, size_t n) { snprintf(out, (size_t)n, "host"); return 0; }

int plat_set_label(const char *path, const char *label) {
    (void)path; (void)label;
    return 0;
}

int plat_get_label(const char *path, char *out, size_t n) {
    (void)path; (void)out; (void)n;
    return -1;
}

/* path is a real (host) path; the marker and the underlay are named after the device path */
static void mount_file(char *out, size_t n, const char *path, const char *suffix) {
    char abs[TGC_PATH_MAX];
    const char *root = getenv("TG_ROOT");
    const char *dev = path;
    if (root && *root && !strncmp(path, root, strlen(root))) dev = path + strlen(root);
    snprintf(abs, sizeof abs, "/mounts%s%s", dev, suffix);
    tgc_path(out, n, abs);
}

int plat_is_tmpfs(const char *path) {
    char p[TGC_PATH_MAX];
    mount_file(p, sizeof p, path, ".tmpfs");
    return tgc_exists(p);
}

int plat_mount_tmpfs(const char *path, long bytes) {
    char p[TGC_PATH_MAX], under[TGC_PATH_MAX], dir[TGC_PATH_MAX];
    if (getenv("TG_TEST_MOUNT_FAIL")) return -1;
    mount_file(p, sizeof p, path, ".tmpfs");
    mount_file(under, sizeof under, path, ".under");
    snprintf(dir, sizeof dir, "%s", p);
    *strrchr(dir, '/') = 0;
    tgc_mkdirs(dir, 0755);
    if (rename(path, under) < 0 || mkdir(path, 0755) < 0) return -1;
    char v[32];
    const char *test = getenv("TG_TEST_RAM_BYTES");
    snprintf(v, sizeof v, "%ld\n", test ? atol(test) : bytes);
    return tgc_write_str(p, v);
}

/* A tmpfs takes its content with it; what it covered shows again. */
int plat_umount(const char *path) {
    char p[TGC_PATH_MAX], under[TGC_PATH_MAX];
    mount_file(p, sizeof p, path, ".tmpfs");
    mount_file(under, sizeof under, path, ".under");
    if (!tgc_exists(p) || tgc_rm_rf(path) < 0) return -1;
    if (tgc_exists(under) && rename(under, path) < 0) return -1;
    return unlink(p);
}

/* `hidden`: a simulated tmpfs counts as what it hides (for the filesystem below it) */
static long long tree_bytes(const char *p, int hidden) {
    struct stat st;
    if (lstat(p, &st) < 0) return 0;
    if (!S_ISDIR(st.st_mode)) return S_ISREG(st.st_mode) ? st.st_size : 0;
    char c[TGC_PATH_MAX];
    if (hidden && plat_is_tmpfs(p)) {
        mount_file(c, sizeof c, p, ".under");
        return tree_bytes(c, 1);
    }
    DIR *d = opendir(p);
    if (!d) return 0;
    long long sum = 0;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        snprintf(c, sizeof c, "%s/%s", p, e->d_name);
        sum += tree_bytes(c, 1);
    }
    closedir(d);
    return sum;
}

long long plat_free_bytes(const char *mountpoint) {
    char p[TGC_PATH_MAX], m[TGC_PATH_MAX];
    tgc_path(p, sizeof p, mountpoint);
    if (plat_is_tmpfs(p)) {
        mount_file(m, sizeof m, p, ".tmpfs");
        return tgc_read_long(m, 0) - tree_bytes(p, 0);
    }
    const char *cap = getenv("TG_TEST_VENDOR_BYTES");
    if (cap) return atoll(cap) - tree_bytes(p, 1);
    struct statvfs st;
    if (statvfs(p, &st) < 0) return LLONG_MAX;
    return (long long)st.f_bavail * (long long)st.f_frsize;
}

int plat_key_bypass(int code, long window_ms) {
    (void)window_ms;
    const char *k = getenv("TG_TEST_KEY_HELD");
    return k && atoi(k) == code;
}
#endif
