// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * usb_fake.c — simulated USB OTG hardware for host tests (-DTG_HOST builds only).
 *
 * State lives under $TG_ROOT/usb/ so tests can inspect or pre-populate it before starting the hub:
 *   $TG_ROOT/usb/otg_state_str   "peripheral" (default) | "idle" | "host"
 *   $TG_ROOT/usb/vbus_state      "1" (default) | "0"
 *   $TG_ROOT/usb/android0_state  "DISCONNECTED" (default) | "CONFIGURED"
 *   $TG_ROOT/usb/udc             "f9100000.usb" (default) | "" (tests fallback UDC bind)
 *   $TG_ROOT/usb/device          optional "<vid>:<pid> [tty]" e.g. "0483:5740 ttyACM0"
 *   $TG_ROOT/usb/fail            optional dynamic override of $TG_TEST_USB_FAIL
 *   $TG_ROOT/usb.log             one line per hardware action ("action 0", "action 2", "action 1",
 *                                "bind-udc f9100000.usb")
 *
 * $TG_TEST_USB_FAIL (or $TG_ROOT/usb/fail):
 *   write       usb_hw_write_otg_action() fails with EIO
 *   no-settle   writes succeed and are logged, but otg_state_str stays unchanged (switch timeout)
 *   udc         usb_hw_bind_udc() fails with EIO and leaves udc empty
 *   udc-busy             usb_hw_bind_udc() defers with EBUSY (gadget switch in progress)
 *   android-err          android0_state appears unreadable (fail-closed outside host mode)
 *   connect-after-marker pc_configured becomes 1 once run/hub/usb_host exists
 */
#ifdef TG_HOST
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "tgc.h"
#include "usb_backend.h"

static void trim_nl(char *s) {
    size_t n = strlen(s);
    while (n > 0 && (s[n - 1] == '\n' || s[n - 1] == '\r' || s[n - 1] == ' ')) s[--n] = 0;
}

static void usb_path(char *out, size_t n, const char *name) {
    char dir[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, "/usb");
    snprintf(out, n, "%s/%s", dir, name);
}

static int fail_mode(const char *m) {
    char p[TGC_PATH_MAX], b[64];
    usb_path(p, sizeof p, "fail");
    if (tgc_read(p, b, sizeof b) > 0) {
        trim_nl(b);
        return !strcmp(b, m);
    }
    const char *v = getenv("TG_TEST_USB_FAIL");
    return v && !strcmp(v, m);
}

static void usb_log_line(const char *line) {
    char p[TGC_PATH_MAX];
    tgc_path(p, sizeof p, "/usb.log");
    int fd = open(p, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (fd >= 0) {
        ssize_t w = write(fd, line, strlen(line));
        (void)w;
        close(fd);
    }
}

static uint32_t parse_role(const char *s) {
    if (!strcmp(s, "idle")) return TG_HUB_USB_IDLE;
    if (!strcmp(s, "peripheral")) return TG_HUB_USB_PERIPHERAL;
    if (!strcmp(s, "host")) return TG_HUB_USB_HOST;
    return TG_HUB_USB_UNKNOWN;
}

int usb_hw_probe(usb_hw_state *out) {
    memset(out, 0, sizeof *out);
    char p[TGC_PATH_MAX], b[128];

    usb_path(p, sizeof p, "otg_state_str");
    if (tgc_read(p, b, sizeof b) > 0) {
        trim_nl(b);
        out->role = parse_role(b);
    } else {
        out->role = TG_HUB_USB_PERIPHERAL;
    }

    usb_path(p, sizeof p, "vbus_state");
    if (tgc_read(p, b, sizeof b) > 0) {
        trim_nl(b);
        out->vbus = !strcmp(b, "1");
    } else {
        out->vbus = 1;
    }

    if (fail_mode("android-err")) {
        if (out->role != TG_HUB_USB_HOST) out->pc_configured = 1;
    } else if (fail_mode("connect-after-marker")) {
        char mp[TGC_PATH_MAX];
        tgc_join(mp, sizeof mp, TG_PATH_RUN, TG_FILE_HUB_USB_HOST);
        if (tgc_exists(mp)) out->pc_configured = 1;
    } else {
        usb_path(p, sizeof p, "android0_state");
        if (tgc_read(p, b, sizeof b) > 0) {
            trim_nl(b);
            out->pc_configured = strcmp(b, "DISCONNECTED") != 0;
        }
    }

    if (out->role == TG_HUB_USB_HOST) {
        usb_path(p, sizeof p, "device");
        if (tgc_read(p, b, sizeof b) > 0) {
            trim_nl(b);
            unsigned vid = 0, pid = 0;
            char tty[16] = "";
            int n = sscanf(b, "%x:%x %15s", &vid, &pid, tty);
            if (n >= 2) {
                out->dev_attached = 1;
                out->vid = (uint16_t)vid;
                out->pid = (uint16_t)pid;
                if (n >= 3) snprintf(out->tty, sizeof out->tty, "%s", tty);
            }
        }
    }
    return 0;
}

int usb_hw_write_otg_action(int action) {
    if (action != USB_OTG_ACTION_IDLE && action != USB_OTG_ACTION_PERIPHERAL && action != USB_OTG_ACTION_HOST) {
        errno = EINVAL;
        return -1;
    }
    if (fail_mode("write")) {
        errno = EIO;
        return -1;
    }
    char dir[TGC_PATH_MAX], p[TGC_PATH_MAX], line[32];
    tgc_path(dir, sizeof dir, "/usb");
    tgc_mkdirs(dir, 0755);

    snprintf(line, sizeof line, "action %d\n", action);
    usb_log_line(line);

    if (!fail_mode("no-settle")) {
        const char *str = action == USB_OTG_ACTION_IDLE ? "idle\n"
                        : action == USB_OTG_ACTION_HOST ? "host\n"
                        : "peripheral\n";
        usb_path(p, sizeof p, "otg_state_str");
        if (tgc_write_str(p, str) < 0) return -1;
    }
    return 0;
}

int usb_hw_udc_bound(void) {
    char p[TGC_PATH_MAX], b[64];
    usb_path(p, sizeof p, "udc");
    if (tgc_read(p, b, sizeof b) < 0) return 1;            /* default: bound */
    trim_nl(b);
    return b[0] != 0;
}

int usb_hw_bind_udc(void) {
    char dir[TGC_PATH_MAX], p[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, "/usb");
    tgc_mkdirs(dir, 0755);
    if (fail_mode("udc-busy")) {
        usb_log_line("bind-udc-busy\n");
        errno = EBUSY;
        return -1;
    }
    usb_log_line("bind-udc f9100000.usb\n");
    if (fail_mode("udc")) {
        errno = EIO;
        return -1;
    }
    usb_path(p, sizeof p, "udc");
    return tgc_write_str(p, "f9100000.usb\n");
}
#endif /* TG_HOST */
