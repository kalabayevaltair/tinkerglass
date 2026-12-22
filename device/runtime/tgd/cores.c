/*
 * The core processes under tgd: the hub (core.hub) and the link (core.link). Each is started
 * with the session, restarted with a backoff when it dies, and stopped at the end of the session.
 *
 * Nothing here may delay or endanger the UI: they start after dji_glasses was spawned, a start
 * is one fork/exec, deaths are noticed with WNOHANG in the session loop and never count as a UI
 * crash, and the health check and the boot attempt ladder don't look at them. A version without one of them in its index simply runs without it.
 *
 * At the end of the session tgd sends SIGTERM first (the hub stops the hardware it shares,
 * TG_LIMIT_HUB_STOP_MS at most), stops the UI meanwhile, then waits, kills what is left and,
 * if the IMU marker says a start was never followed by a confirmed stop (the hub and its
 * helper both died), runs the hub's stopper once (TG_LIMIT_HUB_STOPPER_MS at most).
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "tgd.h"

#ifdef TG_HOST
static long core_tmo(const char *env, long dflt) {
    const char *v = getenv(env);
    return v ? atol(v) : dflt;
}
#define RESTART_MIN_MS core_tmo("TG_TEST_HUB_RESTART_MS", TG_LIMIT_HUB_RESTART_MIN_MS)
#define STOP_MS core_tmo("TG_TEST_HUB_STOP_MS", TG_LIMIT_HUB_STOP_MS)
#define USB_RESTORE_MS core_tmo("TG_TEST_USB_RESTORE_MS", TG_LIMIT_HUB_USB_SWITCH_MS + TG_LIMIT_HUB_STOPPER_MS)
#define USB_RESTORE_RETRY_DELAY_MS 20
#else
#define RESTART_MIN_MS TG_LIMIT_HUB_RESTART_MIN_MS
#define STOP_MS TG_LIMIT_HUB_STOP_MS
#define USB_RESTORE_MS (TG_LIMIT_HUB_USB_SWITCH_MS + TG_LIMIT_HUB_STOPPER_MS)
#define USB_RESTORE_RETRY_DELAY_MS 200
#endif

static void core_setup(tgd_core *c, const char *name, const char *file, int imu_stopper, int pass_dir,
                       const char *version_dir, const idx_t *x) {
    memset(c, 0, sizeof *c);
    c->name = name;
    c->enabled = idx_find(x, file) != NULL;
    c->imu_stopper = imu_stopper;
    /* from the resolved version dir, like LD_PRELOAD: an install during the session doesn't
     * change what a restart runs */
    snprintf(c->path, sizeof c->path, "%s/%s", version_dir, file);
    if (pass_dir) snprintf(c->arg, sizeof c->arg, "%s", version_dir);
    const char *base = strrchr(file, '/');
    snprintf(c->argv0, sizeof c->argv0, "%s", base ? base + 1 : file);
    c->backoff_ms = RESTART_MIN_MS;
}

void cores_setup(tgd_cores *s, const char *version_dir, const idx_t *x) {
    core_setup(&s->c[0], "hub", TG_FILE_HUB, 1, 0, version_dir, x);
    /* the link reads the version's menu file (the apps it may start) */
    core_setup(&s->c[1], "link", TG_FILE_LINK, 0, 1, version_dir, x);
}

static pid_t spawn(const char *path, const char *argv0, const char *arg) {
    pid_t pid = fork();
    if (pid != 0) return pid;
    signal(SIGTERM, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
    unsetenv("LD_PRELOAD");
    /* never on tgd's stdout: that is the JSON channel of a foreground `tgd start` */
    int nul = open("/dev/null", O_RDWR);
    if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); if (nul > 2) close(nul); }
    execl(path, argv0, arg && *arg ? arg : (char *)NULL, (char *)NULL);
    _exit(127);
}

static void core_poll(tgd_core *c) {
    if (!c->enabled) return;
    int64_t now = tgc_mono_ms();
    if (c->pid > 0) {
        int st;
        if (waitpid(c->pid, &st, WNOHANG) != c->pid) return;
        long ran = (long)(now - c->started);
        char why[64];
        if (WIFSIGNALED(st)) snprintf(why, sizeof why, "killed by signal %d", WTERMSIG(st));
        else snprintf(why, sizeof why, "exited with %d", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        /* one that ran a while starts over at the short delay; one that keeps dying waits
         * longer each time, up to TG_LIMIT_HUB_RESTART_MAX_MS */
        if (ran >= TG_LIMIT_HUB_RESTART_MAX_MS) c->backoff_ms = RESTART_MIN_MS;
        c->next = now + c->backoff_ms;
        tgc_log('W', "tgd", "%s %s after %ld ms; restarting in %ld ms", c->name, why, ran, c->backoff_ms);
        c->backoff_ms = c->backoff_ms * 2 > TG_LIMIT_HUB_RESTART_MAX_MS ? TG_LIMIT_HUB_RESTART_MAX_MS : c->backoff_ms * 2;
        c->pid = 0;
        return;
    }
    if (now < c->next) return;
    c->pid = spawn(c->path, c->argv0, c->arg);
    if (c->pid < 0) {
        tgc_log('E', "tgd", "%s: fork failed: %s", c->name, strerror(errno));
        c->pid = 0;
        c->next = now + c->backoff_ms;
        return;
    }
    c->started = now;
    tgc_log('I', "tgd", "%s started (pid %d)", c->name, (int)c->pid);
}

static void core_term(tgd_core *c) {
    if (!c->enabled && !c->pid) return;
    c->enabled = 0;                            /* no restarts from here on */
    if (c->pid > 0) {
        kill(c->pid, SIGTERM);
        c->term_at = tgc_mono_ms();
    }
}

/* Wait for pid until deadline (monotonic ms), then SIGKILL. 1 if it had to be killed. */
static int reap_by_status(pid_t pid, int64_t deadline, int *status_out) {
    int st = 0;
    for (;;) {
        if (waitpid(pid, &st, WNOHANG) == pid) {
            if (status_out) *status_out = st;
            return 0;
        }
        if (tgc_mono_ms() >= deadline) break;
        tgc_sleep_ms(50);
    }
    kill(pid, SIGKILL);
    waitpid(pid, &st, 0);
    if (status_out) *status_out = st;
    return 1;
}

static int reap_by(pid_t pid, int64_t deadline) {
    return reap_by_status(pid, deadline, NULL);
}

int cores_usb_restore(const char *hub_path) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_HUB_USB_HOST);
    if (!tgc_exists(p)) return 0;
    if (!hub_path || !*hub_path || !tgc_exists(hub_path)) {
        tgc_log('E', "tgd", "USB host recovery marker present, but hub binary is missing");
        return -1;
    }
    const char *base = strrchr(hub_path, '/');
    const char *argv0 = base ? base + 1 : hub_path;
    for (int attempt = 1; attempt <= 2; attempt++) {
        tgc_log('W', "tgd", "the hub left USB in host mode: restoring peripheral (attempt %d/2)", attempt);
        pid_t s = spawn(hub_path, argv0, "--usb-restore");
        if (s < 0) {
            tgc_log('E', "tgd", "hub usb restore fork failed: %s", strerror(errno));
        } else {
            int st = 0;
            int killed = reap_by_status(s, tgc_mono_ms() + USB_RESTORE_MS, &st);
            if (!killed && WIFEXITED(st) && WEXITSTATUS(st) == 0 && !tgc_exists(p)) return 0;
            if (killed) tgc_log('E', "tgd", "hub usb restore hung (attempt %d/2), killed", attempt);
            else if (!WIFEXITED(st) || WEXITSTATUS(st) != 0)
                tgc_log('E', "tgd", "hub usb restore failed (attempt %d/2, status=%d)",
                        attempt, WIFEXITED(st) ? WEXITSTATUS(st) : -1);
            else
                tgc_log('E', "tgd", "hub usb restore exited 0 but %s still exists (attempt %d/2)",
                        TG_FILE_HUB_USB_HOST, attempt);
        }
        if (!tgc_exists(p)) return 0;
        if (attempt < 2) tgc_sleep_ms(USB_RESTORE_RETRY_DELAY_MS);
    }
    return tgc_exists(p) ? -1 : 0;
}

static void core_finish(tgd_core *c) {
    core_term(c);
    if (c->pid > 0) {
        if (reap_by(c->pid, c->term_at + STOP_MS))
            tgc_log('E', "tgd", "%s did not stop in %ld ms, killed", c->name, (long)STOP_MS);
        else
            tgc_log('I', "tgd", "%s stopped", c->name);
        c->pid = 0;
    }
    if (!c->imu_stopper || !tgc_exists(c->path)) return;
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_HUB_IMU_ON);
    if (tgc_exists(p)) {
        tgc_log('W', "tgd", "the hub left the MCU attitude stream marked on: running its stopper");
        pid_t s = spawn(c->path, c->argv0, "-Z");
        if (s >= 0 && reap_by(s, tgc_mono_ms() + TG_LIMIT_HUB_STOPPER_MS))
            tgc_log('E', "tgd", "hub stopper hung, killed");
    }
    (void)cores_usb_restore(c->path);
}

void cores_poll(tgd_cores *s) {
    for (int i = 0; i < TGD_CORES; i++) core_poll(&s->c[i]);
}

void cores_term_link(tgd_cores *s) { core_term(&s->c[1]); }

/* The link first: it may be starting an app through the menu, which is about to stop. */
void cores_term(tgd_cores *s) {
    for (int i = TGD_CORES - 1; i >= 0; i--) core_term(&s->c[i]);
}

void cores_finish(tgd_cores *s) {
    for (int i = TGD_CORES - 1; i >= 0; i--) core_finish(&s->c[i]);
}

int cores_is_core(const char *base) {
    return !strcmp(base, strrchr("/" TG_FILE_HUB, '/') + 1) || !strcmp(base, strrchr("/" TG_FILE_LINK, '/') + 1);
}
