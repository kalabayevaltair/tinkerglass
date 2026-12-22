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
#include <errno.h>
#include "usb_backend.h"
#ifdef TG_FLAT

int usb_hw_probe(usb_hw_state *out) {
    (void)out;
    errno = ENODEV;
    return -1;
}
int usb_hw_write_otg_action(int action) {
    (void)action;
    errno = ENODEV;
    return -1;
}
int usb_hw_udc_bound(void) { return 0; }
int usb_hw_bind_udc(void) {
    errno = ENODEV;
    return -1;
}
#else
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/system_properties.h>
#include <unistd.h>

#include "tgc.h"

#define EXTERNAL_UDC_DEFAULT "f9100000.usb"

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
        out->pc_configured = strcmp(b, "DISCONNECTED") != 0;
    } else if (out->role != TG_HUB_USB_HOST) {
        out->pc_configured = 1; /* fail closed: never switch away from an unreadable gadget state */
    }
    if (out->role == TG_HUB_USB_HOST) scan_external_bus(out);
    return 0;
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

int usb_hw_bind_udc(void) {
    char svc[PROP_VALUE_MAX] = "", cfg[PROP_VALUE_MAX] = "";
    __system_property_get("init.svc.tinkerglass_usbswitch", svc);
    trim_nl(svc);
    if (!strcmp(svc, "running")) {
        tgc_log('I', "hub.usb", "deferring UDC bind: tinkerglass_usbswitch is running");
        errno = EBUSY;
        return -1;
    }
    __system_property_get("sys.usb.config", cfg);
    trim_nl(cfg);
    if (!cfg[0] || !strcmp(cfg, "none")) {
        tgc_log('I', "hub.usb", "deferring UDC bind: gadget config transition in progress (sys.usb.config='%s')", cfg);
        errno = EBUSY;
        return -1;
    }
    char ctrl[PROP_VALUE_MAX] = "";
    __system_property_get("sys.usb.controller", ctrl);
    trim_nl(ctrl);
    const char *udc = ctrl[0] ? ctrl : EXTERNAL_UDC_DEFAULT;
    tgc_log('W', "hub.usb", "gadget UDC empty after peripheral restore: binding %s -> %s",
            TG_PATH_USB_GADGET_UDC, udc);
    int fd = open(TG_PATH_USB_GADGET_UDC, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    char b[PROP_VALUE_MAX + 2];
    int n = snprintf(b, sizeof b, "%s\n", udc);
    ssize_t w = (n > 0 && (size_t)n < sizeof b) ? write(fd, b, (size_t)n) : -1;
    int e = errno;
    close(fd);
    if (w != n) {
        errno = e ? e : EIO;
        return -1;
    }
    return 0;
}
#endif /* !TG_FLAT */
#endif /* !TG_HOST */
