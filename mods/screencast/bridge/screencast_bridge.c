// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * screencast_bridge — goggles side of Screen Cast: the drone's video to a PC over USB or the network.
 *
 *   dji_media_server ── liveview channel (MDC, H.264) ──► liveview.c ──┐
 *   dji_media_server ── wireless-decoder channel (MDC, NV12) ─► drone.c ┴─► send
 *                                                                          │
 *                                       a link stream (core.link), or TCP over the network mod's link
 *
 * Started by a launch request (tg screencast, the web panel, both through the control link): USB;
 * with --network (tg screencast --serve) the network's link or, when none is up, nothing; with --stop
 * (tg screencast --stop) it only stops a running bridge; or by a press on its page in More → tinkerglass → Mods ($TG_LAUNCHED_BY=menu): it stops a running bridge, or else serves on
 * the network mod's link when it is up or coming up (the Network switch), else USB. A bridge holds
 * $TG_RUN_DIR/bridge.lock for its lifetime; one that starts asks the holder to exit first.
 * USB: it offers a link stream (tg_stream.h: StreamOpen "screencast" on a link interface or over
 * ADB), writes its pid to $TG_RUN_DIR/ready, serves the first PC that opens it and exits: when
 * that PC leaves, or when none opens it and says HELO within FIRST_CLIENT_S each.
 * Network: the bridge reads the network mod's link with `network status` (net_ask.c; only the Network
 * switch starts or stops it), listens on TCP on the link's address and answers UDP discovery on its
 * interface (net.c), writes ready, and serves each connection in a process of its own, one casting
 * PC at a time, until stopped or NET_IDLE_S without a casting PC or a discovery request. The source
 * runs only while a PC is there. The bridge leaves the display
 * alone; it writes only its run dir. Wire format: bridge.h.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <net/if.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "bridge.h"
#include "net.h"
#include "net_ask.h"
#include "tg_contract.h"
#include "tg_status.h"
#include "tg_stream.h"

#define FIRST_CLIENT_S TG_LIMIT_SCREENCAST_FIRST_CLIENT_S      /* a PC opens the stream and says HELO within this each */
#define TAKEOVER_S TG_LIMIT_SCREENCAST_TAKEOVER_S              /* an older Screen Cast bridge has this long to exit */
#define SEND_STALL_MS TG_LIMIT_SCREENCAST_SEND_STALL_MS        /* the PC stopped reading: the session ends */
#define DRONE_DEFAULT_SCALE 2
#define DRONE_DEFAULT_FPS 30
#define CONFIG_MAX 4096
#define NET_EXIT_MS (TG_NETWORK_HOLD_POLL_MS + TG_NETWORK_STOP_WAIT_MS)
_Static_assert(NET_EXIT_MS + TG_LIMIT_SCREENCAST_TAKEOVER_S * 1000 <= TG_LIMIT_LINK_READY_MAX_MS, "a USB launch outwaits a network bridge");
#define CLOSE_MS (TG_CAST_NET_STOP_MS / 4)       /* a stopped session's DONE: within the stop's grace, with close_stream */
#define MAX_KIDS TG_CAST_NET_CLIENT_SLOTS

static FILE *g_log;
static char g_log_path[256];
static pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
static volatile sig_atomic_t g_exit;
static atomic_int g_stop;              /* the session ends */
static char g_end[160];                /* why (first reason wins) */
static int g_cfd = -1;
static int g_live_used;                /* DJI's client library ran in this process */
static int g_net;
static int g_helo_s = FIRST_CLIENT_S;
static int g_lock = -1;
static atomic_int *g_kid_cast;         /* network: per session slot, shared with the session processes */
static atomic_int *g_caster;           /* network: the slot + 1 of the one session that casts, 0 none (shared too) */
static int g_slot = -1;                /* this session process's slot */

uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000u + (uint64_t)ts.tv_nsec / 1000u;
}

const char *tmp_path(const char *name) {
    static char p[4][256];
    static int i;
    const char *d = getenv("TG_RUN_DIR");
    char *out = p[i++ & 3];
    snprintf(out, sizeof p[0], "%s/%s", d && *d ? d : TG_PATH_RUN "/screencast", name);
    return out;
}

/* The bridge and its session processes share the log. I7: the lines that reach /data are counted across them, so
 * a connection rate does not become a write rate. */
typedef struct { atomic_llong window_ms; atomic_int lines, left_out; } log_quota_t;
static log_quota_t *g_quota;

/* -1 over the quota (or no quota: then nothing goes to the file); else how many lines were left out before this one */
static int log_quota(void) {
    if (!g_quota) return -1;
    long long t = (long long)(now_us() / 1000), w = atomic_load(&g_quota->window_ms);
    int left = 0;
    if (t - w >= 60000 && atomic_compare_exchange_strong(&g_quota->window_ms, &w, t)) {
        atomic_store(&g_quota->lines, 0);
        left = atomic_exchange(&g_quota->left_out, 0);
    }
    if (atomic_fetch_add(&g_quota->lines, 1) < TG_CAST_NET_LOG_LINES_PER_MIN) return left;
    atomic_fetch_add(&g_quota->left_out, 1);
    return -1;
}

static int same_file(const struct stat *a, const struct stat *b) { return a->st_dev == b->st_dev && a->st_ino == b->st_ino; }

/* another process may have moved the log to .1: write to the one at the path (never through a link) */
static void log_follow(void) {
    struct stat ours, cur;
    if (fstat(fileno(g_log), &ours) == 0 && lstat(g_log_path, &cur) == 0 && same_file(&ours, &cur)) return;
    int fd = open(g_log_path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0644);
    FILE *f = fd < 0 ? NULL : fdopen(fd, "a");
    if (!f) {
        if (fd >= 0) close(fd);
        return;
    }
    fclose(g_log);
    g_log = f;
}

void vlog(const char *fmt, ...) {
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    pthread_mutex_lock(&g_log_mu);
    fprintf(stderr, "[screencast] %s\n", buf);
    int left = g_log ? log_quota() : -1;
    if (left >= 0) {
        log_follow();
        unsigned long long t = now_us() / 1000;
        if (left) fprintf(g_log, "%llu (%d lines left out: over %d a minute)\n", t, left, TG_CAST_NET_LOG_LINES_PER_MIN);
        fprintf(g_log, "%llu %s\n", t, buf);
        fflush(g_log);
        /* a cast of hours must not fill /data (I7): past the cap the log moves to .1, by one process (a record lock is
         * per process, where the session processes share the file description), and the others follow */
        struct stat ours, cur;
        int fd = fileno(g_log);
        struct flock lk = { .l_type = F_WRLCK, .l_whence = SEEK_SET };
        if (fstat(fd, &ours) == 0 && ours.st_size > TG_LIMIT_LOG_BYTES) {
            if (fcntl(fd, F_SETLKW, &lk) == 0) {
                char prev[300];
                snprintf(prev, sizeof prev, "%s.1", g_log_path);
                if (lstat(g_log_path, &cur) == 0 && same_file(&ours, &cur)) rename(g_log_path, prev);
                lk.l_type = F_UNLCK;
                fcntl(fd, F_SETLK, &lk);
                log_follow();
            }
            /* a log that could not be moved or replaced is not written on past its cap */
            if (fstat(fileno(g_log), &cur) != 0 || cur.st_size > TG_LIMIT_LOG_BYTES) {
                fclose(g_log);
                g_log = NULL;
            }
        }
    }
    pthread_mutex_unlock(&g_log_mu);
}

/* Home's row and card, the LIVE footer and the pill (mod.json home, tg_status.h). Only the bridge process writes
 * it and removes it on its way out; one that died leaves a dead pid in it, so Home shows the idle reading. */
static char g_status[TG_HOME_STATUS_MAX];

static void status_put(int tone, const char *value, const char *detail, const char *shortv, int viewers, const char *peers) {
    static const char *const tones[] = { "grey", "green", "amber", "red", "blue" };
    char text[TG_HOME_STATUS_MAX], count[12] = "-";
    if (viewers > 0) snprintf(count, sizeof count, "%d", viewers);
    int self = tg_status_self(text, sizeof text);
    if (self < 0 || (size_t)self >= sizeof text) return;
    int n = snprintf(text + self, sizeof text - (size_t)self, "tone=%s\nvalue=%s\ndetail=%s\nshort=%s\npill=cast %s %s\n%s",
                     tones[tone], value, detail, shortv, tones[tone], count, peers);
    if (n < 0 || (size_t)n >= sizeof text - (size_t)self) return;
    n += self;
    if (!strcmp(text, g_status)) return;
    if (tg_status_store(tmp_path(TG_HOME_STATUS), text) == 0) memcpy(g_status, text, (size_t)n + 1);
    else vlog("cannot write the status: %s", strerror(errno));
}

static void status_remove(void) {
    if (g_status[0]) unlink(tmp_path(TG_HOME_STATUS));
}

static void on_signal(int sig) { (void)sig; g_exit = 1; atomic_store(&g_stop, 1); }
int stopping(void) { return g_exit; }

/* ---- records ------------------------------------------------------------------------------ */

static void put32(uint8_t *p, uint32_t v) { v = htonl(v); memcpy(p, &v, 4); }
static uint32_t get32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return ntohl(v); }
static void put64(uint8_t *p, uint64_t v) { put32(p, (uint32_t)(v >> 32)); put32(p + 4, (uint32_t)v); }

/* After a stop, the DONE that says so may still go out until then (a stop otherwise cuts every write short). */
static uint64_t g_close_by;

static int write_all(const void *data, size_t n) {
    const uint8_t *p = data;
    uint64_t deadline = now_us() + SEND_STALL_MS * 1000ull;
    while (n) {
        ssize_t w = send(g_cfd, p, n, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (w > 0) { p += w; n -= (size_t)w; deadline = now_us() + SEND_STALL_MS * 1000ull; continue; }
        if (w < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) return -1;
        uint64_t t = now_us(), end = g_close_by && g_close_by < deadline ? g_close_by : deadline;
        if (t >= end || (g_exit && !g_close_by)) return -1;
        struct pollfd pf = { g_cfd, POLLOUT, 0 };
        poll(&pf, 1, (int)((end - t) / 1000) + 1);
    }
    return 0;
}

/* A record that went out in part leaves the PC mid-record: nothing may follow it, not even DONE. */
static int g_broken;

/* one record: tag, a fixed head, then data */
static int send_record(const char tag[4], const uint8_t *head, size_t head_n, const uint8_t *data, size_t data_n) {
    if (g_broken) return -1;
    uint8_t pre[8];
    put32(pre, (uint32_t)(4 + head_n + data_n));
    memcpy(pre + 4, tag, 4);
    if (write_all(pre, sizeof pre) < 0 || (head_n && write_all(head, head_n) < 0) || (data_n && write_all(data, data_n) < 0)) {
        g_broken = 1;
        return -1;
    }
    return 0;
}

static void send_done(const char *why) {
    send_record("DONE", (const uint8_t *)why, strlen(why), NULL, 0);
}

/* bytes from the PC, buffered: rx_more adds what arrives within ms (1), nothing (0), or the
 * stream ended (-1) */
static uint8_t g_rx[4096];
static size_t g_rx_n;

static int rx_more(int ms) {
    if (g_rx_n == sizeof g_rx) return -1;
    struct pollfd pf = { g_cfd, POLLIN, 0 };
    int r = poll(&pf, 1, ms);
    if (r < 0) return errno == EINTR ? 0 : -1;
    if (r == 0) return 0;
    ssize_t n = recv(g_cfd, g_rx + g_rx_n, sizeof g_rx - g_rx_n, 0);
    if (n < 0) return errno == EINTR || errno == EAGAIN ? 0 : -1;
    if (n == 0) return -1;
    g_rx_n += (size_t)n;
    return 1;
}

static void rx_drop(size_t n) {
    memmove(g_rx, g_rx + n, g_rx_n - n);
    g_rx_n -= n;
}

/* Skip the bytes before a HELO (an earlier session's leftovers); its body, or -1. */
static int await_hello(uint8_t body[SCREENCAST_HELO_BODY], uint64_t deadline) {
    static const uint8_t magic[8] = { 0, 0, 0, 4 + SCREENCAST_HELO_BODY, 'H', 'E', 'L', 'O' };
    size_t skipped = 0;
    while (!g_exit) {
        size_t at = 0;
        while (at + sizeof magic <= g_rx_n && memcmp(g_rx + at, magic, sizeof magic)) at++;
        if (at + sizeof magic <= g_rx_n) {               /* a whole magic: the bytes before it are stale */
            if (at) { skipped += at; rx_drop(at); }
            if (sizeof magic + SCREENCAST_HELO_BODY <= g_rx_n) {
                memcpy(body, g_rx + sizeof magic, SCREENCAST_HELO_BODY);
                rx_drop(sizeof magic + SCREENCAST_HELO_BODY);
                if (skipped) vlog("skipped %zu bytes before HELO", skipped);
                return 0;
            }
        } else if (g_rx_n >= sizeof magic) {             /* keep a partial magic */
            size_t keep = sizeof magic - 1;
            skipped += g_rx_n - keep;
            rx_drop(g_rx_n - keep);
        }
        uint64_t t = now_us();
        if (t >= deadline) return -1;
        if (rx_more((int)((deadline - t) / 1000) + 1) < 0) return -1;
    }
    return -1;
}

/* A complete record from the buffer: 1 (tag, body), 0 not yet, -1 malformed. */
static int rx_record(char tag[4], uint8_t *body, size_t cap, size_t *len) {
    if (g_rx_n < 8) return 0;
    uint32_t n = get32(g_rx);
    if (n < 4 || n - 4 > cap) return -1;
    if (g_rx_n < 4 + (size_t)n) return 0;
    memcpy(tag, g_rx + 4, 4);
    *len = n - 4;
    memcpy(body, g_rx + 8, *len);
    rx_drop(4 + n);
    return 1;
}

/* ---- the session ---------------------------------------------------------------------------- */

static int g_fps;
static uint32_t g_pixfmt;
static int g_scale;                    /* the drone source: 1, 2 or 4 */
static int g_w, g_h;                   /* the drone source: the size of its frames */
static dframe_t g_first;               /* the drone source: the frame INFO was made from, sent first */

static void end_session(const char *why) {
    if (!g_end[0]) snprintf(g_end, sizeof g_end, "%s", why);
    atomic_store(&g_stop, 1);
}

/* what one interval of a session sent, for the STAT record */
typedef struct {
    uint64_t due, lag, wmax, in0, drop0;
    uint32_t sent, bytes, minb, maxb, keys;
} acc_t;

/* t: when in and dropped were sampled, so the interval and the counter deltas start together */
static void acc_reset(acc_t *a, uint64_t t, uint64_t in, uint64_t dropped) {
    memset(a, 0, sizeof *a);
    a->due = t + 1000000u;
    a->in0 = in;
    a->drop0 = dropped;
}

static void acc_frame(acc_t *a, size_t n, int key, uint64_t lag, uint64_t write_us) {
    a->minb = a->sent && a->minb < n ? a->minb : (uint32_t)n;
    if (n > a->maxb) a->maxb = (uint32_t)n;
    a->sent++;
    a->bytes += (uint32_t)n;
    a->keys += (uint32_t)key;
    a->lag += lag;
    if (write_us > a->wmax) a->wmax = write_us;
}

/* once a second, from the source's running totals; the interval ends when they were read, so a
 * callback after that is in the next one */
static int stat_send(acc_t *a, const lv_counters_t *c) {
    uint64_t t = c->t, in = c->callbacks, dropped = c->dropped;
    uint32_t queue = c->queue;
    if (t < a->due) return 0;
    uint8_t b[SCREENCAST_STAT_BODY];
    uint32_t ms = (uint32_t)((t - (a->due - 1000000u)) / 1000u);
    put64(b, t);
    put32(b + 8, ms);
    put32(b + 12, (uint32_t)(in - a->in0));
    put32(b + 16, a->sent);
    put32(b + 20, (uint32_t)(dropped - a->drop0));
    put32(b + 24, queue);
    put32(b + 28, a->bytes);
    put32(b + 32, a->minb);
    put32(b + 36, a->maxb);
    put32(b + 40, a->keys);
    put32(b + 44, a->sent ? (uint32_t)(a->lag / a->sent) : 0);
    put32(b + 48, (uint32_t)a->wmax);
    int r = send_record("STAT", b, sizeof b, NULL, 0);
    acc_reset(a, t, in, dropped);
    return r;
}

static int send_info(uint32_t nonce, int w, int h) {
    uint8_t info[SCREENCAST_INFO_BODY];
    put32(info, SCREENCAST_VERSION);
    put32(info + 4, nonce);
    put32(info + 8, (uint32_t)w);
    put32(info + 12, (uint32_t)h);
    put32(info + 16, (uint32_t)g_fps);
    put32(info + 20, g_pixfmt);
    return send_record("INFO", info, sizeof info, NULL, 0);
}

/* A HELO after the accepted one: its PC skips everything before the INFO with its nonce, so a
 * stale HELO accepted first would leave the current PC waiting. A request for the same stream
 * (defaults resolved: NV12 scale 0 is the default scale) gets its own INFO, the liveview resuming
 * at a key frame; another request ends the session. */
static void second_hello(const uint8_t *body) {
    uint32_t pixfmt = get32(body + 8) ? get32(body + 8) : SCREENCAST_PIXFMT_H264, scale = get32(body + 12), fps = get32(body + 16);
    int same = get32(body) == SCREENCAST_VERSION && pixfmt == g_pixfmt &&
               (pixfmt == SCREENCAST_PIXFMT_H264 ? !scale && !fps
                : (scale ? scale : DRONE_DEFAULT_SCALE) == (uint32_t)g_scale && (fps ? fps : DRONE_DEFAULT_FPS) == (uint32_t)g_fps);
    if (!same) {
        /* this PC skips a DONE before the INFO with its nonce: it gets one, then the reason */
        send_info(get32(body + 4), g_w, g_h);
        end_session("the PC asked again with other settings: start the cast again");
        return;
    }
    vlog("a new HELO with the same request: answering it");
    if (g_pixfmt == SCREENCAST_PIXFMT_H264) liveview_restart();
    if (send_info(get32(body + 4), g_w, g_h) < 0) end_session("the PC stopped reading");
}

/* PING, QUIT and a later HELO, without waiting. A QUIT followed by a HELO in what has arrived is
 * an earlier session's (its HELO was answered first): the later PC's cast goes on. */
static void handle_pc(void) {
    char tag[4];
    uint8_t body[64];
    size_t len;
    int r, quit = 0;
    while (rx_more(0) > 0) {}
    while ((r = rx_record(tag, body, sizeof body, &len)) == 1) {
        if (!memcmp(tag, "PING", 4) && len >= 8) {
            uint8_t pong[16];
            memcpy(pong, body, 8);
            put64(pong + 8, now_us());
            if (send_record("PONG", pong, sizeof pong, NULL, 0) < 0) end_session("the PC stopped reading");
        } else if (!memcmp(tag, "QUIT", 4)) {
            quit = 1;
        } else if (!memcmp(tag, "HELO", 4) && len == SCREENCAST_HELO_BODY) {
            quit = 0;
            second_hello(body);
        }
    }
    if (quit) end_session("the PC quit");
    if (r < 0) end_session("malformed record from the PC");
    struct pollfd pf = { g_cfd, POLLIN, 0 };
    if (poll(&pf, 1, 0) == 1 && rx_more(0) < 0) end_session("the PC is gone");
}

/* The liveview source: the access units go out as they come, nothing is encoded here. */
static void stream_h264(void) {
    unsigned long sent = 0, dropped = 0;
    uint64_t bytes = 0, delay = 0, report = now_us() + 5000000u;
    uint32_t seq = 0;
    acc_t acc;
    lv_counters_t c;
    liveview_counters(&c);
    acc_reset(&acc, c.t, c.callbacks, c.dropped);
    while (!atomic_load(&g_stop)) {
        handle_pc();
        if (atomic_load(&g_stop)) break;
        liveview_counters(&c);
        if (stat_send(&acc, &c) < 0) { end_session("the PC stopped reading"); break; }
        au_t au;
        int r = liveview_next(&au, 20);
        if (r < 0) { end_session("liveview: the media data service died"); break; }
        if (r == 0) continue;
        uint8_t head[12];
        put64(head, au.pts_us);
        put32(head + 8, seq++);
        uint64_t w0 = now_us();
        int bad = send_record("FRAM", head, sizeof head, au.data, au.n) < 0;
        acc_frame(&acc, au.n, au.key, now_us() - au.pts_us, now_us() - w0);
        delay += now_us() - au.pts_us;
        bytes += au.n;
        sent++;
        free(au.data);
        if (bad) { end_session("the PC stopped reading"); break; }
        if (now_us() >= report) {
            unsigned long d = c.dropped;
            vlog("%lu frames, %.1f Mbit/s in 5 s, %.1f ms from the encoder to the write, %lu dropped", sent,
                 (double)bytes * 8 / 5e6, sent ? (double)delay / (double)sent / 1000.0 : 0.0, d - dropped);
            dropped = d;
            sent = 0;
            bytes = delay = 0;
            report = now_us() + 5000000u;
        }
    }
    end_session("stopped");
}

/* The drone source: decoded NV12 frames as they come, thinned and scaled by the source. */
static void stream_nv12(void) {
    unsigned long sent = 0, dropped = 0;
    uint64_t bytes = 0, delay = 0, report = now_us() + 5000000u;
    uint32_t seq = 0;
    acc_t acc;
    lv_counters_t c;
    drone_counters(&c);
    acc_reset(&acc, c.t, c.callbacks, c.dropped);
    while (!atomic_load(&g_stop)) {
        handle_pc();
        if (atomic_load(&g_stop)) break;
        drone_counters(&c);
        if (stat_send(&acc, &c) < 0) { end_session("the PC stopped reading"); break; }
        dframe_t fr;
        int r = 1;
        if (g_first.data) { fr = g_first; g_first.data = NULL; }
        else r = drone_next(&fr, 20);
        if (r < 0) { end_session("drone: the media data service died"); break; }
        if (r == 0) continue;
        if (fr.w != g_w || fr.h != g_h) {
            free(fr.data);
            end_session("drone: the video size changed");
            break;
        }
        uint8_t head[12];
        put64(head, fr.pts_us);
        put32(head + 8, seq++);
        uint64_t w0 = now_us();
        int bad = send_record("FRAM", head, sizeof head, fr.data, fr.n) < 0;
        acc_frame(&acc, fr.n, 1, now_us() - fr.pts_us, now_us() - w0);
        delay += now_us() - fr.pts_us;
        bytes += fr.n;
        sent++;
        free(fr.data);
        if (bad) { end_session("the PC stopped reading"); break; }
        if (now_us() >= report) {
            unsigned long d = c.dropped;
            vlog("%lu frames, %.1f Mbit/s in 5 s, %.1f ms from the callback to the write, %lu dropped", sent,
                 (double)bytes * 8 / 5e6, sent ? (double)delay / (double)sent / 1000.0 : 0.0, d - dropped);
            dropped = d;
            sent = 0;
            bytes = delay = 0;
            report = now_us() + 5000000u;
        }
    }
    end_session("stopped");
}

static int valid_scale(uint32_t s) {
    static const int ok[] = TG_LIMIT_SCREENCAP_SCALES;
    for (int i = 0; i < TG_LIMIT_SCREENCAP_SCALES_COUNT; i++) if ((uint32_t)ok[i] == s) return 1;
    return 0;
}

/* One viewer at a time, claimed once its request is known good: a connection that never says HELO holds nothing. */
static int cast_claim(void) {
    int none = 0;
    return atomic_compare_exchange_strong(g_caster, &none, g_slot + 1);
}

static void cast_release(int slot) {
    int mine = slot + 1;
    if (g_caster) atomic_compare_exchange_strong(g_caster, &mine, 0);
}

static void session(void) {
    uint8_t h[SCREENCAST_HELO_BODY];
    if (await_hello(h, now_us() + g_helo_s * 1000000ull) < 0) {
        vlog(g_exit ? "stopped" : "no PC within %d s", g_helo_s);
        return;
    }
    uint32_t version = get32(h), nonce = get32(h + 4), pixfmt = get32(h + 8), scale = get32(h + 12), fps = get32(h + 16);
    if (!pixfmt) pixfmt = SCREENCAST_PIXFMT_H264;
    char why[200];
    if (version != SCREENCAST_VERSION) {
        snprintf(why, sizeof why, "the PC speaks protocol %u, this bridge %u: update the mods or the PC side",
                 version, SCREENCAST_VERSION);
    } else if (pixfmt == SCREENCAST_PIXFMT_H264 && (scale || fps)) {
        snprintf(why, sizeof why, "the liveview stream has the size and rate the goggles encode it at: scale and fps must be 0");
    } else if ((pixfmt != SCREENCAST_PIXFMT_H264 && pixfmt != SCREENCAST_PIXFMT_NV12) ||
               (scale && !valid_scale(scale)) || fps > TG_LIMIT_SCREENCAST_FPS_MAX) {
        snprintf(why, sizeof why, "unsupported request: format %u, scale %u, %u fps", pixfmt, scale, fps);
    } else if (g_net && pixfmt == SCREENCAST_PIXFMT_NV12 && (scale ? scale : DRONE_DEFAULT_SCALE) != 4) {
        snprintf(why, sizeof why, "NV12 over the network needs --scale=4");
    } else if (g_net && !cast_claim()) {
        snprintf(why, sizeof why, "another PC is already casting: one at a time");
    } else {
        why[0] = 0;
    }
    g_pixfmt = pixfmt;
    const int live = g_pixfmt == SCREENCAST_PIXFMT_H264;
    g_scale = live ? 1 : scale ? (int)scale : DRONE_DEFAULT_SCALE;
    g_fps = live ? TG_LIVEVIEW_FPS_HINT : fps ? (int)fps : DRONE_DEFAULT_FPS;
    g_w = TG_SCREEN_W / g_scale;
    g_h = TG_SCREEN_H / g_scale;
    if (!why[0]) {
        g_live_used = 1;       /* DJI's library may start binder threads even when the open fails */
        if (live) {
            liveview_open(why, sizeof why);
        } else if (drone_open(g_scale, g_fps, why, sizeof why) == 0) {
            /* INFO carries the size of the frame that goes out first, not of one the queue may still replace */
            if (drone_next(&g_first, 0) == 1) { g_w = g_first.w; g_h = g_first.h; }
            else { drone_close(); snprintf(why, sizeof why, "drone: the first frame went away"); }
        }
    }
    if (send_info(nonce, g_w, g_h) < 0) {
        vlog("the PC is not reading");
        /* release the receiver and disconnect now, not at process death: the next bridge may be waiting */
        if (!why[0] && live) liveview_close();
        else if (!why[0]) drone_close();
        free(g_first.data);
        g_first.data = NULL;
        return;
    }
    if (why[0]) {
        vlog("%s", why);
        send_done(why);
        return;
    }
    if (g_kid_cast && g_slot >= 0) atomic_store(&g_kid_cast[g_slot], (int)g_pixfmt);
    if (!g_net) {
        status_put(TG_TONE_GREEN, "USB", "1 watching", "Casting", 1, live ? "viewer=USB\tH.264\n" : "viewer=USB\tNV12\n");
    }
    if (live) vlog("casting the liveview stream, H.264 %dx%d", TG_SCREEN_W, TG_SCREEN_H);
    else vlog("casting the drone's picture, NV12 %dx%d at up to %d fps", g_w, g_h, g_fps);
    if (live) { stream_h264(); liveview_close(); }
    else { stream_nv12(); drone_close(); }
    free(g_first.data);
    g_first.data = NULL;
    vlog("session ended: %s", g_end);
    /* an orderly stop is an end the PC is told of, not a broken stream: its DONE gets a bounded time */
    if (g_exit) g_close_by = now_us() + CLOSE_MS * 1000ull;
    send_done(g_exit ? "the bridge was stopped" : g_end);
}

/* ---- the link ----------------------------------------------------------------------------- */

static char g_ready[300];

static pid_t read_pid(const char *path) {
    char b[16] = "";
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    (void)!read(fd, b, sizeof b - 1);
    close(fd);
    return (pid_t)atoi(b);
}

/* 0, or -1 (logged) */
static int pid_write(char *path, size_t n, const char *name) {
    snprintf(path, n, "%s", tmp_path(name));
    char tmp[310], b[16];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    int len = snprintf(b, sizeof b, "%d\n", (int)getpid());
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    int ok = fd >= 0 && write(fd, b, (size_t)len) == len;
    if (fd >= 0 && close(fd) < 0) ok = 0;
    if (!ok || rename(tmp, path) < 0) {
        vlog("cannot write %s: %s", path, strerror(errno));
        unlink(tmp);
        path[0] = 0;
        return -1;
    }
    return 0;
}

static void pid_remove(const char *path) {
    if (path[0] && read_pid(path) == getpid()) unlink(path);
}

/* without the marker no PC says HELO over USB */
static int ready_write(void) { return pid_write(g_ready, sizeof g_ready, TG_FILE_APP_READY); }

static void ready_remove(void) { pid_remove(g_ready); }

/* A process-owned lock exposes its holder directly, even during a cold join. A stale ready
 * file is not authority to signal anyone, and a session child cannot inherit the claim. */
static pid_t bridge_owner(void) {
    struct flock f = { .l_type = F_WRLCK, .l_whence = SEEK_SET };
    if (fcntl(g_lock, F_GETLK, &f) < 0) return -1;
    return f.l_type == F_UNLCK ? 0 : f.l_pid;
}

/* what the holder serves, as it wrote into the lock file: "usb", "net", or "" before it has decided */
static int owner_serves_usb(void) {
    char m[8] = "";
    ssize_t r = pread(g_lock, m, sizeof m - 1, 0);
    return r > 0 && !strncmp(m, "usb\n", 4);
}

static int signal_owner(int pfd, pid_t pid, int sig) {
#ifdef SYS_pidfd_send_signal
    if (pfd >= 0) return syscall(SYS_pidfd_send_signal, pfd, sig, NULL, 0) == 0;
#endif
    (void)pfd;
    return kill(pid, sig) == 0;
}

/* /proc/<pid>/stat's start time: with the pid, the process itself; 0 when gone */
static unsigned long long start_of(pid_t pid) {
    char p[48], b[512];
    snprintf(p, sizeof p, "/proc/%d/stat", (int)pid);
    int fd = open(p, O_RDONLY | O_CLOEXEC);
    ssize_t n = fd < 0 ? -1 : read(fd, b, sizeof b - 1);
    if (fd >= 0) close(fd);
    if (n <= 0) return 0;
    b[n] = 0;
    unsigned long long t = 0;
    const char *rp = strrchr(b, ')');
    if (!rp || sscanf(rp + 1, " %*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %*u %*u %*d %*d %*d %*d %*d %*d %llu", &t) != 1) return 0;
    return t;
}

/* the file name of the program a process runs, "" when gone: a bridge whose binary an install replaced is still one
 * (its exe reads "<path> (deleted)") */
static void exe_name(pid_t pid, char *out, size_t n) {
    char p[48], path[256];
    snprintf(p, sizeof p, "/proc/%d/exe", (int)pid);
    ssize_t r = readlink(p, path, sizeof path - 1);
    out[0] = 0;
    if (r <= 0) return;
    path[r] = 0;
    char *del = strstr(path, " (deleted)");
    if (del) *del = 0;
    const char *base = strrchr(path, '/');
    snprintf(out, n, "%s", base ? base + 1 : path);
}

static int same_program(pid_t pid) {
    char ours[256], theirs[256];
    exe_name(getpid(), ours, sizeof ours);
    exe_name(pid, theirs, sizeof theirs);
    return ours[0] && !strcmp(ours, theirs);
}

static int take_over(void) {
    pid_t pid = bridge_owner();
    if (pid <= 1) return pid == 0 ? 0 : -1;
    int pfd = -1;
#if defined(SYS_pidfd_open) && defined(SYS_pidfd_send_signal)
    pfd = (int)syscall(SYS_pidfd_open, pid, 0);
    if (pfd < 0 && errno != ENOSYS) return errno == ESRCH ? 0 : -1;
#endif
    unsigned long long started = start_of(pid);
    if (!same_program(pid) || bridge_owner() != pid || !signal_owner(pfd, pid, SIGTERM)) {
        if (pfd >= 0) close(pfd);
        return bridge_owner() == pid ? -1 : 0;
    }
    int usb = owner_serves_usb();
    uint64_t deadline = now_us() + (usb ? TAKEOVER_S * 1000ull : NET_EXIT_MS) * 1000ull;
    while (bridge_owner() == pid && now_us() < deadline && !g_exit) usleep(50000);
    /* without a pidfd only the same process (start time, executable) still holding the lock gets the SIGKILL */
    int still = bridge_owner() == pid && (pfd >= 0 || (started && start_of(pid) == started && same_program(pid) &&
                bridge_owner() == pid));
    if (usb && still && !g_exit && signal_owner(pfd, pid, SIGKILL)) {
        fprintf(stderr, "[screencast] the running Screen Cast bridge did not exit: killed it\n");
        deadline = now_us() + 3000000u;
        while (bridge_owner() == pid && now_us() < deadline) usleep(50000);
    }
    if (pfd >= 0) close(pfd);
    return bridge_owner() == pid ? -1 : 1;
}

static void close_stream(void) {
    shutdown(g_cfd, SHUT_WR);
    uint64_t end = now_us() + 500000u;
    char b[512];
    for (uint64_t t = now_us(); t < end; t = now_us()) {
        struct pollfd pf = { g_cfd, POLLIN, 0 };
        if (poll(&pf, 1, (int)((end - t) / 1000) + 1) <= 0 || recv(g_cfd, b, sizeof b, 0) <= 0) break;
    }
}

/* The link: one stream from a host (StreamOpen "screencast": core.link connects it to the stream
 * socket in the run dir), on a link interface or over ADB. */
static int serve_link(void) {
    int sls = tg_stream_listen("screencast");
    if (sls < 0) { vlog("cannot offer the link stream: %s", strerror(errno)); return 1; }
    if (ready_write() < 0) {
        close(sls);
        return 1;
    }
    status_put(TG_TONE_BLUE, "USB", "Waiting for a PC", "On", 0, "");
    vlog("waiting for a PC (%d s)", FIRST_CLIENT_S);
    uint64_t deadline = now_us() + FIRST_CLIENT_S * 1000000ull;
    do g_cfd = tg_stream_accept(sls, 200); while (g_cfd < 0 && (errno == ETIMEDOUT || errno == EINTR) && !g_exit && now_us() < deadline);
    close(sls);
    if (g_cfd >= 0) {
        session();
        close_stream();
        close(g_cfd);
    } else if (g_exit || errno == ETIMEDOUT) {
        vlog(g_exit ? "stopped" : "no PC within %d s", FIRST_CLIENT_S);
    } else {
        vlog("the link stream: %s", strerror(errno));
    }
    ready_remove();
    return 0;
}

/* ---- the network: one session process per connection ------------------------------------- */

static pid_t g_kid[MAX_KIDS];
static net_probe_t g_probe;   /* the running link check, if g_probe.pid */
static char g_kid_addr[MAX_KIDS][INET_ADDRSTRLEN];

/* how long a SIGKILLed session process gets to be collected before the bridge goes on without it */
#define KILL_REAP_MS 500

static void on_child(int sig) { (void)sig; }

static int kids_alive(void) {
    int n = 0;
    for (int i = 0; i < MAX_KIDS; i++) n += g_kid[i] != 0;
    return n;
}

static int kids_casting(void) {
    int n = 0;
    for (int i = 0; i < MAX_KIDS; i++) n += g_kid[i] && (!g_kid_cast || atomic_load(&g_kid_cast[i]));
    return n;
}

static void status_net(const char *ip, int port) {
    char peers[TG_HOME_PEERS * 64] = "", detail[TG_STATUS_TEXT];
    size_t at = 0;
    int n = 0;
    for (int i = 0; i < MAX_KIDS; i++) {
        int f = g_kid[i] && g_kid_cast ? atomic_load(&g_kid_cast[i]) : 0;
        if (!f) continue;
        int k = n++ < TG_HOME_PEERS ? snprintf(peers + at, sizeof peers - at, "viewer=%s\t%s\n", g_kid_addr[i],
                                                f == SCREENCAST_PIXFMT_H264 ? "H.264" : "NV12") : 0;
        if (k > 0 && (size_t)k < sizeof peers - at) at += (size_t)k;
        else peers[at] = 0;
    }
    if (!n) {
        snprintf(detail, sizeof detail, "Waiting for a viewer on %s:%d", ip, port);
        status_put(TG_TONE_BLUE, "LAN", detail, "On", 0, "");
        return;
    }
    snprintf(detail, sizeof detail, "%d watching", n);
    status_put(TG_TONE_GREEN, "LAN", detail, "Casting", n, peers);
}

static void reap_kids(void) {
    for (int i = 0; i < MAX_KIDS; i++) {
        if (!g_kid[i]) continue;
        int st;
        pid_t r = waitpid(g_kid[i], &st, WNOHANG);
        if (r == 0) continue;
        if (r > 0)
            vlog("session process %d %s %d", (int)r, WIFEXITED(st) ? "exited with" : "died of signal",
                 WIFEXITED(st) ? WEXITSTATUS(st) : WTERMSIG(st));
        g_kid[i] = 0;
        cast_release(i);
    }
}

/* A session process that survives SIGKILL is stuck in the kernel with the source in its hands. It stays in g_kid, and
 * serve_net keeps the bridge (and bridge.lock, which no session process holds) until it is gone: a second viewer
 * must not start on a source the old one may still use. */
static void stop_kids(void) {
    for (int i = 0; i < MAX_KIDS; i++) if (g_kid[i]) kill(g_kid[i], SIGTERM);
    for (int t = 0; t < TG_CAST_NET_STOP_MS / 20 && kids_alive(); t++) {
        reap_kids();
        if (kids_alive()) usleep(20000);
    }
    for (int i = 0; i < MAX_KIDS; i++) {
        if (!g_kid[i]) continue;
        vlog("session process %d does not exit: killed", (int)g_kid[i]);
        kill(g_kid[i], SIGKILL);
    }
    for (int t = 0; t < KILL_REAP_MS / 10 && kids_alive(); t++) {
        reap_kids();
        if (kids_alive()) usleep(10000);
    }
    reap_kids();
}

static void spawn_client(int fd, int ls, int ud, const sigset_t *unblocked) {
    int slot = -1;
    for (int i = 0; i < MAX_KIDS && slot < 0; i++) if (!g_kid[i]) slot = i;
    if (slot < 0) {
        vlog("too many connections: dropped one");
        close(fd);
        return;
    }
    if (g_kid_cast) atomic_store(&g_kid_cast[slot], 0);
    struct sockaddr_in peer;
    socklen_t plen = sizeof peer;
    g_kid_addr[slot][0] = 0;
    if (getpeername(fd, (struct sockaddr *)&peer, &plen) == 0 && peer.sin_family == AF_INET)
        inet_ntop(AF_INET, &peer.sin_addr, g_kid_addr[slot], sizeof g_kid_addr[slot]);
    pid_t parent = getpid();
    pid_t pid = fork();
    if (pid < 0) {
        vlog("cannot fork a session process: %s", strerror(errno));
        close(fd);
        return;
    }
    if (pid == 0) {
        sigprocmask(SIG_SETMASK, unblocked, NULL);
        signal(SIGCHLD, SIG_DFL);
        prctl(PR_SET_PDEATHSIG, SIGTERM);
        if (getppid() != parent) _exit(0);
        close(ls);
        if (ud >= 0) close(ud);
        if (g_probe.pid && g_probe.fd >= 0) close(g_probe.fd);
        close(g_lock);
        g_slot = slot;
        g_cfd = fd;
        g_rx_n = 0;
        g_end[0] = 0;
        atomic_store(&g_stop, g_exit);
        session();
        cast_release(slot);
        close_stream();
        _exit(0);
    }
    close(fd);
    g_kid[slot] = pid;
    vlog("PC connected: session process %d", (int)pid);
}

typedef struct {
    int port;
    int discovery;
    int discovery_port;
} cast_cfg_t;

/* an empty value is the default, quietly; any other value that is not a port keeps def and is named in bad */
static int port_or(const char *key, const char *s, int def, char *bad, size_t n) {
    char *end;
    if (!*s) return def;
    errno = 0;
    long v = strtol(s, &end, 10);
    if (*s && !*end && !errno && v >= 1 && v <= 65535) return (int)v;
    size_t l = strlen(bad);
    snprintf(bad + l, n - l, "%s%s=%.20s", l ? ", " : "", key, s);
    return def;
}

/* $TG_CONFIG_FILE; a missing or malformed value keeps the default (a malformed one is logged once) */
static void cast_config(cast_cfg_t *c) {
    static char reported[100];
    *c = (cast_cfg_t){ TG_CAST_NET_PORT, 1, TG_CAST_NET_DISCOVERY_PORT };
    char path[300], text[CONFIG_MAX], v[32], bad[100] = "";
    const char *env = getenv("TG_CONFIG_FILE");
    snprintf(path, sizeof path, "%s", env && *env ? env : TG_PATH_CONFIG "/screencast.conf");
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    ssize_t n = fd < 0 ? -1 : read(fd, text, sizeof text - 1);
    if (fd >= 0) close(fd);
    if (n > 0) {
        text[n] = 0;
        if (conf_value(text, "port", v, sizeof v)) c->port = port_or("port", v, c->port, bad, sizeof bad);
        if (conf_value(text, "discovery", v, sizeof v)) c->discovery = strcmp(v, "0") != 0;
        if (conf_value(text, "discovery_port", v, sizeof v))
            c->discovery_port = port_or("discovery_port", v, c->discovery_port, bad, sizeof bad);
    }
    if (strcmp(bad, reported) && bad[0]) vlog("not a port from 1 to 65535: %s (the default is used)", bad);
    snprintf(reported, sizeof reported, "%s", bad);
}

typedef struct {
    int tcp, port, udp, udp_port;
    char tcp_why[200], udp_why[200];
} listeners_t;

static void bind_failed(char *last, size_t n, const char *why) {
    if (strcmp(last, why)) vlog("%s", why);
    snprintf(last, n, "%s", why);
}

/* Swap listening sockets, not accepted connections. Compare with what actually bound, so a port
 * that was taken is tried again on every poll while the old stream stays reachable at the endpoint
 * discovery advertises. */
static void listeners_apply(listeners_t *l, const char *ip, const cast_cfg_t *cfg) {
    char why[200];
    if (l->tcp < 0 || cfg->port != l->port) {
        int fd = net_listen(ip, cfg->port, why, sizeof why);
        if (fd >= 0) {
            if (l->tcp >= 0) close(l->tcp);
            l->tcp = fd;
            l->port = cfg->port;
            l->tcp_why[0] = 0;
            vlog("listening on %s TCP %d", ip, l->port);
        } else bind_failed(l->tcp_why, sizeof l->tcp_why, why);
    }
    if (l->tcp < 0) return;
    if (!cfg->discovery) {
        if (l->udp >= 0) { close(l->udp); l->udp = -1; }
    } else if (l->udp < 0 || cfg->discovery_port != l->udp_port) {
        int fd = net_discovery_open(cfg->discovery_port, why, sizeof why);
        if (fd >= 0) {
            if (l->udp >= 0) close(l->udp);
            l->udp = fd;
            l->udp_port = cfg->discovery_port;
            l->udp_why[0] = 0;
            vlog("discovery on UDP %d", cfg->discovery_port);
        } else bind_failed(l->udp_why, sizeof l->udp_why, why);
    }
}

/* the link check's answer, if there is one: 1 the bridge stops (the link is not the one it got) */
static int probe_answer(net_link_t *link, listeners_t *l, cast_cfg_t *cfg) {
    int held = g_probe.pid ? net_probe_step(&g_probe, link) : -1;
    if (held == 0) {
        vlog("the network mod does not confirm the link this bridge got (holder %s): stopping", link->holder);
        return 1;
    }
    if (held == 1) {
        cast_config(cfg);
        listeners_apply(l, link->ip, cfg);
    }
    return 0;
}

static int serve_net(net_link_t link) {
    cast_cfg_t cfg;
    vlog("%s %s, interface %s, address %s", link.link, link.mode, link.ifname, link.ip);
    cast_config(&cfg);
    unsigned ifindex = if_nametoindex(link.ifname);
    struct in_addr ip;
    listeners_t l = { .tcp = -1, .udp = -1 };
    if (!g_exit && ifindex && inet_pton(AF_INET, link.ip, &ip) == 1) listeners_apply(&l, link.ip, &cfg);
    if (l.tcp < 0) {
        if (!ifindex) vlog("the network's interface is gone");
        return g_exit ? 0 : 1;
    }
    /* a session process marks its slot once it casts: only a watching PC, or a well-formed discovery request on
     * the link, keeps the bridge from the idle exit */
    void *shared = mmap(NULL, (MAX_KIDS + 1) * sizeof *g_kid_cast, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    if (shared == MAP_FAILED) {
        vlog("cannot map the session state: %s", strerror(errno));
        if (l.udp >= 0) close(l.udp);
        close(l.tcp);
        return 1;
    }
    g_kid_cast = shared;
    g_caster = g_kid_cast + MAX_KIDS;
    ready_write();

    sigset_t block, unblocked;
    sigemptyset(&block);
    sigaddset(&block, SIGTERM);
    sigaddset(&block, SIGINT);
    sigaddset(&block, SIGCHLD);
    struct sigaction ch;
    memset(&ch, 0, sizeof ch);
    ch.sa_handler = on_child;
    sigaction(SIGCHLD, &ch, NULL);
    sigprocmask(SIG_BLOCK, &block, &unblocked);
    uint64_t active = now_us(), check = 0;
    int rc = 0;
    while (!g_exit) {
        uint64_t now = now_us();
        /* the address can outlive the grant (the network mod leaves the interface to DJI's Wi-Fi as it is), and an
         * unverified grant counts as ended: the stream has no password. The check is a child in the poll set below,
         * so nothing waits for it: accepting and discovery go on. */
        if (probe_answer(&link, &l, &cfg)) break;
        if (now >= check && !g_probe.pid) {
            if (!net_link_matches(l.tcp, link.ifname, ifindex, ip)) {
                vlog("%s no longer has %s: restart Screen Cast on the new link", link.ifname, link.ip);
                break;
            }
            if (net_probe_start(&g_probe) < 0) {
                vlog("cannot run the network program: stopping");
                break;
            }
            check = now + TG_NETWORK_HOLD_POLL_MS * 1000ull;
        }
        status_net(link.ip, l.port);
        /* before the reap: a session that cast and ended since the last pass still counts */
        if (kids_casting()) active = now;
        reap_kids();
        if (now - active >= TG_CAST_NET_IDLE_S * 1000000ull) {
            vlog("no PC for %d s: leaving", TG_CAST_NET_IDLE_S);
            break;
        }
        struct pollfd pf[3] = { { l.tcp, POLLIN, 0 }, { l.udp, POLLIN, 0 }, { g_probe.pid ? net_probe_fd(&g_probe) : -1, POLLIN, 0 } };
        int wait_ms = g_probe.pid ? net_probe_wait_ms(&g_probe) : 1000;
        struct timespec ts = { wait_ms / 1000, wait_ms % 1000 * 1000000L };
        int r = ppoll(pf, 3, &ts, &unblocked);
        if (r < 0 && errno != EINTR) { vlog("poll: %s", strerror(errno)); rc = 1; break; }
        if (r <= 0) continue;
        /* an answer that came with a connection is read first: no session starts on a link already found lost */
        if (probe_answer(&link, &l, &cfg)) break;
        if (pf[0].revents & (POLLERR | POLLHUP | POLLNVAL)) { vlog("the TCP listener failed"); rc = 1; break; }
        if (pf[1].revents & (POLLERR | POLLHUP | POLLNVAL)) {
            vlog("discovery stopped: the UDP socket failed");
            close(l.udp);
            l.udp = -1;
        } else if (pf[1].revents & POLLIN) {
            if (net_discovery_handle(l.udp, l.port, ifindex, ip) > 0) active = now_us();
        }
        if (pf[0].revents & POLLIN) {
            int fd = net_accept(l.tcp);
            if (fd >= 0) {
                spawn_client(fd, l.tcp, l.udp, &unblocked);
            } else if (errno != EAGAIN && errno != EINTR && errno != ECONNABORTED && errno != EPROTO) {
                vlog("accept: %s", strerror(errno));
                usleep(200000);
            }
        }
    }
    sigprocmask(SIG_SETMASK, &unblocked, NULL);
    signal(SIGCHLD, SIG_DFL);
    net_probe_kill(&g_probe);
    vlog("stopping");
    ready_remove();
    if (l.udp >= 0) close(l.udp);
    close(l.tcp);
    stop_kids();
    /* after the viewers are stopped: a check stuck in the kernel must not keep them streaming */
    if (!net_probe_reap(&g_probe, 200)) vlog("the network check %d does not exit", (int)g_probe.pid);
    /* the source may still be in a stuck session process's hands: exiting would drop bridge.lock and let another
     * launch start on it. A launch meanwhile finds this bridge and fails; it goes when the process does. */
    if (kids_alive()) {
        vlog("%d session process(es) do not exit: staying until they do", kids_alive());
        while (kids_alive()) {
            usleep(100000);
            reap_kids();
        }
        vlog("the last session process is gone");
    }
    return rc;
}

/* A launch that fails before it has a log of its own says so in the running bridge's, where tg screencast --serve
 * looks for it (stderr goes nowhere from the menu). 1, the exit code. */
static int launch_failed(const char *fmt, ...) {
    char why[300];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(why, sizeof why, fmt, ap);
    va_end(ap);
    fprintf(stderr, "[screencast] %s\n", why);
    int fd = open(tmp_path(TG_FILE_BRIDGE_LOG), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0644);
    if (fd >= 0) {
        dprintf(fd, "%llu not serving: %s\n", (unsigned long long)(now_us() / 1000), why);
        close(fd);
    }
    return 1;
}

int main(int argc, char **argv) {
    int only_net = argc == 2 && !strcmp(argv[1], "--network");
    int stop = argc == 2 && !strcmp(argv[1], "--stop");
    if (argc > 2 || (argc == 2 && !only_net && !stop)) {
        fprintf(stderr, "usage: %s [--network | --stop] (the PC chooses the source, size and rate in its HELO)\n", argv[0]);
        return 2;
    }
    /* A tap in the menu stops a running bridge, or starts one on the network link when the network mod has one to
     * give. A launch request (tg screencast, the panel, also those of older versions) starts one for USB, replacing
     * a running one; with --network it serves the network link or fails (no USB), with --stop it only stops one. */
    const char *by = getenv("TG_LAUNCHED_BY");
    int tap = by && !strcmp(by, "menu");
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;         /* no SA_RESTART: blocking calls return */
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    /* held from before the takeover to exit: two launches cannot both find no bridge and start one. It is written
     * (the mode, below): only a regular file of its own, never through a link. */
    g_lock = open(tmp_path(TG_FILE_SCREENCAST_LOCK), O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0644);
    struct stat ls;
    if (g_lock < 0 || fstat(g_lock, &ls) < 0 || !S_ISREG(ls.st_mode) || ls.st_nlink != 1) {
        return launch_failed("cannot use %s: %s", tmp_path(TG_FILE_SCREENCAST_LOCK),
                             g_lock < 0 ? strerror(errno) : "not a regular file of its own");
    }
    uint64_t deadline = now_us() + 2 * NET_EXIT_MS * 1000ull;
    struct flock claim = { .l_type = F_WRLCK, .l_whence = SEEK_SET };
    while (fcntl(g_lock, F_SETLK, &claim) < 0) {
        if (errno != EAGAIN && errno != EACCES && errno != EINTR) {
            return launch_failed("cannot lock %s: %s", TG_FILE_SCREENCAST_LOCK, strerror(errno));
        }
        if (g_exit) return 0;
        int prev = take_over();
        if (prev < 0 || now_us() >= deadline) {
            return launch_failed("the running Screen Cast bridge does not exit");
        }
        if ((tap || stop) && prev > 0) {
            fprintf(stderr, "[screencast] stopped the running Screen Cast bridge\n");
            return 0;
        }
        if (!prev) usleep(50000);
    }
    if (stop) return 0;
    /* what take_over reads: the holder serves "usb\n" (may be killed when it does not exit), "net\n", or "" undecided */
    if (ftruncate(g_lock, 0) < 0) {
        return launch_failed("cannot write %s: %s", TG_FILE_SCREENCAST_LOCK, strerror(errno));
    }
    /* the PC reads it for a refusal's reason (web/cast.ts) */
    snprintf(g_log_path, sizeof g_log_path, "%s", tmp_path(TG_FILE_BRIDGE_LOG));
    char prevlog[300];
    snprintf(prevlog, sizeof prevlog, "%s.1", g_log_path);
    rename(g_log_path, prevlog);
    g_log = fopen(g_log_path, "we");
    void *quota = mmap(NULL, sizeof *g_quota, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    g_quota = quota == MAP_FAILED ? NULL : quota;

    net_link_t link;
    if (tap || only_net) g_net = net_current(&g_exit, &link);
    if (g_exit) return 0;
    if (only_net && !g_net) {
        vlog("not serving: the network mod has no link to give (switch Network on and wait for it to join)");
        if (g_log) fclose(g_log);
        return 1;
    }
    if (pwrite(g_lock, g_net ? "net\n" : "usb\n", 4, 0) != 4) {
        vlog("cannot write %s: %s", TG_FILE_SCREENCAST_LOCK, strerror(errno));
        if (g_log) fclose(g_log);
        return 1;
    }
    vlog("mode %s", g_net ? (tap ? "network" : "network (asked)") : !tap ? "usb (asked)" : "usb (the network mod has no link to give)");
    status_put(TG_TONE_AMBER, "Starting…", g_net ? "Opening the network listener" : "Offering the link stream", "Starting", 0, "");
    int rc;
    if (g_net) {
        g_helo_s = TG_CAST_NET_HELLO_S;
        rc = serve_net(link);
    } else {
        rc = serve_link();
    }
    status_remove();
    if (g_log) fclose(g_log);
    /* DJI's client library keeps binder threads that outlive disconnect and touch its statics:
     * leave without running exit handlers */
    if (g_live_used) _exit(rc);
    return rc;
}
