// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * usb.c — the hub's exclusive USB-C host/OTG provider (TG_HUB_TOPIC_USB_HOST).
 *
 * Manages the external USB-C port (f9100000.usb via typec-dji-otg, never the internal Sparrow2
 * O4 host f9000000.usb). Supports both hardware M7 DRP host mode (when a compliant USB-C FC with
 * 5.1 kΩ Rd pull-downs triggers host mode automatically) and software-forced host mode (0→2) for
 * FCs or adapters that stay in idle, with fail-safe peripheral restoration (0→1) on every exit:
 *
 *   client unsubscribes or closes socket     usb_stop() → restore peripheral (if forced)
 *   client crashes (SIGKILL)                 SOCK_SEQPACKET POLLHUP → drop_client() → usb_stop()
 *   client hangs (no keepalive)              watchdog expires → TG_HUB_E_TIMEOUT → restore
 *   hub exits cleanly (SIGTERM)              usb_shutdown() → synchronous bounded restore
 *   hub crashes (SIGKILL)                    run/hub/usb_host marker → restored by next hub init()
 *                                            and by tgd cores_finish() (`--usb-restore`)
 *   manual recovery                          `tinkerglass_hub --usb-restore [-f]`
 *
 * Conflict checks before granting a lease:
 *   - exclusive topic: a second subscriber is refused synchronously with TG_HUB_E_BUSY
 *   - run/video.lock held (pcdisplay / screencast): refused with TG_HUB_E_BUSY
 *   - android0/state == CONFIGURED (PC USB host attached): refused with TG_HUB_E_BUSY
 *   - restore in progress: refused with TG_HUB_E_BUSY until peripheral settles
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>

#include "hub.h"
#include "usb_backend.h"

#ifdef TG_HOST
static long env_ms(const char *name, long dflt) {
    const char *v = getenv(name);
    if (!v || !*v) return dflt;
    long x = atol(v);
    return x > 0 ? x : dflt;
}
#define USB_LEASE_MS()   env_ms("TG_TEST_USB_LEASE_MS", TG_LIMIT_HUB_USB_LEASE_MS)
#define USB_SWITCH_MS()  env_ms("TG_TEST_USB_SWITCH_MS", TG_LIMIT_HUB_USB_SWITCH_MS)
#define IDLE_SETTLE_MS   20
#define PUBLISH_PERIOD_MS 100
#else
#define USB_LEASE_MS()   ((long)TG_LIMIT_HUB_USB_LEASE_MS)
#define USB_SWITCH_MS()  ((long)TG_LIMIT_HUB_USB_SWITCH_MS)
#define IDLE_SETTLE_MS   200
#define PUBLISH_PERIOD_MS 500
#endif

enum usb_sm {
    USB_ST_IDLE = 0,
    USB_ST_TO_HOST_IDLE,      /* wrote 0 (idle), waiting IDLE_SETTLE_MS before writing 2 (host) */
    USB_ST_TO_HOST_WAIT,      /* wrote 2 (host), waiting for otg_state_str == host */
    USB_ST_ACTIVE,            /* lease active (forced or hardware DRP host) */
    USB_ST_RESTORE_IDLE,      /* wrote 0 (idle), waiting IDLE_SETTLE_MS before writing 1 (peripheral) */
    USB_ST_RESTORE_WAIT,      /* wrote 1 (peripheral), waiting for otg_state_str == peripheral */
};

static enum usb_sm g_st = USB_ST_IDLE;
static int g_forced;                  /* 1 = hub switched otg_state and owes peripheral restore */
static int64_t g_step_at;             /* monotonic ms for next idle->target write */
static int64_t g_switch_deadline;     /* monotonic ms deadline for role transition */
static int64_t g_lease_deadline;      /* monotonic ms watchdog deadline for keepalive */
static int64_t g_last_pub;            /* monotonic ms of last published tg_hub_usb sample */
static char g_saved_cfg[96];          /* sys.usb.config saved before forcing host */
static tg_hub_usb g_last_sample;
static int g_have_last_sample;

static void marker_path(char *p, size_t n) { tgc_join(p, n, TG_PATH_RUN, TG_FILE_HUB_USB_HOST); }

static void read_marker_cfg(const char *path, char *out, size_t n) {
    char b[256];
    out[0] = 0;
    if (tgc_read(path, b, sizeof b) <= 0) return;
    const char *c = strstr(b, "config=");
    if (!c) return;
    c += 7;
    size_t k = 0;
    while (c[k] && c[k] != '\n' && c[k] != ' ' && k + 1 < n) {
        out[k] = c[k];
        k++;
    }
    out[k] = 0;
}

static int write_marker(const char *who, pid_t pid) {
    char p[TGC_PATH_MAX], body[256];
    marker_path(p, sizeof p);
    snprintf(body, sizeof body, "client=%s pid=%d config=%s\n",
             who ? who : "unknown", (int)pid, g_saved_cfg[0] ? g_saved_cfg : TG_USB_CONFIG_MODE);
    if (tgc_write_str(p, body) < 0) {
        tgc_log('E', "hub.usb", "cannot write recovery marker %s: %s", p, strerror(errno));
        return -1;
    }
    return 0;
}

static void remove_marker(void) {
    char p[TGC_PATH_MAX];
    marker_path(p, sizeof p);
    if (unlink(p) < 0 && errno != ENOENT)
        tgc_log('W', "hub.usb", "cannot remove %s: %s", p, strerror(errno));
}

static void fill_sample(tg_hub_usb *s, const usb_hw_state *hw, int64_t now) {
    memset(s, 0, sizeof *s);
    if (g_st == USB_ST_TO_HOST_IDLE || g_st == USB_ST_TO_HOST_WAIT) s->role = TG_HUB_USB_SWITCHING;
    else if (g_st == USB_ST_RESTORE_IDLE || g_st == USB_ST_RESTORE_WAIT) s->role = TG_HUB_USB_RESTORING;
    else s->role = hw ? hw->role : TG_HUB_USB_UNKNOWN;

    if (g_forced) s->flags |= TG_HUB_USB_F_FORCED;
    if (hw) {
        if (hw->vbus) s->flags |= TG_HUB_USB_F_VBUS;
        if (hw->dev_attached) s->flags |= TG_HUB_USB_F_DEVICE;
        if (hw->tty[0]) s->flags |= TG_HUB_USB_F_ACM;
        s->vid = hw->vid;
        s->pid = hw->pid;
        snprintf(s->tty, sizeof s->tty, "%s", hw->tty);
    }
    int64_t left = g_lease_deadline - now;
    s->lease_left_ms = left > 0 ? (uint32_t)left : 0;
}

static int sample_changed(const tg_hub_usb *a, const tg_hub_usb *b) {
    return a->role != b->role || a->flags != b->flags || a->vid != b->vid ||
           a->pid != b->pid || strcmp(a->tty, b->tty) != 0;
}

static void publish_state(const usb_hw_state *hw, int64_t now, int force) {
    if (hub_subscribers(TG_HUB_TOPIC_USB_HOST) <= 0) return;
    tg_hub_usb s;
    fill_sample(&s, hw, now);
    if (!force && g_have_last_sample && !sample_changed(&s, &g_last_sample) &&
        now - g_last_pub < PUBLISH_PERIOD_MS)
        return;
    g_last_sample = s;
    g_have_last_sample = 1;
    g_last_pub = now;
    hub_publish(TG_HUB_TOPIC_USB_HOST, &s, sizeof s);
}

/* Begin non-blocking peripheral restoration: 0 (idle) -> wait IDLE_SETTLE_MS -> 1 (peripheral). */
static void begin_restore(int64_t now, const char *why) {
    tgc_log('I', "hub.usb", "restoring USB peripheral mode (%s)", why);
    usb_hw_state hw;
    int probed = usb_hw_probe(&hw) == 0;
    if (probed && hw.role == TG_HUB_USB_PERIPHERAL) {
        if (!usb_hw_udc_bound()) usb_hw_rebind_gadget(g_saved_cfg);
        remove_marker();
        g_forced = 0;
        g_st = USB_ST_IDLE;
        return;
    }
    if (!probed || hw.role != TG_HUB_USB_IDLE) {
        if (usb_hw_write_otg_action(USB_OTG_ACTION_IDLE) < 0)
            tgc_log('E', "hub.usb", "failed to write idle action during restore: %s", strerror(errno));
    }
    g_st = USB_ST_RESTORE_IDLE;
    g_step_at = now + IDLE_SETTLE_MS;
    g_switch_deadline = now + USB_SWITCH_MS();
}

/* Synchronous bounded restore (for shutdown() and `--usb-restore`). 0 ok, -1 err. */
static int restore_sync(const char *cfg, const char *why) {
    tgc_log('I', "hub.usb", "synchronous USB peripheral restore (%s)", why);
    usb_hw_state hw;
    int probed = usb_hw_probe(&hw) == 0;
    if (!probed || hw.role != TG_HUB_USB_PERIPHERAL) {
        if (!probed || hw.role != TG_HUB_USB_IDLE) {
            if (usb_hw_write_otg_action(USB_OTG_ACTION_IDLE) < 0) {
                tgc_log('E', "hub.usb", "restore: write idle failed: %s", strerror(errno));
                return -1;
            }
            tgc_sleep_ms(IDLE_SETTLE_MS);
        }
        if (usb_hw_write_otg_action(USB_OTG_ACTION_PERIPHERAL) < 0) {
            tgc_log('E', "hub.usb", "restore: write peripheral failed: %s", strerror(errno));
            return -1;
        }
        int64_t end = tgc_mono_ms() + USB_SWITCH_MS();
        int settled = 0;
        while (tgc_mono_ms() < end) {
            if (usb_hw_probe(&hw) == 0 && hw.role == TG_HUB_USB_PERIPHERAL) { settled = 1; break; }
            tgc_sleep_ms(50);
        }
        if (!settled) {
            tgc_log('E', "hub.usb", "restore: timed out waiting for peripheral state");
            return -1;
        }
    }
    if (!usb_hw_udc_bound()) {
        if (usb_hw_rebind_gadget(cfg) < 0)
            tgc_log('E', "hub.usb", "restore: gadget rebind fallback failed");
    }
    remove_marker();
    g_forced = 0;
    g_st = USB_ST_IDLE;
    return 0;
}

/* ==== CLI recovery: `tinkerglass_hub --usb-restore [-f]` ==================== */

int usb_restore_cli(int force) {
    char p[TGC_PATH_MAX], pid[16] = "?";
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_HUB_LOCK);
    int lk = force ? -1 : open(p, O_RDONLY | O_CLOEXEC);
    if (lk >= 0) {
        int busy = flock(lk, LOCK_SH | LOCK_NB) < 0 && errno == EWOULDBLOCK;
        if (busy) {
            ssize_t n = read(lk, pid, sizeof pid - 1);
            pid[n > 0 ? n : 0] = 0;
            pid[strcspn(pid, "\n")] = 0;
        }
        close(lk);
        if (busy) {
            fprintf(stderr, "[tinkerglass] hub: USB belongs to the running hub (pid %s), "
                            "which restores it itself; not touched (-f restores anyway)\n", pid);
            return 0;
        }
    }
    marker_path(p, sizeof p);
    int has_marker = tgc_exists(p);
    char cfg[96] = "";
    if (has_marker) read_marker_cfg(p, cfg, sizeof cfg);
    if (!has_marker && !force) {
        usb_hw_state hw;
        if (usb_hw_probe(&hw) == 0 && hw.role != TG_HUB_USB_HOST) {
            fprintf(stderr, "[tinkerglass] hub: USB is not in host mode (no marker); nothing to restore\n");
            return 0;
        }
    }
    int r = restore_sync(cfg, force ? "cli --usb-restore -f" : "cli --usb-restore");
    fprintf(stderr, "[tinkerglass] hub: USB peripheral restore: %s\n", r == 0 ? "ok" : "failed");
    return r == 0 ? 0 : 1;
}

/* ==== hub_provider callbacks ================================================ */

static void usb_init(void) {
    char p[TGC_PATH_MAX];
    marker_path(p, sizeof p);
    if (!tgc_exists(p)) return;
    read_marker_cfg(p, g_saved_cfg, sizeof g_saved_cfg);
    g_forced = 1;
    tgc_log('W', "hub.usb", "an earlier hub may have left USB in host mode: restoring peripheral");
    begin_restore(tgc_mono_ms(), "stale usb_host marker at hub start");
}

static int usb_start(const char *who, pid_t pid) {
    if (g_st != USB_ST_IDLE) {
        tgc_log('W', "hub.usb", "refused %s (pid %d): USB transition/restore in progress", who, (int)pid);
        return TG_HUB_E_BUSY;
    }
    if (usb_hw_video_busy()) {
        tgc_log('W', "hub.usb", "refused %s (pid %d): USB video interface is busy (video.lock held)", who, (int)pid);
        return TG_HUB_E_BUSY;
    }
    usb_hw_state hw;
    if (usb_hw_probe(&hw) < 0) {
        tgc_log('E', "hub.usb", "refused %s (pid %d): cannot probe OTG sysfs: %s", who, (int)pid, strerror(errno));
        return TG_HUB_E_UNAVAILABLE;
    }
    if (hw.pc_configured) {
        tgc_log('W', "hub.usb", "refused %s (pid %d): PC USB host is connected (android0=CONFIGURED)", who, (int)pid);
        return TG_HUB_E_BUSY;
    }

    int64_t now = tgc_mono_ms();
    g_lease_deadline = now + USB_LEASE_MS();
    g_have_last_sample = 0;
    g_last_pub = 0;

    /* Hardware M7 DRP already negotiated host mode (e.g. USB-C FC with 5.1 kΩ Rd):
     * adopt without bouncing otg_state or dropping the already-enumerated device. */
    if (hw.role == TG_HUB_USB_HOST) {
        g_forced = 0;
        g_st = USB_ST_ACTIVE;
        tgc_log('I', "hub.usb", "lease granted to %s (pid %d): hardware DRP host already active", who, (int)pid);
        return TG_HUB_OK;
    }

    /* Software-forced host mode: save config, persist crash-recovery marker BEFORE touching OTG,
     * then transition (peripheral ->) idle -> host. Fail closed if the marker cannot be persisted. */
    usb_hw_get_config(g_saved_cfg, sizeof g_saved_cfg);
    if (write_marker(who, pid) < 0) return TG_HUB_E_FAILED;
    g_forced = 1;

    if (hw.role == TG_HUB_USB_IDLE) {
        if (usb_hw_write_otg_action(USB_OTG_ACTION_HOST) < 0) {
            tgc_log('E', "hub.usb", "failed to write host action: %s", strerror(errno));
            remove_marker();
            g_forced = 0;
            return TG_HUB_E_FAILED;
        }
        g_st = USB_ST_TO_HOST_WAIT;
        g_switch_deadline = now + USB_SWITCH_MS();
    } else {
        if (usb_hw_write_otg_action(USB_OTG_ACTION_IDLE) < 0) {
            tgc_log('E', "hub.usb", "failed to write idle action before host: %s", strerror(errno));
            remove_marker();
            g_forced = 0;
            return TG_HUB_E_FAILED;
        }
        g_st = USB_ST_TO_HOST_IDLE;
        g_step_at = now + IDLE_SETTLE_MS;
        g_switch_deadline = now + USB_SWITCH_MS();
    }
    tgc_log('I', "hub.usb", "lease granted to %s (pid %d): switching USB to host mode (ttl %ld ms)",
            who, (int)pid, USB_LEASE_MS());
    return TG_HUB_OK;
}

static void usb_stop(void) {
    g_have_last_sample = 0;
    if (g_forced) {
        begin_restore(tgc_mono_ms(), "lease released");
    } else if (g_st == USB_ST_ACTIVE) {
        tgc_log('I', "hub.usb", "DRP host lease released (leaving hardware DRP state to M7)");
        g_st = USB_ST_IDLE;
    }
}

static int usb_keepalive(int64_t now) {
    if (g_st != USB_ST_ACTIVE && g_st != USB_ST_TO_HOST_IDLE && g_st != USB_ST_TO_HOST_WAIT)
        return TG_HUB_E_PROTO;
    g_lease_deadline = now + USB_LEASE_MS();
    return TG_HUB_OK;
}

static int usb_fd(void) { return -1; }
static void usb_readable(void) {}

static void usb_tick(int64_t now) {
    if (g_st == USB_ST_IDLE) return;

    /* Watchdog applies while a client holds the lease (including while switching into host). */
    if ((g_st == USB_ST_ACTIVE || g_st == USB_ST_TO_HOST_IDLE || g_st == USB_ST_TO_HOST_WAIT) &&
        now >= g_lease_deadline) {
        tgc_log('W', "hub.usb", "USB host lease expired (no keepalive within %ld ms): revoking", USB_LEASE_MS());
        hub_drop_topic(TG_HUB_TOPIC_USB_HOST, TG_HUB_E_TIMEOUT);
        g_have_last_sample = 0;
        if (g_forced) begin_restore(now, "lease watchdog expired");
        else g_st = USB_ST_IDLE;
        return;
    }

    switch (g_st) {
    case USB_ST_TO_HOST_IDLE:
        if (now >= g_step_at) {
            if (usb_hw_write_otg_action(USB_OTG_ACTION_HOST) < 0) {
                tgc_log('E', "hub.usb", "failed to write host action after idle: %s", strerror(errno));
                hub_drop_topic(TG_HUB_TOPIC_USB_HOST, TG_HUB_E_FAILED);
                begin_restore(now, "host switch write failed");
                return;
            }
            g_st = USB_ST_TO_HOST_WAIT;
        }
        publish_state(NULL, now, !g_have_last_sample);
        break;

    case USB_ST_TO_HOST_WAIT: {
        usb_hw_state hw;
        if (usb_hw_probe(&hw) == 0 && hw.role == TG_HUB_USB_HOST) {
            g_st = USB_ST_ACTIVE;
            tgc_log('I', "hub.usb", "USB host mode active (vbus=%d)", hw.vbus);
            publish_state(&hw, now, 1);
            return;
        }
        if (now >= g_switch_deadline) {
            tgc_log('E', "hub.usb", "timed out waiting for USB host mode after %ld ms", USB_SWITCH_MS());
            hub_drop_topic(TG_HUB_TOPIC_USB_HOST, TG_HUB_E_FAILED);
            begin_restore(now, "host switch timeout");
            return;
        }
        publish_state(NULL, now, !g_have_last_sample);
        break;
    }

    case USB_ST_ACTIVE: {
        usb_hw_state hw;
        if (usb_hw_probe(&hw) < 0) return;
        if (hw.pc_configured) {
            tgc_log('W', "hub.usb", "PC USB host attached while lease active: revoking lease");
            hub_drop_topic(TG_HUB_TOPIC_USB_HOST, TG_HUB_E_UNAVAILABLE);
            g_have_last_sample = 0;
            if (g_forced) {
                remove_marker();
                g_forced = 0;
            }
            g_st = USB_ST_IDLE;
            return;
        }
        publish_state(&hw, now, !g_have_last_sample);
        break;
    }

    case USB_ST_RESTORE_IDLE:
        if (now >= g_step_at) {
            if (usb_hw_write_otg_action(USB_OTG_ACTION_PERIPHERAL) < 0) {
                tgc_log('E', "hub.usb", "failed to write peripheral action: %s", strerror(errno));
                g_st = USB_ST_IDLE;   /* keep marker so --usb-restore / next start retries */
                return;
            }
            g_st = USB_ST_RESTORE_WAIT;
        }
        break;

    case USB_ST_RESTORE_WAIT: {
        usb_hw_state hw;
        if (usb_hw_probe(&hw) == 0 && hw.role == TG_HUB_USB_PERIPHERAL) {
            if (!usb_hw_udc_bound()) usb_hw_rebind_gadget(g_saved_cfg);
            remove_marker();
            g_forced = 0;
            g_st = USB_ST_IDLE;
            tgc_log('I', "hub.usb", "USB peripheral mode restored");
            return;
        }
        if (now >= g_switch_deadline) {
            tgc_log('E', "hub.usb", "timed out restoring peripheral mode; marker kept for --usb-restore");
            g_st = USB_ST_IDLE;
        }
        break;
    }

    case USB_ST_IDLE:
        break;
    }
}

static void usb_shutdown(void) {
    char p[TGC_PATH_MAX];
    marker_path(p, sizeof p);
    if (g_forced || g_st == USB_ST_RESTORE_IDLE || g_st == USB_ST_RESTORE_WAIT || tgc_exists(p)) {
        if (!g_saved_cfg[0] && tgc_exists(p)) read_marker_cfg(p, g_saved_cfg, sizeof g_saved_cfg);
        restore_sync(g_saved_cfg, "hub shutdown");
    } else {
        g_st = USB_ST_IDLE;
    }
}

const hub_provider hub_usb = {
    .name = "usb",
    .topic = TG_HUB_TOPIC_USB_HOST,
    .exclusive = 1,
    .init = usb_init,
    .start = usb_start,
    .stop = usb_stop,
    .keepalive = usb_keepalive,
    .fd = usb_fd,
    .readable = usb_readable,
    .tick = usb_tick,
    .shutdown = usb_shutdown,
};
