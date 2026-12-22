/*
 * tg_hub.h — client interface of the tinkerglass hub (core.hub), and a small client helper.
 *
 * The hub is one core process that tgd starts with every session. It owns hardware that has
 * room for one user and shares it with mods, its clients. Providers are compiled into the hub:
 *
 *   TG_HUB_TOPIC_IMU       head attitude from the goggles' MCU, 100 Hz, shared: the first
 *                          subscriber starts the MCU stream, the last one (or its death) stops it.
 *   TG_HUB_TOPIC_USB_HOST  exclusive lease of the external USB-C port (f9100000.usb) in host/OTG
 *                          mode: refuses a second holder or active/connecting/unreadable PC gadget
 *                          (android0/state != DISCONNECTED), observes hardware M7 DRP or switches
 *                          idle → host, requires periodic keepalive, and restores peripheral/ADB on
 *                          release, crash, timeout or exit.
 *
 * Transport: a Unix SOCK_SEQPACKET socket at $TG_RUN_ROOT/<TG_FILE_HUB_SOCKET> (on the goggles
 * /data/tinkerglass/run/hub/hub.sock). One packet is one message: a tg_hub_hdr, then the
 * payload of its type. Payload sizes are fixed per type and version, both sides refuse anything
 * else. Native byte order (both ends run on the goggles).
 *
 *   client → hub   TG_HUB_HELLO     tg_hub_hello    first message: client name and version
 *                  TG_HUB_SUB       (none)          header.topic: start receiving / acquire lease
 *                  TG_HUB_UNSUB     (none)          header.topic: stop receiving / release lease
 *                  TG_HUB_KEEPALIVE (none)          header.topic: refresh an active lease watchdog
 *   hub → client   TG_HUB_WELCOME   tg_hub_welcome  answer to HELLO (status TG_HUB_OK)
 *                  TG_HUB_REPLY     (none)          answer to everything else; status says how it went
 *                  TG_HUB_SAMPLE    per topic       IMU: tg_hub_imu; USB_HOST: tg_hub_usb
 *                  TG_HUB_EVENT     (none)          status: what happened to a topic you subscribed
 *
 * Requests carry a seq chosen by the client (never 0); the reply echoes it. A refusal the hub
 * sends before it read a request (TG_HUB_E_FULL) has seq 0. In samples, seq counts the topic's
 * samples: a gap is the number of samples this client missed.
 *
 * Versions: tg_hub_hdr never changes. Everything after it belongs to TG_HUB_VERSION. A HELLO
 * with another version gets a TG_HUB_REPLY with status TG_HUB_E_VERSION and the hub's version
 * in its header, then the hub closes the connection.
 *
 * Rules the hub enforces: it never blocks on a client (a client that doesn't read in time loses
 * samples, nobody else does); closing the socket unsubscribes everything, also when the client
 * crashes; at most TG_LIMIT_HUB_CLIENTS_MAX clients.
 *
 * Usage (one connection per thread; see docs/mods.md):
 *
 *   tg_hub_welcome w;
 *   int st, fd = tg_hub_open("my_mod", &w, &st);           // connect + HELLO
 *   if (fd < 0) { ... tg_hub_strerror(st) ... }
 *   tg_hub_subscribe(fd, TG_HUB_TOPIC_IMU);
 *   tg_hub_msg m;
 *   while (tg_hub_recv(fd, &m, 100) >= 0)                  // 1 message, 0 timeout, -1 gone
 *       if (m.hdr.type == TG_HUB_SAMPLE && m.hdr.topic == TG_HUB_TOPIC_IMU) use(&m.u.imu);
 *   tg_hub_close(fd);                                      // also unsubscribes
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_HUB_H
#define TG_HUB_H

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "tg_contract.h"

#ifdef __cplusplus
extern "C" {
#endif

#define TG_HUB_VERSION 1
#define TG_HUB_MAGIC 0x42484754u            /* "TGHB" */

enum tg_hub_type {
    TG_HUB_HELLO = 1,
    TG_HUB_SUB = 2,
    TG_HUB_UNSUB = 3,
    TG_HUB_KEEPALIVE = 4,
    TG_HUB_WELCOME = 0x80,
    TG_HUB_REPLY = 0x81,
    TG_HUB_SAMPLE = 0x82,
    TG_HUB_EVENT = 0x83,
};

enum tg_hub_topic {
    TG_HUB_TOPIC_IMU = 1,
    TG_HUB_TOPIC_USB_HOST = 2,
    TG_HUB_TOPIC_MAX = 8,                   /* topics are < this (bits in tg_hub_welcome.topics) */
};

/* Status (header.status of replies and events; also returned by the helper functions). */
#define TG_HUB_OK 0
#define TG_HUB_E_VERSION (-1)      /* the hub speaks another version (in the reply's header) */
#define TG_HUB_E_PROTO (-2)        /* malformed or unexpected message */
#define TG_HUB_E_TOPIC (-3)        /* no such topic in this hub */
#define TG_HUB_E_FULL (-4)         /* too many clients */
#define TG_HUB_E_UNAVAILABLE (-5)  /* event: the hardware can't be started now (in use by DJI's own
                                      software, or the bus is not ready); the hub retries while
                                      you stay subscribed */
#define TG_HUB_E_FAILED (-6)       /* event: the provider failed; the hardware was stopped and the
                                      hub starts it again while you stay subscribed */
#define TG_HUB_E_NOHUB (-7)        /* helper: no hub listening (no session, or not reachable) */
#define TG_HUB_E_TIMEOUT (-8)      /* helper/event: no reply in time, or a lease watchdog expired */
#define TG_HUB_E_IO (-9)           /* helper: socket error or connection closed (errno is kept) */
#define TG_HUB_E_BUSY (-10)        /* exclusive topic or hardware in use (another lease, or
                                      active/connecting/unreadable PC USB host) */

typedef struct tg_hub_hdr {
    uint32_t magic;                         /* TG_HUB_MAGIC */
    uint16_t version;                       /* TG_HUB_VERSION of the sender */
    uint8_t type;                           /* enum tg_hub_type */
    uint8_t topic;                          /* enum tg_hub_topic, 0 = none */
    int32_t status;                         /* replies and events: TG_HUB_OK or TG_HUB_E_* */
    uint32_t seq;                           /* requests: echoed by the reply; samples: counter */
} tg_hub_hdr;

typedef struct tg_hub_hello {
    char name[32];                          /* for the hub's log: the mod id; NUL-padded */
} tg_hub_hello;

typedef struct tg_hub_welcome {
    uint32_t hub_pid;
    uint32_t topics;                        /* bit (1 << topic) for every provider in this hub */
} tg_hub_welcome;

/* TG_HUB_TOPIC_IMU: one MCU attitude packet (Glass 0x15/0x32), checked to be a unit quaternion. */
typedef struct tg_hub_imu {
    float w, x, y, z;                       /* unit quaternion; x = roll, y = pitch, z = yaw axis */
    uint32_t mcu_t_us;                      /* the MCU's timestamp (wraps) */
    uint32_t rate_hz;                       /* the rate the MCU reports (100) */
    uint64_t t_us;                          /* when the hub received it, CLOCK_MONOTONIC µs */
} tg_hub_imu;

/* TG_HUB_TOPIC_USB_HOST: external USB-C port state published to the active lease holder. */
enum tg_hub_usb_role {
    TG_HUB_USB_UNKNOWN = 0,
    TG_HUB_USB_IDLE = 1,
    TG_HUB_USB_PERIPHERAL = 2,
    TG_HUB_USB_HOST = 3,
    TG_HUB_USB_SWITCHING = 4,
    TG_HUB_USB_RESTORING = 5,
};

#define TG_HUB_USB_F_FORCED (1u << 0)       /* hub switched otg_state 0->2 (else hardware M7 DRP) */
#define TG_HUB_USB_F_VBUS   (1u << 1)       /* vbus_state == 1 */
#define TG_HUB_USB_F_DEVICE (1u << 2)       /* external USB device enumerated on bus 3/4 */
#define TG_HUB_USB_F_ACM    (1u << 3)       /* /dev/ttyACM* device node present */

typedef struct tg_hub_usb {
    uint32_t role;                          /* enum tg_hub_usb_role */
    uint32_t flags;                         /* TG_HUB_USB_F_* */
    uint16_t vid;                           /* external device idVendor, or 0 */
    uint16_t pid;                           /* external device idProduct, or 0 */
    uint32_t lease_left_ms;                 /* ms left before lease watchdog expires */
    char tty[16];                           /* e.g. "ttyACM0" (NUL-terminated), or "" */
} tg_hub_usb;

#define TG_HUB_PAYLOAD_MAX 48

typedef struct tg_hub_msg {
    tg_hub_hdr hdr;
    union {
        tg_hub_hello hello;
        tg_hub_welcome welcome;
        tg_hub_imu imu;
        tg_hub_usb usb;
        uint8_t raw[TG_HUB_PAYLOAD_MAX];
    } u;
} tg_hub_msg;

#ifndef __cplusplus
_Static_assert(sizeof(tg_hub_hdr) == 16, "tg_hub_hdr is 16 bytes in every version");
_Static_assert(offsetof(tg_hub_hdr, version) == 4 && offsetof(tg_hub_hdr, type) == 6 &&
               offsetof(tg_hub_hdr, status) == 8 && offsetof(tg_hub_hdr, seq) == 12, "tg_hub_hdr layout");
_Static_assert(sizeof(tg_hub_hello) == 32, "tg_hub_hello size");
_Static_assert(sizeof(tg_hub_welcome) == 8, "tg_hub_welcome size");
_Static_assert(sizeof(tg_hub_imu) == 32 && offsetof(tg_hub_imu, t_us) == 24, "tg_hub_imu layout");
_Static_assert(sizeof(tg_hub_usb) == 32 && offsetof(tg_hub_usb, tty) == 16, "tg_hub_usb layout");
_Static_assert(offsetof(tg_hub_msg, u) == 16 && sizeof(tg_hub_msg) == 64, "tg_hub_msg layout");
#endif

/* Payload size of a message type in this version (topic: for samples), -1 if unknown. */
static inline int tg_hub_payload_size(int type, int topic) {
    switch (type) {
    case TG_HUB_HELLO: return (int)sizeof(tg_hub_hello);
    case TG_HUB_WELCOME: return (int)sizeof(tg_hub_welcome);
    case TG_HUB_SUB: case TG_HUB_UNSUB: case TG_HUB_KEEPALIVE:
    case TG_HUB_REPLY: case TG_HUB_EVENT: return 0;
    case TG_HUB_SAMPLE:
        if (topic == TG_HUB_TOPIC_IMU) return (int)sizeof(tg_hub_imu);
        if (topic == TG_HUB_TOPIC_USB_HOST) return (int)sizeof(tg_hub_usb);
        return -1;
    default: return -1;
    }
}

/* 1 if a received packet of n bytes is a well-formed message of this version. A refusal of our
 * version (a TG_HUB_REPLY with TG_HUB_E_VERSION) is well-formed whatever version it names. */
static inline int tg_hub_valid(const tg_hub_msg *m, long n) {
    if (n < (long)sizeof(tg_hub_hdr) || n > (long)sizeof(tg_hub_msg) || m->hdr.magic != TG_HUB_MAGIC) return 0;
    if (m->hdr.type == TG_HUB_REPLY && m->hdr.status == TG_HUB_E_VERSION) return n == (long)sizeof(tg_hub_hdr);
    int want = tg_hub_payload_size(m->hdr.type, m->hdr.topic);
    return m->hdr.version == TG_HUB_VERSION && want >= 0 && n == (long)sizeof(tg_hub_hdr) + want;
}

static inline const char *tg_hub_strerror(int status) {
    switch (status) {
    case TG_HUB_OK: return "ok";
    case TG_HUB_E_VERSION: return "hub protocol version mismatch";
    case TG_HUB_E_PROTO: return "protocol error";
    case TG_HUB_E_TOPIC: return "no such topic";
    case TG_HUB_E_FULL: return "too many hub clients";
    case TG_HUB_E_UNAVAILABLE: return "not available now (hub retries)";
    case TG_HUB_E_FAILED: return "provider failed (hub restarts it)";
    case TG_HUB_E_NOHUB: return "no hub running";
    case TG_HUB_E_TIMEOUT: return "no reply from the hub";
    case TG_HUB_E_IO: return "hub connection lost";
    case TG_HUB_E_BUSY: return "resource busy";
    default: return "unknown hub status";
    }
}

/* The hub's socket: $TG_RUN_ROOT (set for apps by core.menu) or the contract's run dir. */
static inline int tg_hub_socket_path(char *out, size_t n) {
    const char *root = getenv("TG_RUN_ROOT");
    int r = snprintf(out, n, "%s/%s", root && *root ? root : TG_PATH_RUN, TG_FILE_HUB_SOCKET);
    return r > 0 && (size_t)r < n ? 0 : -1;
}

/* One message: 1 = got one in *m, 0 = timeout, -1 = connection closed, error, or a malformed
 * message (errno EPROTO). timeout_ms < 0 waits forever. */
static inline int tg_hub_recv(int fd, tg_hub_msg *m, int timeout_ms) {
    struct pollfd p = { fd, POLLIN, 0 };
    int r;
    do r = poll(&p, 1, timeout_ms); while (r < 0 && errno == EINTR);
    if (r < 0) return -1;
    if (r == 0) return 0;
    ssize_t n;
    do n = recv(fd, m, sizeof *m, MSG_TRUNC | MSG_DONTWAIT); while (n < 0 && errno == EINTR);
    /* the hub closed with our request unread: the kernel reports that first, but its last
     * message (a refusal) may still be queued behind it */
    if (n < 0 && errno == ECONNRESET && (n = recv(fd, m, sizeof *m, MSG_TRUNC | MSG_DONTWAIT)) <= 0) {
        errno = ECONNRESET;
        return -1;
    }
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return 0;
    if (n <= 0) { if (n == 0) errno = ECONNRESET; return -1; }
    if (!tg_hub_valid(m, (long)n)) { errno = EPROTO; return -1; }
    return 1;
}

static inline uint32_t tg_hub__seq(void) {
    static uint32_t s;
    if (++s == 0) s = 1;            /* 0 is the hub's "before any request" */
    return s;
}

/* Send a request and wait for its reply (samples and events that arrive first are dropped).
 * Returns the reply's status, or TG_HUB_E_TIMEOUT / TG_HUB_E_IO. */
static inline int tg_hub_call(int fd, tg_hub_msg *req, size_t len, tg_hub_msg *reply, int timeout_ms) {
    req->hdr.magic = TG_HUB_MAGIC;
    req->hdr.version = TG_HUB_VERSION;
    req->hdr.seq = tg_hub__seq();
    ssize_t w;
    do w = send(fd, req, len, MSG_NOSIGNAL); while (w < 0 && errno == EINTR);
    if (w != (ssize_t)len) {
        /* the hub may have refused us before reading anything (TG_HUB_E_FULL) and closed */
        if (tg_hub_recv(fd, reply, 100) > 0 && reply->hdr.type == TG_HUB_REPLY && reply->hdr.status < 0)
            return reply->hdr.status;
        return TG_HUB_E_IO;
    }
    struct timespec t0, t;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    for (;;) {
        clock_gettime(CLOCK_MONOTONIC, &t);
        long left = timeout_ms - ((t.tv_sec - t0.tv_sec) * 1000L + (t.tv_nsec - t0.tv_nsec) / 1000000L);
        if (left <= 0) return TG_HUB_E_TIMEOUT;
        int r = tg_hub_recv(fd, reply, (int)left);
        if (r < 0) return TG_HUB_E_IO;
        if (r == 0) continue;
        if ((reply->hdr.type == TG_HUB_REPLY || reply->hdr.type == TG_HUB_WELCOME) &&
            reply->hdr.seq == req->hdr.seq)
            return reply->hdr.status;
        /* seq 0: a refusal the hub sends before it read any request (full, not a hub message) */
        if (reply->hdr.type == TG_HUB_REPLY && reply->hdr.seq == 0 && reply->hdr.status < 0)
            return reply->hdr.status;
    }
}

/* Connect and say HELLO. Returns the socket (blocking, close-on-exec) or -1 with *status set:
 * TG_HUB_E_NOHUB (errno from connect), TG_HUB_E_VERSION (info->hub_pid = 0; the hub's version
 * is in *hub_version when given), TG_HUB_E_FULL, ... info may be NULL. */
static inline int tg_hub_open_v(const char *name, tg_hub_welcome *info, int *status, int *hub_version) {
    int st_dummy;
    if (!status) status = &st_dummy;
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    if (tg_hub_socket_path(a.sun_path, sizeof a.sun_path) < 0) { errno = ENAMETOOLONG; *status = TG_HUB_E_NOHUB; return -1; }
    /* non-blocking connect: a hub that is stopped can't keep us waiting on a full backlog */
    int fd = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) { *status = TG_HUB_E_IO; return -1; }
    if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) {
        int e = errno;
        close(fd);
        errno = e;
        *status = TG_HUB_E_NOHUB;
        return -1;
    }
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK);
    tg_hub_msg req, rep;
    memset(&req, 0, sizeof req);
    req.hdr.type = TG_HUB_HELLO;
    snprintf(req.u.hello.name, sizeof req.u.hello.name, "%s", name ? name : "");
    int st = tg_hub_call(fd, &req, sizeof(tg_hub_hdr) + sizeof(tg_hub_hello), &rep, 2000);
    if (st == TG_HUB_OK && rep.hdr.type != TG_HUB_WELCOME) st = TG_HUB_E_PROTO;
    if (st != TG_HUB_OK) {
        if (st == TG_HUB_E_VERSION && hub_version) *hub_version = rep.hdr.version;
        close(fd);
        *status = st;
        return -1;
    }
    if (info) *info = rep.u.welcome;
    *status = TG_HUB_OK;
    return fd;
}

static inline int tg_hub_open(const char *name, tg_hub_welcome *info, int *status) {
    return tg_hub_open_v(name, info, status, NULL);
}

static inline int tg_hub_request(int fd, int type, int topic) {
    tg_hub_msg req, rep;
    memset(&req, 0, sizeof req);
    req.hdr.type = (uint8_t)type;
    req.hdr.topic = (uint8_t)topic;
    return tg_hub_call(fd, &req, sizeof(tg_hub_hdr), &rep, 2000);
}

/* TG_HUB_OK, or TG_HUB_E_*. Subscribing twice is fine, so is unsubscribing what you don't have. */
static inline int tg_hub_subscribe(int fd, int topic) { return tg_hub_request(fd, TG_HUB_SUB, topic); }
static inline int tg_hub_unsubscribe(int fd, int topic) { return tg_hub_request(fd, TG_HUB_UNSUB, topic); }
static inline int tg_hub_keepalive(int fd, int topic) { return tg_hub_request(fd, TG_HUB_KEEPALIVE, topic); }

/* Exclusive external USB-C host lease helpers (TG_HUB_TOPIC_USB_HOST). */
static inline int tg_hub_usb_acquire(int fd) { return tg_hub_subscribe(fd, TG_HUB_TOPIC_USB_HOST); }
static inline int tg_hub_usb_keepalive(int fd) { return tg_hub_keepalive(fd, TG_HUB_TOPIC_USB_HOST); }
static inline int tg_hub_usb_release(int fd) { return tg_hub_unsubscribe(fd, TG_HUB_TOPIC_USB_HOST); }

/* Closing unsubscribes everything. */
static inline void tg_hub_close(int fd) {
    if (fd >= 0) close(fd);
}

/* IMU sample → degrees (ZYX). Verified on the goggles: +yaw = right, +pitch = up,
 * +roll = right ear down. Yaw has no fixed reference (it drifts): use it relative to a
 * moment you chose ("recenter"); pitch and roll are gravity-referenced. Needs -lm. */
static inline void tg_hub_imu_ypr(const tg_hub_imu *s, float *yaw, float *pitch, float *roll) {
    float w = s->w, x = s->x, y = s->y, z = s->z;
    float sp = 2.f * (w * y - z * x);
    if (sp > 1.f) sp = 1.f;
    if (sp < -1.f) sp = -1.f;
    const float deg = 180.f / 3.14159265358979f;
    *yaw = atan2f(2.f * (w * z + x * y), 1.f - 2.f * (y * y + z * z)) * deg;
    *pitch = asinf(sp) * deg;
    *roll = atan2f(2.f * (w * x + y * z), 1.f - 2.f * (x * x + y * y)) * deg;
}

#ifdef __cplusplus
}
#endif
#endif /* TG_HUB_H */
