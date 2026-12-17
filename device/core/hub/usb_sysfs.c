// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * usb_sysfs.c — device backend for core.hub's USB host provider (zv902 / DJI Goggles 3).
 *
 * Uses only the safe sysfs interface of typec-dji-otg (/sys/class/typec_usb_0/typec_usb/),
 * android_usb state, configfs g1/UDC, /sys/bus/usb/devices, and /dev/ttyACM*.
 *
 * NEVER accesses debugfs files under /sys/kernel/debug/f9100000.usb/ (reading DWC3 registers while
 * clock-gated in idle causes a hardware AXI/NoC slave error at 0xf910c110 and panics the kernel).
 * NEVER touches f9000000.usb (internal Sparrow2 O4 radio xHCI host on buses 1 and 2).
 */
#ifndef TG_HOST
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/system_properties.h>
#include <unistd.h>

#include "tgc.h"
#include "usb_backend.h"

static void trim_nl(char *s) {
    size_t n = strlen(s);
    while (n > 0 && (s[n - 1] == '\n' || s[n - 1] == '\r' || s[n - 1] == ' ')) s[--n] = 0;
}

static uint32_t parse_role(const char *s) {
    if (!strcmp(s, "idle")) return TG_HUB_USB_IDLE;
    if (!strcmp(s, "peripheral")) return TG_HUB_USB_PERIPHERAL;
    if (!strcmp(s, "host")) return TG_HUB_USB_HOST;
    return TG_HUB_USB_UNKNOWN;
}

static int read_hex16(const char *path, uint16_t *out) {
    char b[32];
    if (tgc_read(path, b, sizeof b) <= 0) return -1;
    trim_nl(b);
    if (!b[0]) return -1;
    char *end = NULL;
    unsigned long v = strtoul(b, &end, 16);
    if (!end || *end != 0 || v > 0xfffful) return -1;
    *out = (uint16_t)v;
    return 0;
}

static void scan_external_bus(usb_hw_state *out) {
    /* External DWC3 xhci-hcd.2.auto registers USB 2.0 on bus 3 and USB 3.0 on bus 4.
     * Buses 1 and 2 belong to internal f9000000.usb (Sparrow2 O4) and are ignored. */
    DIR *d = opendir(TG_PATH_USB_SYSFS);
    if (d) {
        struct dirent *e;
        while ((e = readdir(d))) {
            const char *n = e->d_name;
            if ((n[0] != '3' && n[0] != '4') || n[1] != '-') continue;
            if (strchr(n, ':')) continue;                  /* skip interface nodes (3-1:1.0) */
            if (!strcmp(n, "3-0") || !strcmp(n, "4-0")) continue;
            char pv[TGC_PATH_MAX], pp[TGC_PATH_MAX];
            snprintf(pv, sizeof pv, "%s/%s/idVendor", TG_PATH_USB_SYSFS, n);
            snprintf(pp, sizeof pp, "%s/%s/idProduct", TG_PATH_USB_SYSFS, n);
            uint16_t vid = 0, pid = 0;
            if (read_hex16(pv, &vid) == 0 && read_hex16(pp, &pid) == 0) {
                out->dev_attached = 1;
                out->vid = vid;
                out->pid = pid;
                break;
            }
        }
        closedir(d);
    }
    for (int i = 0; i < 4; i++) {
        char dev[32];
        struct stat st;
        snprintf(dev, sizeof dev, "/dev/ttyACM%d", i);
        if (stat(dev, &st) == 0 && S_ISCHR(st.st_mode)) {
            snprintf(out->tty, sizeof out->tty, "ttyACM%d", i);
            break;
        }
    }
}

int usb_hw_probe(usb_hw_state *out) {
    memset(out, 0, sizeof *out);
    char b[64];
    if (tgc_read(TG_PATH_USB_OTG_STATE_STR, b, sizeof b) <= 0) return -1;
    trim_nl(b);
    out->role = parse_role(b);

    if (tgc_read(TG_PATH_USB_OTG_VBUS, b, sizeof b) > 0) {
        trim_nl(b);
        out->vbus = !strcmp(b, "1");
    }
    if (tgc_read(TG_PATH_USB_ANDROID_STATE, b, sizeof b) > 0) {
        trim_nl(b);
        out->pc_configured = !strcmp(b, "CONFIGURED");
    }
    if (out->role == TG_HUB_USB_HOST) scan_external_bus(out);
    return 0;
}

int usb_hw_video_busy(void) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_VIDEO_LOCK);
    int fd = open(p, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    int busy = flock(fd, LOCK_SH | LOCK_NB) < 0 && (errno == EWOULDBLOCK || errno == EAGAIN);
    if (!busy) flock(fd, LOCK_UN);
    close(fd);
    return busy;
}

int usb_hw_write_otg_action(int action) {
    if (action != USB_OTG_ACTION_IDLE && action != USB_OTG_ACTION_PERIPHERAL && action != USB_OTG_ACTION_HOST) {
        errno = EINVAL;
        return -1;
    }
    int fd = open(TG_PATH_USB_OTG_STATE, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    char b[4] = { (char)('0' + action), '\n', 0, 0 };
    ssize_t w = write(fd, b, 2);
    int e = errno;
    close(fd);
    if (w != 2) {
        errno = e ? e : EIO;
        return -1;
    }
    return 0;
}

int usb_hw_udc_bound(void) {
    char b[64];
    if (tgc_read(TG_PATH_USB_GADGET_UDC, b, sizeof b) <= 0) return 0;
    trim_nl(b);
    return b[0] != 0;
}

int usb_hw_get_config(char *out, size_t n) {
    if (!out || !n) return -1;
    char v[PROP_VALUE_MAX] = "";
    __system_property_get("sys.usb.config", v);
    snprintf(out, n, "%s", v);
    return v[0] ? 0 : -1;
}

int usb_hw_rebind_gadget(const char *cfg) {
    const char *target = (cfg && *cfg && strcmp(cfg, "none")) ? cfg : TG_USB_CONFIG_MODE;
    tgc_log('W', "hub.usb", "gadget UDC empty after peripheral restore: rebinding sys.usb.config -> %s", target);
    if (__system_property_set("sys.usb.config", "none") < 0) return -1;
    tgc_sleep_ms(1000);
    if (__system_property_set("sys.usb.config", target) < 0) return -1;
    return 0;
}
#endif /* !TG_HOST */
