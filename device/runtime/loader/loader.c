/*
 * loader.so — first entry of dji_glasses' LD_PRELOAD (set by tgd).
 *
 * Initialises every other preloaded module in order (tg_mod_init), provides
 * the tg_host table (log, config, paths, service registry), tells modules
 * that export tg_mod_changed about new settings and data files, leaves a
 * breadcrumb before each init and a crash record on fatal signals (so tgd can
 * name the most likely culprit), and reports health at 10/20/30 s and once
 * more when the mods run and the UI has drawn (the hosts' "running", tgd's
 * hand-over of apps after a reload).
 *
 * Does nothing in any process other than dji_glasses. Interposes no symbols.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <ucontext.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

#include "tg.h"
#include "tgc.h"

#define MAX_MODS 32
#define MAX_SVC 16

static struct { char name[32]; int version; const void *api; } g_svc[MAX_SVC];
static int g_nsvc;
static tg_host g_hosts[MAX_MODS];
static char g_ids[MAX_MODS][64];
static int g_loaded, g_expected = -1;
static char g_crash_path[TGC_PATH_MAX], g_bc_path[TGC_PATH_MAX];

/* ---- tg_host implementation ---------------------------------------------- */

static void host_log(char level, const char *comp, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    tgc_vlog(level, comp, fmt, ap);
    va_end(ap);
}

static const char *dir_name(const char *mod) {
    return strncmp(mod, "core.", 5) == 0 ? mod + 5 : mod;
}

/* Flat /vendor backend (Goggles N3): the install directory is under /data instead of the versioned
 * /vendor/tinkerglass/current; tgd passes it in TG_CURRENT_DIR there (tgc_current_dir). */
static const char *current_dir(void) { return tgc_current_dir(); }

static int host_path_for(const char *mod_id, int kind, const char *mod, char *out, int outlen) {
    const char *m = mod ? mod : mod_id;
    char abs[TGC_PATH_MAX];
    switch (kind) {
    case TG_PATH_KIND_RUN: snprintf(abs, sizeof abs, "%s/%s", TG_PATH_RUN, dir_name(m)); break;
    case TG_PATH_KIND_DATA: snprintf(abs, sizeof abs, "%s/%s", TG_PATH_DATA, dir_name(m)); break;
    case TG_PATH_KIND_CONFIG: snprintf(abs, sizeof abs, "%s/%s.conf", TG_PATH_CONFIG, m); break;
    case TG_PATH_KIND_FILES:
        if (!strncmp(m, "core.", 5)) snprintf(abs, sizeof abs, "%s/core", current_dir());
        else snprintf(abs, sizeof abs, "%s/mods/%s", current_dir(), m);
        break;
    default: return -1;
    }
    tgc_path(out, (size_t)outlen, abs);
    return (int)strlen(out);
}

static int host_cfg_for(const char *mod_id, const char *mod, const char *key, char *out, int outlen) {
    return outlen > 0 ? tgc_cfg_get(mod ? mod : mod_id, key, out, (size_t)outlen) : -1;
}

static int host_cfg_many_for(const char *mod_id, const char *mod, int count,
                             const char *const *keys, char *const *out, int outlen) {
    return outlen > 0 ? tgc_cfg_get_many(mod ? mod : mod_id, count, keys, out, (size_t)outlen) : -1;
}

/* Per-module trampolines: tg_host has no context pointer, so each module's
 * table gets functions that know its index. */
#define TRAMP(i) \
    static int path_##i(int k, const char *m, char *o, int n) { return host_path_for(g_ids[i], k, m, o, n); } \
    static int cfg_##i(const char *m, const char *key, char *o, int n) { return host_cfg_for(g_ids[i], m, key, o, n); } \
    static int cfg_many_##i(const char *m, int c, const char *const *k, char *const *o, int n) { \
        return host_cfg_many_for(g_ids[i], m, c, k, o, n); \
    }
TRAMP(0) TRAMP(1) TRAMP(2) TRAMP(3) TRAMP(4) TRAMP(5) TRAMP(6) TRAMP(7)
TRAMP(8) TRAMP(9) TRAMP(10) TRAMP(11) TRAMP(12) TRAMP(13) TRAMP(14) TRAMP(15)
TRAMP(16) TRAMP(17) TRAMP(18) TRAMP(19) TRAMP(20) TRAMP(21) TRAMP(22) TRAMP(23)
TRAMP(24) TRAMP(25) TRAMP(26) TRAMP(27) TRAMP(28) TRAMP(29) TRAMP(30) TRAMP(31)
#define T(i) { path_##i, cfg_##i, cfg_many_##i }
static const struct {
    int (*path)(int, const char *, char *, int);
    int (*cfg)(const char *, const char *, char *, int);
    int (*cfg_many)(const char *, int, const char *const *, char *const *, int);
}
    g_tramp[MAX_MODS] = { T(0), T(1), T(2), T(3), T(4), T(5), T(6), T(7), T(8), T(9), T(10), T(11), T(12), T(13),
                          T(14), T(15), T(16), T(17), T(18), T(19), T(20), T(21), T(22), T(23), T(24), T(25),
                          T(26), T(27), T(28), T(29), T(30), T(31) };

static int svc_register(const char *name, int version, const void *api) {
    for (int i = 0; i < g_nsvc; i++)
        if (!strcmp(g_svc[i].name, name)) { g_svc[i].version = version; g_svc[i].api = api; return 0; }
    if (g_nsvc >= MAX_SVC) return -1;
    snprintf(g_svc[g_nsvc].name, sizeof g_svc[0].name, "%s", name);
    g_svc[g_nsvc].version = version;
    g_svc[g_nsvc].api = api;
    g_nsvc++;
    return 0;
}

static const void *svc_get(const char *name, int version) {
    for (int i = 0; i < g_nsvc; i++)
        if (!strcmp(g_svc[i].name, name)) return g_svc[i].version >= version ? g_svc[i].api : NULL;
    return NULL;
}

/* ---- crash record --------------------------------------------------------- */

static struct sigaction g_old[32];

static void write_small(const char *path, const char *s) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return;
    ssize_t w = write(fd, s, strlen(s));
    (void)w;
    close(fd);
}

static void on_crash(int sig, siginfo_t *si, void *ucv) {
    unsigned long pc = 0;
#if defined(__aarch64__)
    ucontext_t *uc = ucv;
    pc = (unsigned long)uc->uc_mcontext.pc;
#else
    (void)ucv;
#endif
    Dl_info di;
    const char *lib = "?";
    memset(&di, 0, sizeof di);
    if (pc && dladdr((void *)pc, &di) && di.dli_fname) lib = di.dli_fname;   /* best effort */
    char line[512];
    snprintf(line, sizeof line, "sig=%d pc=0x%lx addr=0x%lx lib=%s\n", sig, pc,
             (unsigned long)(si ? si->si_addr : 0), lib);
    write_small(g_crash_path, line);
    sigaction(sig, &g_old[sig], NULL);       /* hand over to the previous handler */
    if (sig == SIGABRT) raise(sig);          /* faults re-trigger when we return */
}

static void install_crash_handler(void) {
    static const int sigs[] = { SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT };
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_sigaction = on_crash;
    sa.sa_flags = SA_SIGINFO;
    sigemptyset(&sa.sa_mask);
    for (size_t i = 0; i < sizeof sigs / sizeof sigs[0]; i++) sigaction(sigs[i], &sa, &g_old[sigs[i]]);
}

/* ---- health --------------------------------------------------------------- */

static long health_frames(void) {
    const tg_display_api *d = svc_get(TG_SERVICE_DISPLAY, TG_DISPLAY_VERSION);
    return d ? (long)d->frames() : -1;
}

static int health_running(long frames) { return g_loaded == g_expected && frames > 0; }

static void health_report(const char *path, int t, long frames, int last) {
    char line[200];
    snprintf(line, sizeof line, TGC_HEALTH_FMT "\n", (int)getpid(), g_loaded, g_expected, frames, t);
    tgc_write_str(path, line);
    if (last) tgc_log('I', "loader", "health at %d s: loaded %d/%d, frames %ld", t, g_loaded, g_expected, frames);
}

static void *health_thread(void *arg) {
    (void)arg;
    static const int at[] = TG_LIMIT_HEALTH_REPORTS_S;
    char path[TGC_PATH_MAX];
    tgc_join(path, sizeof path, TG_PATH_RUN, TG_FILE_HEALTH);
    /* The scheduled reports are tgd's health check. One more as soon as the mods run and the UI
     * has drawn, even after the schedule: hosts show "running" from it, and tgd hands a reload's
     * apps over only then. Looked at every second, written only then (run/ is on flash). */
    int ok = 0, next = 0;
    for (int t = 1; next < TG_LIMIT_HEALTH_REPORTS_S_COUNT || !ok; t++) {
        tgc_sleep_ms(1000);
        long frames = health_frames();
        int sched = next < TG_LIMIT_HEALTH_REPORTS_S_COUNT && t == at[next], now = health_running(frames);
        if (sched || (now && !ok)) health_report(path, t, frames, sched && next == TG_LIMIT_HEALTH_REPORTS_S_COUNT - 1);
        ok |= now;
        next += sched;
    }
    return NULL;
}

/* ---- change notices (tg_mod_changed) -------------------------------------------------------- */

typedef void (*changed_fn)(int what);
static changed_fn g_changed[MAX_MODS];
/* Preserve pre-init revisions so a commit during init is delivered after watcher startup. */
static long long g_init_conf[MAX_MODS], g_init_data[MAX_MODS];

/* what identifies a file's or directory's state: a rename, a write or a removal changes it */
static long long stamp_of(const char *path) {
    struct stat st;
    if (stat(path, &st) < 0) return 0;
    return (long long)st.st_ino * 1000003LL + (long long)st.st_size * 7919LL +
           (long long)st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec;
}

/* One thread for every module that exports tg_mod_changed: its config file and data folder,
 * twice a second. The writers replace files whole (rename), so a change is seen complete. */
static void *watch_thread(void *arg) {
    (void)arg;
    setpriority(PRIO_PROCESS, (id_t)gettid(), 10);
    long long conf[MAX_MODS], data[MAX_MODS];
    char p[TGC_PATH_MAX];
    for (int i = 0; i < MAX_MODS; i++) {
        if (!g_changed[i]) continue;
        conf[i] = g_init_conf[i];
        data[i] = g_init_data[i];
    }
    for (;;) {
        tgc_sleep_ms(500);
        for (int i = 0; i < MAX_MODS; i++) {
            if (!g_changed[i]) continue;
            host_path_for(g_ids[i], TG_PATH_KIND_CONFIG, NULL, p, sizeof p);
            long long c = stamp_of(p);
            host_path_for(g_ids[i], TG_PATH_KIND_DATA, NULL, p, sizeof p);
            long long d = stamp_of(p);
            int what = (c != conf[i] ? TG_CHANGED_CONFIG : 0) | (d != data[i] ? TG_CHANGED_DATA : 0);
            conf[i] = c;
            data[i] = d;
            if (what) g_changed[i](what);
        }
    }
    return NULL;
}

/* ---- init ----------------------------------------------------------------- */

static int is_ui_process(void) {
    char cmd[256];
    if (tgc_read("/proc/self/cmdline", cmd, sizeof cmd) <= 0) return 0;
    const char *base = strrchr(cmd, '/');
    base = base ? base + 1 : cmd;
    return strcmp(base, "dji_glasses") == 0;
}

static void init_module(const char *path, int idx) {
    char bc[TGC_PATH_MAX + 8];
    snprintf(bc, sizeof bc, "init %s\n", path);
    write_small(g_bc_path, bc);

    void *h = dlopen(path, RTLD_NOW | RTLD_NOLOAD);
    if (!h) h = dlopen(path, RTLD_NOW | RTLD_GLOBAL);
    if (!h) { tgc_log('E', "loader", "dlopen %s: %s", path, dlerror()); return; }
    const char *id = dlsym(h, "tg_mod_id");
    const int *sdk_major = dlsym(h, "tg_mod_sdk_major");
    const int *sdk_minor = dlsym(h, "tg_mod_sdk_minor");
    const int *sdk_patch = dlsym(h, "tg_mod_sdk_patch");
    int (*init)(const tg_host *) = (int (*)(const tg_host *))dlsym(h, "tg_mod_init");
    if (!id || !sdk_major || !sdk_minor || !sdk_patch || !init) {
        tgc_log('E', "loader", "%s is not a tinkerglass module", path);
        return;
    }
    if (*sdk_major < 0 || *sdk_minor < 0 || *sdk_patch < 0 ||
        *sdk_major != TG_SDK_MAJOR || *sdk_minor > TG_SDK_MINOR ||
        (*sdk_minor == TG_SDK_MINOR && *sdk_patch > TG_SDK_PATCH)) {
        tgc_log('E', "loader", "%s: SDK %d.%d.%d, loader SDK %s", id, *sdk_major, *sdk_minor, *sdk_patch, TG_SDK_VERSION);
        return;
    }

    snprintf(g_ids[idx], sizeof g_ids[0], "%s", id);
    tg_host *hh = &g_hosts[idx];
    hh->sdk = TG_SDK_VERSION;
    hh->mod_id = g_ids[idx];
    hh->log = host_log;
    hh->cfg_get = g_tramp[idx].cfg;
    hh->cfg_get_many = g_tramp[idx].cfg_many;
    g_changed[idx] = (changed_fn)dlsym(h, "tg_mod_changed");
    hh->path = g_tramp[idx].path;
    hh->service_register = svc_register;
    hh->service_get = svc_get;
    if (g_changed[idx]) {
        char p[TGC_PATH_MAX];
        host_path_for(g_ids[idx], TG_PATH_KIND_CONFIG, NULL, p, sizeof p);
        g_init_conf[idx] = stamp_of(p);
        host_path_for(g_ids[idx], TG_PATH_KIND_DATA, NULL, p, sizeof p);
        g_init_data[idx] = stamp_of(p);
    }
    int rc = init(hh);
    if (rc < 0) { tgc_log('E', "loader", "%s: init failed (%d)", id, rc); g_changed[idx] = NULL; return; }
    g_loaded++;
    tgc_log('I', "loader", "%s initialised", id);
}

__attribute__((constructor)) static void tg_loader_init(void) {
    if (!is_ui_process()) return;
    tgc_join(g_crash_path, sizeof g_crash_path, TG_PATH_RUN, TG_FILE_CRASH);
    tgc_join(g_bc_path, sizeof g_bc_path, TG_PATH_RUN, TG_FILE_BREADCRUMB);
    const char *exp = getenv("TG_EXPECT");
    if (exp) g_expected = atoi(exp);

    const char *pl = getenv("LD_PRELOAD");
    char list[4096];
    snprintf(list, sizeof list, "%s", pl ? pl : "");
    tgc_log('I', "loader", "SDK %s, %d module(s) expected", TG_SDK_VERSION, g_expected);

    /* The loader itself is the first LD_PRELOAD entry and must not be probed as a
     * module. TG_FILE_LOADER names the versioned layout's file; the flat N3 layout
     * loads it as /vendor/tg_loader.so, so also compare against the file the linker
     * actually loaded us from (dladdr). */
    Dl_info self;
    int have_self = dladdr((void *)&tg_loader_init, &self) && self.dli_fname;

    int idx = 0;
    char *save = NULL;
    for (char *p = strtok_r(list, ": ", &save); p; p = strtok_r(NULL, ": ", &save)) {
        if (strstr(p, TG_FILE_LOADER)) continue;
        if (have_self) {
            const char *a = strrchr(p, '/'), *b = strrchr(self.dli_fname, '/');
            a = a ? a + 1 : p; b = b ? b + 1 : self.dli_fname;
            if (!strcmp(a, b)) continue;
        }
        if (idx >= MAX_MODS) { tgc_log('E', "loader", "too many modules"); break; }
        init_module(p, idx++);
    }
    write_small(g_bc_path, "done\n");
    install_crash_handler();

    pthread_t t;
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&t, &a, health_thread, NULL) != 0) tgc_log('E', "loader", "no health thread");
    int watched = 0;
    for (int i = 0; i < MAX_MODS; i++) watched |= !!g_changed[i];
    if (watched && pthread_create(&t, &a, watch_thread, NULL) != 0) tgc_log('E', "loader", "no watcher thread");
    pthread_attr_destroy(&a);
}
