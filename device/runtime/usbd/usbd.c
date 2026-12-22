/*
 * tg-usbd: holds ep0 of tinkerglass' own USB functions. EXPERIMENTAL.
 *
 * Five FunctionFS functions, one interface each (Windows' composite driver
 * fails with code 10 on a function with several interfaces): the two link
 * interfaces and three placeholders. The link interfaces are identical (same
 * protocol, no role per number): a host claims the lowest free one, so two
 * programs can be connected at once. The placeholders
 * hold interfaces 5-7, where DJI's unused bulk functions sit in the stock mode:
 * DJI Assistant's driver claims 3-7 by number, and DJI's own functions there
 * would cost endpoints the controller does not have. They look like DJI's bulk
 * interfaces, have no endpoints and no MS OS descriptor (Windows must not bind
 * WinUSB there). init creates and mounts them and starts this service
 * (boot.rc, property dji.tinkerglass.usb); tgd switches the USB mode once the
 * endpoints exist. This process only writes the descriptors and drains ep0
 * events; the data endpoints (ep1 OUT, ep2 IN) belong to core.link. It outlives sessions (tgd's stop leaves it alone). If it exits, the
 * functions pause (mounted no_disconnect) and init starts it again; the
 * restart's reopen of ep0 makes the kernel unbind the gadget, so a restarted
 * tg-usbd binds the mode again (about 2 s without USB, ADB too).
 *
 * Descriptor notes for this kernel (5.4 Android): the MS OS descriptor flag is
 * bit 4 (bit 3 is SuperSpeedPlus); one interface per function; endpoint
 * numbers differ per direction, as in DJI's own bulk functions; a function
 * with an interface and no endpoints is accepted.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/system_properties.h>
#include <unistd.h>

#include "tgc.h"
#include "tg_contract.h"

#define FFS_DESCS_MAGIC_V2 3
#define FFS_STRINGS_MAGIC 2
#define FFS_HAS_FS 1
#define FFS_HAS_HS 2
#define FFS_HAS_SS 4
#define FFS_HAS_MS_OS 16          /* bit 3 is SuperSpeedPlus on this kernel */
#define FFS_EVENT_SIZE 12         /* struct usb_functionfs_event */
#define FFS_EVENT_SETUP 4


/* protocol 0: a placeholder. Placeholders come first: they have no ep1/ep2 files, so tgd's
 * readiness check (the link interfaces' ep2 exist) only covers them if their descriptors are
 * written before the others'. */
struct role { const char *name, *label; uint8_t protocol; };
static const struct role ROLES[] = {
    { TG_USB_PLACEHOLDERS_IF5, "BULK Interface", 0 },   /* the string of DJI's bulk interfaces */
    { TG_USB_PLACEHOLDERS_IF6, "BULK Interface", 0 },
    { TG_USB_PLACEHOLDERS_IF7, "BULK Interface", 0 },
    { TG_USB_FUNCTIONS_LINK0, "tinkerglass link", TG_USB_LINK_PROTOCOL },
    { TG_USB_FUNCTIONS_LINK1, "tinkerglass link", TG_USB_LINK_PROTOCOL },
};
#define NROLES (int)(sizeof ROLES / sizeof ROLES[0])

struct buf { uint8_t b[512]; size_t n; };
static void put(struct buf *o, const void *p, size_t n) { memcpy(o->b + o->n, p, n); o->n += n; }
static void u8(struct buf *o, uint8_t v) { put(o, &v, 1); }
static void le16(struct buf *o, uint16_t v) { u8(o, v & 0xff); u8(o, v >> 8); }
static void le32(struct buf *o, uint32_t v) { le16(o, v & 0xffff); le16(o, v >> 16); }

/* interface ff/54/<protocol>, ep 0x01 OUT + 0x82 IN, bulk; SS adds companions */
static void speed(struct buf *o, uint8_t protocol, uint16_t mps, int ss) {
    const uint8_t intf[9] = { 9, 4, 0, 0, 2, 0xff, 0x54, protocol, 1 };
    put(o, intf, sizeof intf);
    const uint8_t addrs[2] = { 0x01, 0x82 };
    for (int i = 0; i < 2; i++) {
        u8(o, 7); u8(o, 5); u8(o, addrs[i]); u8(o, 2); le16(o, mps); u8(o, 0);
        if (ss) { u8(o, 6); u8(o, 0x30); u8(o, 0); u8(o, 0); le16(o, 0); }
    }
}

/* DJI's bulk interface look (ff/43/01), no endpoints */
static void placeholder(struct buf *o) {
    const uint8_t intf[9] = { 9, 4, 0, 0, 0, 0xff, 0x43, 0x01, 1 };
    put(o, intf, sizeof intf);
}

static void descriptors(struct buf *o, uint8_t protocol) {
    struct buf body = { .n = 0 };
    if (!protocol) {
        le32(&body, 1); le32(&body, 1); le32(&body, 1);   /* fs, hs, ss counts */
        for (int i = 0; i < 3; i++) placeholder(&body);
        o->n = 0;
        le32(o, FFS_DESCS_MAGIC_V2); le32(o, 12 + body.n);
        le32(o, FFS_HAS_FS | FFS_HAS_HS | FFS_HAS_SS);
        put(o, body.b, body.n);
        return;
    }
    le32(&body, 3); le32(&body, 3); le32(&body, 5); le32(&body, 2);   /* fs, hs, ss, os counts */
    speed(&body, protocol, 64, 0);
    speed(&body, protocol, 512, 0);
    speed(&body, protocol, 1024, 1);
    /* MS OS 1.0 extended compat id: interface 0 -> WINUSB */
    u8(&body, 0); le32(&body, 11 + 24); le16(&body, 1); le16(&body, 4); le16(&body, 1);
    u8(&body, 0); u8(&body, 1); put(&body, "WINUSB\0\0", 8);
    for (int i = 0; i < 14; i++) u8(&body, 0);
    /* extended property DeviceInterfaceGUID (ASCII; the kernel sends UTF-16) */
    const char name[] = "DeviceInterfaceGUID", guid[] = TG_USB_MODE_GUID;   /* one GUID, registered per interface */
    uint32_t prop = 14 + sizeof name + sizeof guid;
    u8(&body, 0); le32(&body, 11 + prop); le16(&body, 1); le16(&body, 5); le16(&body, 1);
    le32(&body, prop); le32(&body, 1); le16(&body, sizeof name); put(&body, name, sizeof name);
    le32(&body, sizeof guid); put(&body, guid, sizeof guid);
    o->n = 0;
    le32(o, FFS_DESCS_MAGIC_V2); le32(o, 12 + body.n);
    le32(o, FFS_HAS_FS | FFS_HAS_HS | FFS_HAS_SS | FFS_HAS_MS_OS);
    put(o, body.b, body.n);
}

static void strings(struct buf *o, const char *label) {
    o->n = 0;
    size_t sl = strlen(label) + 1;
    le32(o, FFS_STRINGS_MAGIC); le32(o, 16 + 2 + sl); le32(o, 1); le32(o, 1);
    le16(o, 0x0409); put(o, label, sl);
}

/* After a restart in our mode: reopening ep0 resets the function, and the kernel then unregisters
 * the whole gadget (UDC empty) a moment later. Bring the mode back the way DJI switches modes.
 * At the first start of a boot sys.usb.config is still DJI's mode; tgd switches then. */
static void rebind_after_restart(void) {
    char cfg[PROP_VALUE_MAX] = "";
    __system_property_get("sys.usb.config", cfg);
    if (strcmp(cfg, TG_USB_CONFIG_MODE)) return;
    for (int t = 0; t < 30; t++) {
        usleep(100 * 1000);
        char udc[64] = "";
        if (tgc_read("/sys/kernel/config/usb_gadget/g1/UDC", udc, sizeof udc) < 0) return;
        if (udc[0] && udc[0] != '\n') continue;
        tgc_log('W', "usbd", "restarted in the USB mode and the gadget came unbound: binding it again");
        __system_property_set("sys.usb.config", "none");
        usleep(1000 * 1000);
        __system_property_set("sys.usb.config", TG_USB_CONFIG_MODE);
        return;
    }
}

int main(int argc, char **argv) {
    if (argc == 3 && !strcmp(argv[1], "--dump")) {      /* --dump <role 0..4>: descriptors, then strings */
        int i = argv[2][0] - '0';
        if (i < 0 || i >= NROLES) return 2;
        struct buf d, s;
        descriptors(&d, ROLES[i].protocol);
        strings(&s, ROLES[i].label);
        return write(1, d.b, d.n) == (ssize_t)d.n && write(1, s.b, s.n) == (ssize_t)s.n ? 0 : 1;
    }
    struct pollfd fds[NROLES];
    for (int i = 0; i < NROLES; i++) {
        char p[96];
        snprintf(p, sizeof p, "/dev/usb-ffs/%s/ep0", ROLES[i].name);
        int fd = open(p, O_RDWR | O_CLOEXEC);
        if (fd < 0) { tgc_log('E', "usbd", "%s: %s", p, strerror(errno)); return 1; }
        struct buf d, s;
        descriptors(&d, ROLES[i].protocol);
        strings(&s, ROLES[i].label);
        if (write(fd, d.b, d.n) != (ssize_t)d.n) { tgc_log('E', "usbd", "%s: descriptors: %s", ROLES[i].name, strerror(errno)); return 1; }
        if (write(fd, s.b, s.n) != (ssize_t)s.n) { tgc_log('E', "usbd", "%s: strings: %s", ROLES[i].name, strerror(errno)); return 1; }
        fds[i] = (struct pollfd){ .fd = fd, .events = POLLIN };
    }
    tgc_log('I', "usbd", "functions ready: placeholders 5-7, link 0, link 1");
    rebind_after_restart();
    for (;;) {
        if (poll(fds, NROLES, -1) < 0) { if (errno == EINTR) continue; tgc_log('E', "usbd", "poll: %s", strerror(errno)); return 1; }
        for (int i = 0; i < NROLES; i++) {
            if (!(fds[i].revents & POLLIN)) continue;
            uint8_t ev[FFS_EVENT_SIZE * 4];
            ssize_t r = read(fds[i].fd, ev, sizeof ev);
            if (r < 0) { if (errno == EINTR || errno == EAGAIN) continue; tgc_log('E', "usbd", "%s: ep0: %s", ROLES[i].name, strerror(errno)); return 1; }
            for (ssize_t k = 0; k + FFS_EVENT_SIZE <= r; k += FFS_EVENT_SIZE) {
                if (ev[k + 8] != FFS_EVENT_SETUP) continue;
                /* no class/vendor requests are defined: stall (I/O in the wrong direction) */
                uint8_t dummy;
                if (ev[k] & 0x80) (void)!read(fds[i].fd, &dummy, 0);
                else (void)!write(fds[i].fd, &dummy, 0);
            }
        }
    }
}
