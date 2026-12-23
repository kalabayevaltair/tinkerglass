// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * A hub client for the host tests, built on the SDK helper (device/sdk/tg_hub.h).
 *
 *   client NAME sub N          subscribe IMU, read N samples, unsubscribe, close
 *   client NAME hold           subscribe IMU and read until killed (never unsubscribes)
 *   client NAME slow MS N      subscribe IMU, read nothing for MS ms, then read N samples
 *   client NAME version V      say HELLO as protocol version V
 *   client NAME garbage        send a packet that is no hub message
 *   client NAME topic T        subscribe topic T
 *   client NAME usb-try        acquire USB_HOST, print status, release if ok
 *   client NAME usb-hold       acquire USB_HOST, print samples/events until killed (no keepalive)
 *   client NAME usb-keep MS N  acquire USB_HOST, send N keepalives every MS ms, then release
 *   client NAME lock-vendor    hold flock(LOCK_EX) on $TG_ROOT/vendor until killed
 *   client NAME usb-backpressure fill socket with replies, then let USB expire
 *
 * Prints one line per result ("ok …", "samples …", "status …") on stdout.
 */
#include <fcntl.h>
#include <signal.h>
#include <sys/file.h>

#include "tg_hub.h"

static int open_or_die(const char *name) {
    tg_hub_welcome w;
    int st, fd = tg_hub_open(name, &w, &st);
    if (fd < 0) { printf("open %d %s\n", st, tg_hub_strerror(st)); exit(2); }
    printf("welcome pid=%u topics=%u\n", w.hub_pid, w.topics);
    return fd;
}

/* read n samples (or until timeout_ms passes without one): count, seq gaps, events.
 * -1 if the hub closed the connection. */
static int read_samples(int fd, int n, int timeout_ms) {
    tg_hub_msg m;
    uint32_t first = 0, last = 0, gaps = 0;
    int got = 0, events = 0, r = 0;
    while (got < n) {
        r = tg_hub_recv(fd, &m, timeout_ms);
        if (r <= 0) break;
        if (m.hdr.type == TG_HUB_EVENT) { printf("event %d\n", m.hdr.status); events++; continue; }
        if (m.hdr.type != TG_HUB_SAMPLE || m.hdr.topic != TG_HUB_TOPIC_IMU) continue;
        float qn = m.u.imu.w * m.u.imu.w + m.u.imu.x * m.u.imu.x + m.u.imu.y * m.u.imu.y + m.u.imu.z * m.u.imu.z;
        if (qn < 0.9f || qn > 1.1f || m.u.imu.rate_hz != 100) { printf("bad sample\n"); exit(3); }
        if (got && m.hdr.seq != last + 1) gaps += m.hdr.seq - last - 1;
        if (!got) first = m.hdr.seq;
        last = m.hdr.seq;
        got++;
    }
    printf("samples %d first=%u last=%u gaps=%u events=%d%s\n", got, first, last, gaps, events, r < 0 ? " closed" : "");
    fflush(stdout);
    return r < 0 ? -1 : 0;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    if (argc < 3) return 2;
    const char *name = argv[1], *mode = argv[2];
    if (!strcmp(mode, "sub") && argc >= 4) {
        int fd = open_or_die(name);
        int st = tg_hub_subscribe(fd, TG_HUB_TOPIC_IMU);
        printf("subscribe %d\n", st);
        read_samples(fd, atoi(argv[3]), 3000);
        printf("unsubscribe %d\n", tg_hub_unsubscribe(fd, TG_HUB_TOPIC_IMU));
        tg_hub_close(fd);
        return 0;
    }
    if (!strcmp(mode, "hold")) {
        int fd = open_or_die(name);
        printf("subscribe %d\n", tg_hub_subscribe(fd, TG_HUB_TOPIC_IMU));
        while (read_samples(fd, 50, -1) == 0) {}
        return 1;
    }
    if (!strcmp(mode, "slow") && argc >= 5) {
        int fd = open_or_die(name);
        printf("subscribe %d\n", tg_hub_subscribe(fd, TG_HUB_TOPIC_IMU));
        usleep((useconds_t)atoi(argv[3]) * 1000);
        read_samples(fd, atoi(argv[4]), 3000);
        tg_hub_close(fd);
        return 0;
    }
    if (!strcmp(mode, "version") && argc >= 4) {
        char path[108];
        struct sockaddr_un a = { .sun_family = AF_UNIX };
        tg_hub_socket_path(path, sizeof path);
        memcpy(a.sun_path, path, strlen(path) + 1);
        int fd = socket(AF_UNIX, SOCK_SEQPACKET, 0);
        if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) { printf("connect failed\n"); return 2; }
        tg_hub_msg m;
        memset(&m, 0, sizeof m);
        m.hdr.magic = TG_HUB_MAGIC;
        m.hdr.version = (uint16_t)atoi(argv[3]);
        m.hdr.type = TG_HUB_HELLO;
        m.hdr.seq = 7;
        snprintf(m.u.hello.name, sizeof m.u.hello.name, "%s", name);
        send(fd, &m, sizeof(tg_hub_hdr) + sizeof(tg_hub_hello), MSG_NOSIGNAL);
        int r = tg_hub_recv(fd, &m, 2000);
        if (r <= 0) { printf("no reply\n"); return 0; }
        printf("reply type=0x%02x status=%d version=%u seq=%u\n", m.hdr.type, m.hdr.status, m.hdr.version, m.hdr.seq);
        r = tg_hub_recv(fd, &m, 2000);
        printf("then %s\n", r < 0 ? "closed" : r == 0 ? "open" : "more");
        return 0;
    }
    if (!strcmp(mode, "garbage")) {
        char path[108];
        struct sockaddr_un a = { .sun_family = AF_UNIX };
        tg_hub_socket_path(path, sizeof path);
        memcpy(a.sun_path, path, strlen(path) + 1);
        int fd = socket(AF_UNIX, SOCK_SEQPACKET, 0);
        if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) { printf("connect failed\n"); return 2; }
        send(fd, "hello", 5, MSG_NOSIGNAL);
        tg_hub_msg m;
        int r = tg_hub_recv(fd, &m, 2000);
        if (r > 0) printf("reply status=%d\n", m.hdr.status);
        r = tg_hub_recv(fd, &m, 2000);
        printf("then %s\n", r < 0 ? "closed" : "open");
        return 0;
    }
    if (!strcmp(mode, "topic") && argc >= 4) {
        int fd = open_or_die(name);
        printf("subscribe %d\n", tg_hub_subscribe(fd, atoi(argv[3])));
        tg_hub_close(fd);
        return 0;
    }
    if (!strcmp(mode, "usb-try")) {
        int fd = open_or_die(name);
        int st = tg_hub_usb_acquire(fd);
        printf("usb_acquire %d %s\n", st, tg_hub_strerror(st));
        if (st == TG_HUB_OK) {
            tg_hub_msg m;
            for (int i = 0; i < 10; i++) {
                int r = tg_hub_recv(fd, &m, 500);
                if (r <= 0) break;
                if (m.hdr.type == TG_HUB_EVENT) { printf("event %d\n", m.hdr.status); break; }
                if (m.hdr.type == TG_HUB_SAMPLE && m.hdr.topic == TG_HUB_TOPIC_USB_HOST) {
                    printf("usb role=%u flags=%u vid=%04x pid=%04x tty=%s\n",
                           m.u.usb.role, m.u.usb.flags, m.u.usb.vid, m.u.usb.pid, m.u.usb.tty);
                    if (m.u.usb.role == TG_HUB_USB_HOST) break;
                }
            }
            printf("usb_release %d\n", tg_hub_usb_release(fd));
        }
        tg_hub_close(fd);
        return 0;
    }
    if (!strcmp(mode, "usb-hold")) {
        int fd = open_or_die(name);
        int st = tg_hub_usb_acquire(fd);
        printf("usb_acquire %d\n", st);
        if (st != TG_HUB_OK) { tg_hub_close(fd); return 1; }
        tg_hub_msg m;
        for (;;) {
            int r = tg_hub_recv(fd, &m, 500);
            if (r < 0) { printf("closed\n"); break; }
            if (r == 0) continue;
            if (m.hdr.type == TG_HUB_EVENT) {
                printf("event %d\n", m.hdr.status);
                if (m.hdr.status == TG_HUB_E_TIMEOUT || m.hdr.status == TG_HUB_E_FAILED ||
                    m.hdr.status == TG_HUB_E_UNAVAILABLE || m.hdr.status == TG_HUB_E_BUSY) break;
            } else if (m.hdr.type == TG_HUB_SAMPLE && m.hdr.topic == TG_HUB_TOPIC_USB_HOST) {
                printf("usb role=%u flags=%u vid=%04x pid=%04x tty=%s\n",
                       m.u.usb.role, m.u.usb.flags, m.u.usb.vid, m.u.usb.pid, m.u.usb.tty);
            }
        }
        tg_hub_close(fd);
        return 0;
    }
    if (!strcmp(mode, "usb-keep") && argc >= 5) {
        int interval_ms = atoi(argv[3]);
        int count = atoi(argv[4]);
        int fd = open_or_die(name);
        int st = tg_hub_usb_acquire(fd);
        printf("usb_acquire %d\n", st);
        if (st != TG_HUB_OK) { tg_hub_close(fd); return 1; }
        for (int i = 0; i < count; i++) {
            usleep((useconds_t)interval_ms * 1000u);
            printf("keepalive %d\n", tg_hub_usb_keepalive(fd));
        }
        printf("usb_release %d\n", tg_hub_usb_release(fd));
        tg_hub_close(fd);
        return 0;
    }
    if (!strcmp(mode, "lock-vendor")) {
        const char *root = getenv("TG_ROOT");
        char p[256];
        snprintf(p, sizeof p, "%s/vendor", root && *root ? root : "");
        int fd = open(p, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (fd < 0 || flock(fd, LOCK_EX | LOCK_NB) < 0) { printf("lock failed\n"); return 2; }
        printf("locked\n");
        for (;;) pause();
    }
    if (!strcmp(mode, "usb-backpressure")) {
        int fd = open_or_die(name);
        int st = tg_hub_usb_acquire(fd);
        printf("usb_acquire %d\n", st);
        if (st != TG_HUB_OK) { tg_hub_close(fd); return 1; }
        /* Flood invalid-topic SUB requests without reading replies so the hub's 16 KiB
         * SOCK_SEQPACKET send buffer fills deterministically and reply(K) enters pending[0].
         * That switches the hub to POLLOUT and pauses reading requests K+1..sent. */
        int sent = 0, eagain_ms = 0;
        for (int i = 1; i <= 2048; i++) {
            tg_hub_msg req;
            memset(&req, 0, sizeof req);
            req.hdr.magic = TG_HUB_MAGIC;
            req.hdr.version = TG_HUB_VERSION;
            req.hdr.type = TG_HUB_SUB;
            req.hdr.topic = 5;
            req.hdr.seq = (uint32_t)i;
            ssize_t w = send(fd, &req, sizeof(tg_hub_hdr), MSG_DONTWAIT | MSG_NOSIGNAL);
            if (w == (ssize_t)sizeof(tg_hub_hdr)) {
                sent = i;
                eagain_ms = 0;
                continue;
            }
            if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                if (eagain_ms >= 100) break;
                usleep(2000);
                eagain_ms += 2;
                i--;
                continue;
            }
            printf("send failed errno=%d sent=%d\n", errno, sent);
            tg_hub_close(fd);
            return 1;
        }
        /* Wait past the short USB lease watchdog so hub_drop_topic() queues TG_HUB_EVENT
         * into pending[1] behind the blocked reply. */
        usleep(500 * 1000);
        tg_hub_msg m;
        int got_replies = 0, got_event = 0, ev_st = 0, ev_after_seq = -1, order_ok = 1;
        for (int i = 0; i < sent + 512 && !(got_replies == sent && got_event); i++) {
            int r = tg_hub_recv(fd, &m, 1500);
            if (r <= 0) break;
            if (m.hdr.type == TG_HUB_REPLY) {
                got_replies++;
                if (m.hdr.seq != (uint32_t)got_replies || m.hdr.topic != 5 || m.hdr.status != TG_HUB_E_TOPIC)
                    order_ok = 0;
            } else if (m.hdr.type == TG_HUB_EVENT && m.hdr.topic == TG_HUB_TOPIC_USB_HOST) {
                got_event++;
                ev_st = m.hdr.status;
                ev_after_seq = got_replies;
            }
        }
        printf("sent=%d replies=%d event_status=%d event_after_seq=%d order_ok=%d\n",
               sent, got_replies, ev_st, ev_after_seq, order_ok);
        tg_hub_close(fd);
        return (order_ok && sent > 1 && got_replies == sent && got_event == 1 &&
                ev_st == TG_HUB_E_TIMEOUT && ev_after_seq >= 1 && ev_after_seq < sent) ? 0 : 1;
    }
    return 2;
}
