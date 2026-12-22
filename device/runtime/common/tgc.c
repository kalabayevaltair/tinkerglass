/* tgc — shared helpers. SPDX-License-Identifier: AGPL-3.0-or-later */
#include "tgc.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

/* ---- paths ---------------------------------------------------------------- */

static volatile int g_legacy_data;   /* tgc_legacy_data: the data tree is the one of 0.3.0 and older */

static char *map_path(char *out, size_t n, const char *abs, int legacy) {
    char mapped[TGC_PATH_MAX];
    size_t l = sizeof TG_PATH_DATA_ROOT - 1;
    size_t t = sizeof TG_PATH_TMP - 1;       /* the temp folder is the host's, whatever is installed */
    int tmp = !strncmp(abs, TG_PATH_TMP, t) && (abs[t] == '/' || !abs[t]);
    if (legacy && !tmp && !strncmp(abs, TG_PATH_DATA_ROOT, l) && (abs[l] == '/' || !abs[l])) {
        snprintf(mapped, sizeof mapped, "%s%s", TG_PATH_LEGACY_DATA_ROOT, abs + l);
        abs = mapped;
    }
#ifdef TG_HOST
    const char *root = getenv("TG_ROOT");
    if (root && *root && abs[0] == '/' && strncmp(abs, root, strlen(root)) != 0) {
        snprintf(out, n, "%s%s", root, abs);
        return out;
    }
#endif
    snprintf(out, n, "%s", abs);
    return out;
}

const char *tgc_current_dir(void) {
    static const char *dir;
    if (!dir) {
        const char *env = getenv("TG_CURRENT_DIR");
        dir = env && *env ? env : TG_PATH_CURRENT;
    }
    return dir;
}

char *tgc_path(char *out, size_t n, const char *abs) {
    return map_path(out, n, abs, g_legacy_data);
}

/* The installed index of 0.3.0 and older says "sdk 1"; later SDKs have three numbers. */
static int legacy_install(void) {
    char p[TGC_PATH_MAX], head[512];
    tgc_join(p, sizeof p, TG_PATH_CURRENT, TG_FILE_INDEX);
    return tgc_read(p, head, sizeof head) > 0 && strstr(head, "\nsdk 1\n") != NULL;
}

int tgc_legacy_data(void) {
    char state[TGC_PATH_MAX], old[TGC_PATH_MAX];
    /* never cleared on the way: the event thread maps paths meanwhile */
    map_path(state, sizeof state, TG_PATH_STATE, 0);
    tgc_join(old, sizeof old, TG_PATH_LEGACY_DATA_ROOT, "state");
    /* both trees after a downgrade or a rollback to 0.3.0: the installed version's */
    g_legacy_data = tgc_is_dir(old) && (!tgc_is_dir(state) || legacy_install());
    return g_legacy_data;
}

char *tgc_join(char *out, size_t n, const char *dir, const char *name) {
    char tmp[TGC_PATH_MAX];
    snprintf(tmp, sizeof tmp, "%s/%s", dir, name);
    return tgc_path(out, n, tmp);
}

/* ---- files ---------------------------------------------------------------- */

int tgc_exists(const char *path) {
    return access(path, F_OK) == 0;
}

int tgc_is_dir(const char *path) {
    struct stat st;
    return stat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

long tgc_read(const char *path, char *buf, size_t n) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    size_t got = 0;
    while (got + 1 < n) {
        ssize_t r = read(fd, buf + got, n - 1 - got);
        if (r < 0) { if (errno == EINTR) continue; close(fd); return -1; }
        if (r == 0) break;
        got += (size_t)r;
    }
    close(fd);
    buf[got] = 0;
    return (long)got;
}

static int write_all(int fd, const void *data, size_t len) {
    const char *p = data;
    while (len) {
        ssize_t w = write(fd, p, len);
        if (w < 0) { if (errno == EINTR) continue; return -1; }
        p += w; len -= (size_t)w;
    }
    return 0;
}

int tgc_fsync_dir(const char *dir) {
#ifdef TG_HOST
    if (getenv("TG_TEST_FSYNC_FAIL")) { errno = EIO; return -1; }
#endif
    int fd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -1;
    int r = fsync(fd);
    close(fd);
    return r;
}

static void dir_of(const char *path, char *out, size_t n) {
    snprintf(out, n, "%s", path);
    char *s = strrchr(out, '/');
    if (s && s != out) *s = 0;
    else if (s) s[1] = 0;
}

int tgc_write_atomic(const char *path, const void *data, size_t len, mode_t mode) {
    char tmp[TGC_PATH_MAX], dir[TGC_PATH_MAX];
    snprintf(tmp, sizeof tmp, "%s.tmp.%d", path, (int)getpid());
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, mode);
    if (fd < 0) return -1;
    if (write_all(fd, data, len) < 0 || fsync(fd) < 0) {
        close(fd); unlink(tmp); return -1;
    }
    fchmod(fd, mode);
    close(fd);
    if (rename(tmp, path) < 0) { unlink(tmp); return -1; }
    dir_of(path, dir, sizeof dir);
    tgc_fsync_dir(dir);
    return 0;
}

int tgc_write_str(const char *path, const char *s) {
    return tgc_write_atomic(path, s, strlen(s), 0644);
}

long tgc_read_long(const char *path, long dflt) {
    char buf[64];
    if (tgc_read(path, buf, sizeof buf) <= 0) return dflt;
    char *end;
    errno = 0;
    long v = strtol(buf, &end, 10);
    if (errno || end == buf) return dflt;
    while (*end == '\n' || *end == ' ') end++;
    if (*end) return dflt;
    return v;
}

int tgc_write_long(const char *path, long v) {
    char buf[32];
    snprintf(buf, sizeof buf, "%ld\n", v);
    return tgc_write_str(path, buf);
}

int tgc_mkdirs(const char *path, mode_t mode) {
    char tmp[TGC_PATH_MAX];
    snprintf(tmp, sizeof tmp, "%s", path);
    for (char *p = tmp + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        if (mkdir(tmp, mode) < 0 && errno != EEXIST) return -1;
        *p = '/';
    }
    if (mkdir(tmp, mode) < 0 && errno != EEXIST) return -1;
    return tgc_is_dir(tmp) ? 0 : -1;
}

int tgc_rm_rf(const char *path) {
    struct stat st;
    if (lstat(path, &st) < 0) return errno == ENOENT ? 0 : -1;
    if (!S_ISDIR(st.st_mode)) return unlink(path);
    DIR *d = opendir(path);
    if (!d) return -1;
    struct dirent *e;
    int rc = 0;
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        char child[TGC_PATH_MAX];
        snprintf(child, sizeof child, "%s/%s", path, e->d_name);
        if (tgc_rm_rf(child) < 0) rc = -1;
    }
    closedir(d);
    if (rmdir(path) < 0) rc = -1;
    return rc;
}

int tgc_copy_file(const char *src, const char *dst, mode_t mode) {
    int in = open(src, O_RDONLY | O_CLOEXEC);
    if (in < 0) return -1;
    int out = open(dst, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, mode);
    if (out < 0) { close(in); return -1; }
    char buf[65536];
    int rc = 0;
    for (;;) {
        ssize_t r = read(in, buf, sizeof buf);
        if (r < 0) { if (errno == EINTR) continue; rc = -1; break; }
        if (r == 0) break;
        if (write_all(out, buf, (size_t)r) < 0) { rc = -1; break; }
    }
    if (rc == 0 && fsync(out) < 0) rc = -1;
    if (rc == 0) fchmod(out, mode);
    close(in);
    close(out);
    if (rc < 0) unlink(dst);
    return rc;
}

/* ---- the temp folder ------------------------------------------------------ */

int tgc_tmp_fresh_host(const char *dir, const char *name) {
    char p[TGC_PATH_MAX];
    struct stat st;
    if (strncmp(name, "host-", 5)) return 0;
    snprintf(p, sizeof p, "%s/%s", dir, name);
    if (stat(p, &st) < 0) return 0;
    long long age = (long long)time(NULL) - (long long)st.st_mtime;
    return age > -TG_LIMIT_TMP_HOST_FRESH_S && age < TG_LIMIT_TMP_HOST_FRESH_S;   /* either way: the clock may jump */
}

/* everything in dir except keep (and the lock); a directory on keep's way is emptied, not removed */
static int empty_but(const char *dir, const char *keep, int top) {
    DIR *d = opendir(dir);
    if (!d) return -1;
    int rc = 0;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..") || !strcmp(e->d_name, ".lock")) continue;
        char p[TGC_PATH_MAX];
        snprintf(p, sizeof p, "%s/%s", dir, e->d_name);
        size_t l = strlen(p);
        if (!strcmp(p, keep)) continue;
        if (!strncmp(keep, p, l) && keep[l] == '/') { if (empty_but(p, keep, 0) < 0) rc = -1; continue; }
        if (top && tgc_tmp_fresh_host(dir, e->d_name)) continue;
        if (tgc_rm_rf(p) < 0) rc = -1;
    }
    closedir(d);
    return rc;
}

static void boot_id(char *out, size_t n) {
#ifdef TG_HOST
    const char *t = getenv("TG_TEST_BOOT_ID");
    if (t) { snprintf(out, n, "%s\n", t); return; }
#endif
    if (tgc_read("/proc/sys/kernel/random/boot_id", out, n) < 0) out[0] = 0;
}

int tgc_tmp_dir(char *out, size_t n) {
    tgc_path(out, n, TG_PATH_TMP);
    if (tgc_mkdirs(out, 0755) < 0) return -1;
    char lock[TGC_PATH_MAX], mark[TGC_PATH_MAX], now[64], was[64], exe[TGC_PATH_MAX];
    snprintf(lock, sizeof lock, "%s/.lock", out);
    snprintf(mark, sizeof mark, "%s/.boot", out);
    boot_id(now, sizeof now);
    if (!now[0]) return 0;                   /* no boot id: nothing to compare, nothing removed */
    int fd = open(lock, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd < 0) return -1;
    int rc;
    while ((rc = flock(fd, LOCK_EX)) < 0 && errno == EINTR) {}
    if (!rc && (tgc_read(mark, was, sizeof was) < 0 || strcmp(was, now))) {
        ssize_t k = readlink("/proc/self/exe", exe, sizeof exe - 1);
        exe[k > 0 ? k : 0] = 0;
        if (empty_but(out, exe, 1) < 0) tgc_log('W', "tgc", "%s: not everything of the last boot could be removed", out);
        /* without the marker the next of our programs would empty it again, this boot */
        if (tgc_write_str(mark, now) < 0) rc = -1;
    }
    int e = errno;
    close(fd);
    errno = e;
    return rc;
}

int tgc_session_running(void) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, "session.lock");
    int fd = open(p, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    int running = flock(fd, LOCK_SH | LOCK_NB) < 0 && errno == EWOULDBLOCK;
    close(fd);
    return running;
}

int tgc_power_request(int off) {
    char p[TGC_PATH_MAX];
    if (!tgc_session_running()) { errno = ESRCH; return -1; }
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_POWER_REQ);
    return tgc_write_str(p, off ? "off\n" : "reboot\n") < 0 ? -1 : 0;
}

/* ---- time ----------------------------------------------------------------- */

int64_t tgc_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int64_t tgc_mono_ms(void) {
    struct timespec ts;
#ifdef CLOCK_BOOTTIME
    clock_gettime(CLOCK_BOOTTIME, &ts);
#else
    clock_gettime(CLOCK_MONOTONIC, &ts);
#endif
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

void tgc_sleep_ms(int ms) {
    struct timespec ts = { ms / 1000, (long)(ms % 1000) * 1000000L };
    while (nanosleep(&ts, &ts) < 0 && errno == EINTR) {}
}

void tgc_iso_time(char *out, size_t n, int64_t ms) {
    time_t s = (time_t)(ms / 1000);
    struct tm tm;
    gmtime_r(&s, &tm);
    snprintf(out, n, "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", tm.tm_year + 1900, tm.tm_mon + 1,
             tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec, (int)(ms % 1000));
}

/* ---- ring log ------------------------------------------------------------- */

static int g_echo;
static int64_t g_bucket_ms;
static int g_bucket_n;
static int g_suppressed;

void tgc_log_echo(int on) { g_echo = on; }

void tgc_vlog(char level, const char *comp, const char *fmt, va_list ap) {
    char line[TG_LIMIT_LOG_LINE];
    char ts[32];
    int64_t now = tgc_now_ms();

    /* rate limit: 50 lines per second per process, then a summary line */
    if (now / 1000 != g_bucket_ms / 1000) {
        int sup = g_suppressed;
        g_bucket_ms = now; g_bucket_n = 0; g_suppressed = 0;
        if (sup) tgc_log('W', "log", "suppressed %d lines", sup);
    }
    if (++g_bucket_n > 50) { g_suppressed++; return; }

    tgc_iso_time(ts, sizeof ts, now);
    int n = snprintf(line, sizeof line, "%s %c %s[%d] ", ts, level, comp ? comp : "-", (int)getpid());
    if (n < 0) return;
    if ((size_t)n < sizeof line) {
        int m = vsnprintf(line + n, sizeof line - (size_t)n, fmt, ap);
        if (m > 0) n += m;
    }
    if ((size_t)n > sizeof line - 2) n = (int)sizeof line - 2;
    for (int i = 0; i < n; i++) if (line[i] == '\n') line[i] = ' ';
    line[n++] = '\n';

    if (g_echo) { ssize_t w = write(2, line, (size_t)n); (void)w; }

    char path[TGC_PATH_MAX];
    tgc_join(path, sizeof path, TG_PATH_LOG, TG_FILE_LOG);
    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (fd < 0) return;
    struct stat st;
    if (fstat(fd, &st) == 0 && st.st_size > TG_LIMIT_LOG_BYTES) {
        char old[TGC_PATH_MAX];
        snprintf(old, sizeof old, "%s.1", path);
        close(fd);
        rename(path, old);   /* another process may have rotated already: fine */
        fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
        if (fd < 0) return;
    }
    ssize_t w = write(fd, line, (size_t)n);
    (void)w;
    close(fd);
}

void tgc_log(char level, const char *comp, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    tgc_vlog(level, comp, fmt, ap);
    va_end(ap);
}

/* ---- SHA-256 -------------------------------------------------------------- */

static const uint32_t K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void sha_block(tgc_sha256 *c, const uint8_t *p) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++)
        w[i] = (uint32_t)p[4 * i] << 24 | (uint32_t)p[4 * i + 1] << 16 | (uint32_t)p[4 * i + 2] << 8 | p[4 * i + 3];
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = ROR(w[i - 15], 7) ^ ROR(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = ROR(w[i - 2], 17) ^ ROR(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = c->s[0], b = c->s[1], cc = c->s[2], d = c->s[3];
    uint32_t e = c->s[4], f = c->s[5], g = c->s[6], h = c->s[7];
    for (int i = 0; i < 64; i++) {
        uint32_t S1 = ROR(e, 6) ^ ROR(e, 11) ^ ROR(e, 25);
        uint32_t ch = (e & f) ^ (~e & g);
        uint32_t t1 = h + S1 + ch + K[i] + w[i];
        uint32_t S0 = ROR(a, 2) ^ ROR(a, 13) ^ ROR(a, 22);
        uint32_t mj = (a & b) ^ (a & cc) ^ (b & cc);
        uint32_t t2 = S0 + mj;
        h = g; g = f; f = e; e = d + t1; d = cc; cc = b; b = a; a = t1 + t2;
    }
    c->s[0] += a; c->s[1] += b; c->s[2] += cc; c->s[3] += d;
    c->s[4] += e; c->s[5] += f; c->s[6] += g; c->s[7] += h;
}

void tgc_sha256_init(tgc_sha256 *c) {
    static const uint32_t iv[8] = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                                    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 };
    memcpy(c->s, iv, sizeof iv);
    c->n = 0;
    c->bl = 0;
}

void tgc_sha256_update(tgc_sha256 *c, const void *data, size_t len) {
    const uint8_t *p = data;
    c->n += len;
    while (len) {
        size_t take = 64 - c->bl;
        if (take > len) take = len;
        memcpy(c->b + c->bl, p, take);
        c->bl += take; p += take; len -= take;
        if (c->bl == 64) { sha_block(c, c->b); c->bl = 0; }
    }
}

void tgc_sha256_final(tgc_sha256 *c, uint8_t out[32]) {
    uint64_t bits = c->n * 8;
    uint8_t pad = 0x80;
    tgc_sha256_update(c, &pad, 1);
    uint8_t zero = 0;
    while (c->bl != 56) tgc_sha256_update(c, &zero, 1);
    uint8_t len[8];
    for (int i = 0; i < 8; i++) len[i] = (uint8_t)(bits >> (56 - 8 * i));
    tgc_sha256_update(c, len, 8);
    for (int i = 0; i < 8; i++) {
        out[4 * i] = (uint8_t)(c->s[i] >> 24);
        out[4 * i + 1] = (uint8_t)(c->s[i] >> 16);
        out[4 * i + 2] = (uint8_t)(c->s[i] >> 8);
        out[4 * i + 3] = (uint8_t)c->s[i];
    }
}

int tgc_sha256_file(const char *path, char hex[65], long long *size) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    tgc_sha256 c;
    tgc_sha256_init(&c);
    char buf[65536];
    long long total = 0;
    for (;;) {
        ssize_t r = read(fd, buf, sizeof buf);
        if (r < 0) { if (errno == EINTR) continue; close(fd); return -1; }
        if (r == 0) break;
        tgc_sha256_update(&c, buf, (size_t)r);
        total += r;
    }
    close(fd);
    uint8_t d[32];
    tgc_sha256_final(&c, d);
    for (int i = 0; i < 32; i++) snprintf(hex + 2 * i, 3, "%02x", d[i]);
    if (size) *size = total;
    return 0;
}

/* ---- validation ---------------------------------------------------------- */

int tgc_valid_token(const char *s, size_t max) {
    size_t n = 0;
    if (!s || !*s) return 0;
    for (; *s; s++, n++) {
        char c = *s;
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
              c == '.' || c == '_' || c == '-' || c == '+'))
            return 0;
    }
    return n <= max;
}

int tgc_valid_relpath(const char *p) {
    if (!p || !*p || p[0] == '/' || strlen(p) > TG_LIMIT_MAX_PATH) return 0;
    const char *seg = p;
    for (const char *s = p;; s++) {
        char c = *s;
        if (c == '/' || c == 0) {
            size_t len = (size_t)(s - seg);
            if (len == 0) return 0;                                  /* "//" or trailing / */
            if ((len == 1 && seg[0] == '.') || (len == 2 && seg[0] == '.' && seg[1] == '.')) return 0;
            if (c == 0) break;
            seg = s + 1;
            continue;
        }
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
              c == '.' || c == '_' || c == '-'))
            return 0;
    }
    return 1;
}

/* ---- mod settings ------------------------------------------------------------------------- */

static int cfg_schema(char *buf, size_t n) {
    char p[TGC_PATH_MAX], abs[TGC_PATH_MAX];
    snprintf(abs, sizeof abs, "%s/%s", tgc_current_dir(), TG_FILE_SETTINGS);
    tgc_path(p, sizeof p, abs);
    return tgc_read(p, buf, n) < 0 ? -1 : 0;
}

static void cfg_copy(char *dst, size_t n, const char *src, size_t len) {
    if (len >= n) len = n - 1;
    memcpy(dst, src, len);
    dst[len] = 0;
}

/* Calls fn for each field of mod (of every mod when mod is NULL), with its live mark; stops when
 * fn returns nonzero and returns that. -1: no schema. */
static int cfg_each(const char *mod, int (*fn)(const tgc_cfg_field *, const char *mod, void *), void *ctx) {
    char *buf = malloc(65536);
    if (!buf) return -1;
    if (cfg_schema(buf, 65536) < 0) { free(buf); return -1; }
    int r = 0;
    char *line = buf;
    while (line && *line && !r) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = 0;
        char *next = nl ? nl + 1 : NULL;
        char *t[6] = { 0 };
        int nf = 0;
        for (char *s = line; s && nf < 6;) {
            t[nf++] = s;
            char *tab = strchr(s, '\t');
            if (tab) *tab = 0;
            s = tab ? tab + 1 : NULL;
        }
        int field = nf >= 5 && (!strcmp(t[0], "bool") || !strcmp(t[0], "int") || !strcmp(t[0], "enum") ||
                                !strcmp(t[0], "string"));
        if (field && (!mod || !strcmp(t[1], mod))) {
            tgc_cfg_field f;
            memset(&f, 0, sizeof f);
            cfg_copy(f.type, sizeof f.type, t[0], strlen(t[0]));
            cfg_copy(f.key, sizeof f.key, t[2], strlen(t[2]));
            cfg_copy(f.def, sizeof f.def, t[3], strlen(t[3]));
            cfg_copy(f.label, sizeof f.label, t[4], strlen(t[4]));
            if (nf >= 6) cfg_copy(f.opts, sizeof f.opts, t[5], strlen(t[5]));
            /* its live mark, if any, is the next line: "live\t<mod>\t<key>" */
            char want[160];
            snprintf(want, sizeof want, "live\t%s\t%s", t[1], f.key);
            size_t wl = strlen(want);
            if (next && !strncmp(next, want, wl) && (next[wl] == '\n' || next[wl] == 0)) f.live = 1;
            r = fn(&f, t[1], ctx);
        }
        line = next;
    }
    free(buf);
    return r;
}

struct cfg_list { tgc_cfg_field *out; int max, n; };
static int cfg_list_fn(const tgc_cfg_field *f, const char *mod, void *ctx) {
    (void)mod;
    struct cfg_list *l = ctx;
    if (l->n < l->max) l->out[l->n++] = *f;
    return 0;
}

int tgc_cfg_fields(const char *mod, tgc_cfg_field *out, int max) {
    struct cfg_list l = { out, max, 0 };
    if (cfg_each(mod, cfg_list_fn, &l) < 0) return -1;
    return l.n;
}

struct cfg_find { const char *key; tgc_cfg_field *f; };
static int cfg_find_fn(const tgc_cfg_field *f, const char *mod, void *ctx) {
    (void)mod;
    struct cfg_find *q = ctx;
    if (strcmp(f->key, q->key)) return 0;
    *q->f = *f;
    return 1;
}

int tgc_cfg_field_get(const char *mod, const char *key, tgc_cfg_field *f) {
    struct cfg_find q = { key, f };
    return cfg_each(mod, cfg_find_fn, &q) == 1;
}

struct cfg_mods { char *out; size_t n, len; int count; char last[64]; };
static int cfg_mods_fn(const tgc_cfg_field *f, const char *mod, void *ctx) {
    (void)f;
    struct cfg_mods *m = ctx;
    if (!strcmp(m->last, mod)) return 0;
    snprintf(m->last, sizeof m->last, "%s", mod);
    int w = snprintf(m->out + m->len, m->n - m->len, "%s%s", m->count ? "\n" : "", mod);
    if (w > 0 && (size_t)w < m->n - m->len) { m->len += (size_t)w; m->count++; }
    return 0;
}

int tgc_cfg_mods(char *out, size_t n) {
    struct cfg_mods m = { out, n, 0, 0, "" };
    if (n) out[0] = 0;
    cfg_each(NULL, cfg_mods_fn, &m);
    return m.count;
}

/* option i of "a|b|c" into out; 0 if there is none */
static int cfg_opt(const char *opts, int i, char *out, size_t n) {
    const char *s = opts;
    for (int k = 0; k < i; k++) {
        s = strchr(s, '|');
        if (!s) return 0;
        s++;
    }
    cfg_copy(out, n, s, strcspn(s, "|"));
    return 1;
}

int tgc_cfg_normalize(const tgc_cfg_field *f, const char *v, char *out, size_t n) {
    char tmp[TGC_CFG_VALUE];
    if (!strcmp(f->type, "bool")) {
        if (!strcmp(v, "1") || !strcmp(v, "true") || !strcmp(v, "on")) { snprintf(out, n, "1"); return 0; }
        if (!strcmp(v, "0") || !strcmp(v, "false") || !strcmp(v, "off")) { snprintf(out, n, "0"); return 0; }
    } else if (!strcmp(f->type, "int")) {
        char *end;
        errno = 0;
        long x = strtol(v, &end, 10);
        if (*v && !*end && !errno) {
            char a[24], b[24];
            if (cfg_opt(f->opts, 0, a, sizeof a) && cfg_opt(f->opts, 1, b, sizeof b)) {
                long lo = strtol(a, NULL, 10), hi = strtol(b, NULL, 10);
                if (x < lo) x = lo;
                if (x > hi) x = hi;
            }
            snprintf(out, n, "%ld", x);
            return 0;
        }
    } else if (!strcmp(f->type, "enum")) {
        for (int i = 0; cfg_opt(f->opts, i, tmp, sizeof tmp); i++)
            if (!strcmp(tmp, v)) { snprintf(out, n, "%s", v); return 0; }
    } else {
        size_t k = 0;
        for (const char *s = v; *s && k + 1 < n; s++) out[k++] = *s == '\n' || *s == '\r' ? ' ' : *s;
        if (n) out[k] = 0;
        return 0;
    }
    snprintf(out, n, "%s", f->def);
    return 1;
}

static void cfg_path(const char *mod, char *out, size_t n) {
    char name[96];
    snprintf(name, sizeof name, "%s.conf", mod);
    tgc_join(out, n, TG_PATH_CONFIG, name);
}

/* the stored value of key in conf text; 1 found */
static int cfg_stored(const char *text, const char *key, char *out, size_t n) {
    size_t kl = strlen(key);
    for (const char *l = text; l && *l;) {
        if (!strncmp(l, key, kl) && l[kl] == '=') {
            cfg_copy(out, n, l + kl + 1, strcspn(l + kl + 1, "\n"));
            return 1;
        }
        l = strchr(l, '\n');
        if (l) l++;
    }
    return 0;
}

int tgc_cfg_get_many(const char *mod, int count, const char *const *keys, char *const *out, size_t n) {
    enum { MAXK = 32 };
    if (count < 0 || count > MAXK || (count && (!keys || !out)) || !n) { errno = EINVAL; return -1; }
    char p[TGC_PATH_MAX], text[8192], v[TGC_CFG_VALUE];
    cfg_path(mod, p, sizeof p);
    int read = tgc_read(p, text, sizeof text) >= 0;
    for (int i = 0; i < count; i++) {
        if (!keys[i] || !out[i]) { errno = EINVAL; return -1; }
        int have = read && cfg_stored(text, keys[i], v, sizeof v);
        tgc_cfg_field f;
        if (tgc_cfg_field_get(mod, keys[i], &f)) {
            if (read && !have && mod && !strcmp(mod, TG_NETWORK_MOD) && !strcmp(keys[i], "hotspot_5g") &&
                cfg_stored(text, "channel_5g", v, sizeof v) && !strcmp(v, "off")) {
                strcpy(v, "0");
                have = 1;
            }
            tgc_cfg_normalize(&f, have ? v : f.def, out[i], n);
        } else {
            if (!have) { errno = ENOENT; return -1; }
            snprintf(out[i], n, "%s", v);
        }
    }
    return 0;
}

int tgc_cfg_get(const char *mod, const char *key, char *out, size_t n) {
    char *values[] = { out };
    const char *keys[] = { key };
    if (tgc_cfg_get_many(mod, 1, keys, values, n) < 0) return -1;
    return (int)strlen(out);
}

int tgc_cfg_set(const char *mod, int count, const char *const *keys, const char *const *values,
                int *reload, char *bad, size_t badn) {
    enum { MAXK = 32 };
    if (reload) *reload = 0;
    if (bad && badn) bad[0] = 0;
    if (count < 0 || count > MAXK || !tgc_valid_token(mod, 63)) { errno = EINVAL; return -1; }
    tgc_cfg_field f[MAXK];
    char val[MAXK][TGC_CFG_VALUE];
    for (int i = 0; i < count; i++) {
        if (!tgc_cfg_field_get(mod, keys[i], &f[i])) {
            if (bad) snprintf(bad, badn, "%s", keys[i]);
            errno = ENOENT;
            return -1;
        }
        if (!values[i]) { errno = EINVAL; return -1; }
        tgc_cfg_normalize(&f[i], values[i], val[i], sizeof val[i]);
    }
    char dir[TGC_PATH_MAX], lock[TGC_PATH_MAX], p[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, TG_PATH_CONFIG);
    tgc_mkdirs(dir, 0755);
    tgc_join(lock, sizeof lock, TG_PATH_CONFIG, ".lock");
    int lfd = open(lock, O_RDONLY | O_CREAT | O_CLOEXEC, 0644);
    if (lfd >= 0) flock(lfd, LOCK_EX);
    cfg_path(mod, p, sizeof p);
    char old[8192] = "", out[8192], cur[TGC_CFG_VALUE];
    tgc_read(p, old, sizeof old);
    for (int i = 0; i < count && reload; i++) {
        if (f[i].live) continue;
        int had = cfg_stored(old, keys[i], cur, sizeof cur);
        if (strcmp(had ? cur : f[i].def, val[i])) *reload = 1;
    }
    size_t len = 0;
    if (!strcmp(mod, TG_NETWORK_MOD) && !cfg_stored(old, "hotspot_5g", cur, sizeof cur) &&
        cfg_stored(old, "channel_5g", cur, sizeof cur) && !strcmp(cur, "off")) {
        int channel = 0, toggle = 0;
        for (int i = 0; i < count; i++) {
            channel |= !strcmp(keys[i], "channel_5g");
            toggle |= !strcmp(keys[i], "hotspot_5g");
        }
        tgc_cfg_field field;
        if (channel && !toggle && tgc_cfg_field_get(mod, "hotspot_5g", &field))
            len = (size_t)snprintf(out, sizeof out, "hotspot_5g=0\n");
    }
    int done[MAXK] = { 0 }, rc;
    char *line = old;
    while (line && *line && len < sizeof out) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = 0;
        int mine = -1;
        for (int i = 0; i < count; i++) {
            size_t kl = strlen(keys[i]);
            if (!strncmp(line, keys[i], kl) && line[kl] == '=') mine = i;
        }
        if (mine < 0) { if (*line) len += (size_t)snprintf(out + len, sizeof out - len, "%s\n", line); }
        else if (!done[mine]++) len += (size_t)snprintf(out + len, sizeof out - len, "%s=%s\n", keys[mine], val[mine]);
        line = nl ? nl + 1 : NULL;
    }
    for (int i = 0; i < count && len < sizeof out; i++)
        if (!done[i]) len += (size_t)snprintf(out + len, sizeof out - len, "%s=%s\n", keys[i], val[i]);
    if (len >= sizeof out) { errno = EFBIG; rc = -1; }
    else rc = tgc_write_atomic(p, out, len, 0644);
    if (lfd >= 0) close(lfd);
    return rc;
}

