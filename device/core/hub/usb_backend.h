/*
 * usb_backend.h — hardware abstraction for core.hub's USB host provider (usb.c).
 *
 * On the goggles (usb_sysfs.c) this reads/writes DJI's typec-dji-otg sysfs interface and
 * inspects /sys/bus/usb/devices + /dev/ttyACM*. Host test builds (-DTG_HOST) use usb_fake.c,
 * backed by files under $TG_ROOT/usb/.
 *
 * CRITICAL HARDWARE SAFETY RULE (validated on DJI Goggles 3 fw 01.00.1600):
 * NEVER read debugfs files under /sys/kernel/debug/f9100000.usb/ (mode, link_state, regdump). In
 * `idle` state `dwc3_clk_disable` gates the controller's clock; an unguarded MMIO read of DWC3_GCTL
 * (0xf910c110) triggers an AXI/NoC slave error and an immediate kernel panic. Always use the
 * safe sysfs attributes under /sys/class/typec_usb_0/typec_usb/ instead.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef USB_BACKEND_H
#define USB_BACKEND_H

#include <stddef.h>
#include <stdint.h>

#include "tg_hub.h"

#define USB_OTG_ACTION_IDLE 0
#define USB_OTG_ACTION_PERIPHERAL 1
#define USB_OTG_ACTION_HOST 2

typedef struct usb_hw_state {
    uint32_t role;          /* TG_HUB_USB_IDLE / PERIPHERAL / HOST / UNKNOWN */
    int vbus;               /* 1 if vbus_state == 1 */
    int pc_configured;      /* 1 if android0/state == CONFIGURED */
    int dev_attached;       /* 1 if an external USB device exists on bus 3/4 */
    uint16_t vid;           /* external device idVendor (0 if none) */
    uint16_t pid;           /* external device idProduct (0 if none) */
    char tty[16];           /* first /dev/ttyACM* basename (e.g. "ttyACM0"), or "" */
} usb_hw_state;

/* Snapshot current USB OTG / gadget / bus-3 state using safe sysfs/dev reads only. 0 ok, -1 err. */
int usb_hw_probe(usb_hw_state *out);

/* 1 if run/video.lock is currently held by pcdisplay or screencast (non-blocking flock probe). */
int usb_hw_video_busy(void);

/* Write one verified action (USB_OTG_ACTION_IDLE/PERIPHERAL/HOST) to otg_state. 0 ok, -1 err. */
int usb_hw_write_otg_action(int action);

/* 1 if /sys/kernel/config/usb_gadget/g1/UDC is bound (non-empty). */
int usb_hw_udc_bound(void);

/* Read current sys.usb.config into out (NUL-terminated). 0 ok, -1 if unavailable. */
int usb_hw_get_config(char *out, size_t n);

/* Emergency fallback ONLY when g1/UDC is empty after returning to peripheral: rebind gadget
 * via sys.usb.config (safe from core.hub because hub runs under tgd, outside adbd's cgroup). */
int usb_hw_rebind_gadget(const char *cfg);

#endif /* USB_BACKEND_H */
