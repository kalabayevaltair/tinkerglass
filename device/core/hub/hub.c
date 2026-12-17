// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * core.hub — the one core process that owns hardware with room for one user (see
 * docs/architecture.md, "Shared hardware"). tgd starts it with every session, restarts it if it dies and stops it
 * with the session; it runs outside dji_glasses, so a crash here never takes the UI down.
 *
 *   tinkerglass_hub              the hub (started by tgd)
 *   tinkerglass_hub -Z [-f]      recovery: send the MCU head-attitude stop; without -f only when no
 *                             hub runs (a running hub owns the stream and stops it itself)
 *   tinkerglass_hub --imu-helper internal: the IMU provider's bus helper (imu.c)
 *
 * Clients (mods) talk to it over a SOCK_SEQPACKET socket in run/hub/; the protocol is
 * device/sdk/tg_hub.h. One thread, one poll loop: requests, provider input and timers; no
 * call into a client ever blocks (full sockets lose samples, see hub_publish).
 *
 * Paths come from the contract (TG_PATH_RUN + TG_FILE_HUB_*); host test builds (-DTG_HOST) put
 * them under $TG_ROOT and use a fake MCU.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include "hub.h"

#ifndef TG_BUILD_VERSION
#define TG_BUILD_VERSION "dev"
#endif

#define MAX_CLIENTS TG_LIMIT_HUB_CLIENTS_MAX
#define HELLO_TIMEOUT_MS 2000
#define SNDBUF 16384                 /* per client: about 15 queued samples, then drops */
#define PENDING_MAX 4                /* reply + revocation events queued when socket is full */

static const hub_provider *const g_providers[] = { &hub_imu, &hub_usb };
#define NPROV ((int)(sizeof g_providers / sizeof g_providers[0]))

typedef struct client {
    int fd;                          /* -1 = free slot */
    pid_t pid;
    int ready;                       /* HELLO accepted */
    int closing;                     /* close once pending replies/events are out */
    char name[32];
    uint32_t subs;                   /* bit (1 << topic) */
    int64_t since;
    uint32_t sent, dropped;
    tg_hub_msg pending[PENDING_MAX]; /* replies/events that didn't fit into the socket yet */
    size_t pending_len[PENDING_MAX];
    int pending_n;
} client;

static client g_cl[MAX_CLIENTS];
static int g_nsubs[TG_HUB_TOPIC_MAX];
static uint32_t g_seq[TG_HUB_TOPIC_MAX];
static volatile sig_atomic_t g_term;

static void on_term(int sig) { (void)sig; g_term = 1; }

static const hub_provider *provider(int topic) {
    for (int i = 0; i < NPROV; i++)
        if (g_providers[i]->topic == topic) return g_providers[i];
    return NULL;
}

int hub_subscribers(int topic) { return topic > 0 && topic < TG_HUB_TOPIC_MAX ? g_nsubs[topic] : 0; }

/* ---- sending ---------------------------------------------------------------- */

static void fill_hdr(tg_hub_hdr *h, int type, int topic, int status, uint32_t seq) {
    h->magic = TG_HUB_MAGIC;
    h->version = TG_HUB_VERSION;
    h->type = (uint8_t)type;
    h->topic = (uint8_t)topic;
    h->status = status;
    h->seq = seq;
}

/* 1 sent, 0 no room (EAGAIN), -1 the client is gone */
static int send_msg(client *c, const tg_hub_msg *m, size_t len) {
    ssize_t w = send(c->fd, m, len, MSG_DONTWAIT | MSG_NOSIGNAL);
    if (w == (ssize_t)len) return 1;
    if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == ENOBUFS)) return 0;
    return -1;
}

/* Replies and revocation events are never lost: if the socket is full (or an earlier control
 * message is already queued), the message waits in the client's pending FIFO (the hub reads no
 * more requests from that client until it drains, and samples to it are dropped meanwhile, so
 * replies and revocation events always go out in order). */
static void reply(client *c, int type, int topic, int status, uint32_t seq, const void *payload, size_t plen) {
    tg_hub_msg m;
    memset(&m, 0, sizeof m);
    fill_hdr(&m.hdr, type, topic, status, seq);
    if (plen) memcpy(&m.u, payload, plen);
    size_t len = sizeof(tg_hub_hdr) + plen;
    if (c->pending_n == 0) {
        int r = send_msg(c, &m, len);
        if (r > 0) return;
        if (r < 0) { c->closing = 1; return; }
    }
    if (c->pending_n < PENDING_MAX) {
        c->pending[c->pending_n] = m;
        c->pending_len[c->pending_n] = len;
        c->pending_n++;
    } else {
        c->pending[PENDING_MAX - 1] = m;
        c->pending_len[PENDING_MAX - 1] = len;
    }
}

void hub_publish(int topic, const void *payload, size_t len) {
    if (topic <= 0 || topic >= TG_HUB_TOPIC_MAX || len > TG_HUB_PAYLOAD_MAX) return;
    uint32_t bit = 1u << topic;
    tg_hub_msg m;
    fill_hdr(&m.hdr, TG_HUB_SAMPLE, topic, TG_HUB_OK, ++g_seq[topic]);
    memcpy(&m.u, payload, len);
    for (int i = 0; i < MAX_CLIENTS; i++) {
        client *c = &g_cl[i];
        if (c->fd < 0 || !(c->subs & bit)) continue;
        int r = c->pending_n ? 0 : send_msg(c, &m, sizeof(tg_hub_hdr) + len);
        if (r > 0) c->sent++;
        else c->dropped++;           /* gone (r < 0): poll reports the hang-up next */
    }
}

void hub_event(int topic, int status) {
    if (topic <= 0 || topic >= TG_HUB_TOPIC_MAX) return;
    tg_hub_msg m;
    fill_hdr(&m.hdr, TG_HUB_EVENT, topic, status, 0);
    for (int i = 0; i < MAX_CLIENTS; i++)
        if (g_cl[i].fd >= 0 && (g_cl[i].subs & (1u << topic)) && !g_cl[i].pending_n)
            send_msg(&g_cl[i], &m, sizeof(tg_hub_hdr));
}

void hub_drop_topic(int topic, int status) {
    if (topic <= 0 || topic >= TG_HUB_TOPIC_MAX) return;
    uint32_t bit = 1u << topic;
    for (int i = 0; i < MAX_CLIENTS; i++) {
        client *c = &g_cl[i];
        if (c->fd < 0 || !(c->subs & bit)) continue;
        reply(c, TG_HUB_EVENT, topic, status, 0, NULL, 0);
        c->subs &= ~bit;
        if (g_nsubs[topic] > 0) g_nsubs[topic]--;
    }
}

/* ---- clients ---------------------------------------------------------------- */

static void unsubscribe(client *c, int topic) {
    uint32_t bit = 1u << topic;
    if (!(c->subs & bit)) return;
    c->subs &= ~bit;
    if (--g_nsubs[topic] == 0) {
        const hub_provider *p = provider(topic);
        tgc_log('I', "hub", "%s: last subscriber gone", p->name);
        p->stop();
    }
}

static int subscribe(client *c, int topic) {
    const hub_provider *p = provider(topic);
    if (!p) return TG_HUB_E_TOPIC;
    uint32_t bit = 1u << topic;
    if (c->subs & bit) {
        if (p->keepalive) return p->keepalive(tgc_mono_ms());
        return TG_HUB_OK;
    }
    if (p->exclusive && g_nsubs[topic] > 0) {
        tgc_log('W', "hub", "%s: refused %s (pid %d): exclusive topic busy", p->name, c->name, (int)c->pid);
        return TG_HUB_E_BUSY;
    }
    if (g_nsubs[topic] == 0) {
        tgc_log('I', "hub", "%s: first subscriber (%s, pid %d)", p->name, c->name, (int)c->pid);
        int rc = p->start(c->name, c->pid);
        if (rc < 0) return rc;
    }
    c->subs |= bit;
    g_nsubs[topic]++;
    return TG_HUB_OK;
}

static void drop_client(client *c, const char *why) {
    for (int t = 1; t < TG_HUB_TOPIC_MAX; t++) unsubscribe(c, t);
    if (c->ready)
        tgc_log('I', "hub", "client %s (pid %d) %s after %.1f s: %u samples, %u dropped", c->name, (int)c->pid, why,
                (double)(tgc_mono_ms() - c->since) / 1000.0, c->sent, c->dropped);
    close(c->fd);
    memset(c, 0, sizeof *c);
    c->fd = -1;
}

static void clean_name(char *dst, size_t n, const char *src) {
    size_t k = 0;
    for (size_t i = 0; src[i] && i < sizeof(((tg_hub_hello *)0)->name) && k + 1 < n; i++) {
        char ch = src[i];
        int ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
                 ch == '.' || ch == '_' || ch == '-';
        dst[k++] = ok ? ch : '?';
    }
    dst[k] = 0;
    if (!k) snprintf(dst, n, "unnamed");
}

static void handle_request(client *c) {
    tg_hub_msg m;
    ssize_t n = recv(c->fd, &m, sizeof m, MSG_TRUNC | MSG_DONTWAIT);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return;
    if (n <= 0) { drop_client(c, n == 0 ? "left" : "lost"); return; }
    if (n < (ssize_t)sizeof(tg_hub_hdr) || n > (ssize_t)sizeof m || m.hdr.magic != TG_HUB_MAGIC) {
        tgc_log('W', "hub", "client pid %d: not a hub message (%zd bytes), closing", (int)c->pid, n);
        reply(c, TG_HUB_REPLY, 0, TG_HUB_E_PROTO, 0, NULL, 0);
        c->closing = 1;
        return;
    }
    if (m.hdr.version != TG_HUB_VERSION) {
        /* the refusal is a bare header: its layout is the same in every version */
        tgc_log('W', "hub", "client pid %d speaks hub protocol %u, this hub %d: refused", (int)c->pid,
                (unsigned)m.hdr.version, TG_HUB_VERSION);
        reply(c, TG_HUB_REPLY, m.hdr.topic, TG_HUB_E_VERSION, m.hdr.seq, NULL, 0);
        c->closing = 1;
        return;
    }
    if (!tg_hub_valid(&m, (long)n) || (!c->ready && m.hdr.type != TG_HUB_HELLO)) {
        tgc_log('W', "hub", "client pid %d: bad message (type 0x%02x, %zd bytes), closing", (int)c->pid,
                m.hdr.type, n);
        reply(c, TG_HUB_REPLY, m.hdr.topic, TG_HUB_E_PROTO, m.hdr.seq, NULL, 0);
        c->closing = 1;
        return;
    }
    int topic = m.hdr.topic;
    switch (m.hdr.type) {
    case TG_HUB_HELLO: {
        if (c->ready) { reply(c, TG_HUB_REPLY, 0, TG_HUB_E_PROTO, m.hdr.seq, NULL, 0); return; }
        clean_name(c->name, sizeof c->name, m.u.hello.name);
        c->ready = 1;
        c->since = tgc_mono_ms();
        tg_hub_welcome w = { (uint32_t)getpid(), 0 };
        for (int i = 0; i < NPROV; i++) w.topics |= 1u << g_providers[i]->topic;
        tgc_log('I', "hub", "client %s (pid %d) connected", c->name, (int)c->pid);
        reply(c, TG_HUB_WELCOME, 0, TG_HUB_OK, m.hdr.seq, &w, sizeof w);
        return;
    }
    case TG_HUB_SUB: {
        if (!provider(topic)) { reply(c, TG_HUB_REPLY, topic, TG_HUB_E_TOPIC, m.hdr.seq, NULL, 0); return; }
        int st = subscribe(c, topic);
        reply(c, TG_HUB_REPLY, topic, st, m.hdr.seq, NULL, 0);
        return;
    }
    case TG_HUB_UNSUB:
        if (!provider(topic)) { reply(c, TG_HUB_REPLY, topic, TG_HUB_E_TOPIC, m.hdr.seq, NULL, 0); return; }
        unsubscribe(c, topic);
        reply(c, TG_HUB_REPLY, topic, TG_HUB_OK, m.hdr.seq, NULL, 0);
        return;
    case TG_HUB_KEEPALIVE: {
        const hub_provider *p = provider(topic);
        if (!p) { reply(c, TG_HUB_REPLY, topic, TG_HUB_E_TOPIC, m.hdr.seq, NULL, 0); return; }
        if (!(c->subs & (1u << topic))) { reply(c, TG_HUB_REPLY, topic, TG_HUB_E_PROTO, m.hdr.seq, NULL, 0); return; }
        int st = p->keepalive ? p->keepalive(tgc_mono_ms()) : TG_HUB_OK;
        reply(c, TG_HUB_REPLY, topic, st, m.hdr.seq, NULL, 0);
        return;
    }
    default:                         /* hub → client types sent by a client */
        reply(c, TG_HUB_REPLY, topic, TG_HUB_E_PROTO, m.hdr.seq, NULL, 0);
        return;
    }
}

static void flush_pending(client *c) {
    while (c->pending_n > 0) {
        int r = send_msg(c, &c->pending[0], c->pending_len[0]);
        if (r > 0) {
            c->pending_n--;
            if (c->pending_n > 0) {
                memmove(&c->pending[0], &c->pending[1], (size_t)c->pending_n * sizeof c->pending[0]);
                memmove(&c->pending_len[0], &c->pending_len[1], (size_t)c->pending_n * sizeof c->pending_len[0]);
            }
        } else if (r == 0) {
            return;
        } else {
            c->pending_n = 0;
            c->closing = 1;
            return;
        }
    }
}

static void accept_clients(int ls) {
    for (;;) {
        int fd = accept4(ls, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (fd < 0) return;
        client *c = NULL;
        for (int i = 0; i < MAX_CLIENTS && !c; i++) if (g_cl[i].fd < 0) c = &g_cl[i];
        if (!c) {
            tg_hub_msg m;
            fill_hdr(&m.hdr, TG_HUB_REPLY, 0, TG_HUB_E_FULL, 0);
            ssize_t w = send(fd, &m, sizeof(tg_hub_hdr), MSG_DONTWAIT | MSG_NOSIGNAL);
            (void)w;
            close(fd);
            tgc_log('W', "hub", "client refused: %d clients already", MAX_CLIENTS);
            continue;
        }
        memset(c, 0, sizeof *c);
        c->fd = fd;
        c->since = tgc_mono_ms();
        int sz = SNDBUF;
        setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sz, sizeof sz);
        struct ucred cr;
        socklen_t cl = sizeof cr;
        if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cr, &cl) == 0) c->pid = cr.pid;
    }
}

/* ---- the hub ---------------------------------------------------------------- */

static int take_lock(void) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_HUB_LOCK);
    int fd = open(p, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd < 0) { tgc_log('E', "hub", "cannot open %s: %s", p, strerror(errno)); return -1; }
    if (flock(fd, LOCK_EX | LOCK_NB) < 0) {
        tgc_log('E', "hub", "another hub is running (%s held)", p);
        close(fd);
        return -1;
    }
    char b[16];
    int n = snprintf(b, sizeof b, "%d\n", (int)getpid());
    if (ftruncate(fd, 0) == 0) { ssize_t w = pwrite(fd, b, (size_t)n, 0); (void)w; }
    return fd;                       /* held while the hub runs; `-Z` checks it */
}

static int open_socket(char *path, size_t n) {
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    tgc_join(path, n, TG_PATH_RUN, TG_FILE_HUB_SOCKET);
    if (strlen(path) >= sizeof a.sun_path) { tgc_log('E', "hub", "socket path too long: %s", path); return -1; }
    memcpy(a.sun_path, path, strlen(path) + 1);
    int fd = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) { tgc_log('E', "hub", "socket: %s", strerror(errno)); return -1; }
    unlink(path);                    /* left by a hub that died; the lock says none runs now */
    mode_t old = umask(0117);        /* srw-rw----: root and its group */
    int r = bind(fd, (struct sockaddr *)&a, sizeof a);
    umask(old);
    if (r < 0 || listen(fd, MAX_CLIENTS) < 0) {
        tgc_log('E', "hub", "bind/listen %s: %s", path, strerror(errno));
        close(fd);
        return -1;
    }
    return fd;
}

static int run_hub(void) {
    /* tgd is our parent; if it dies, so do we (and our helpers stop the hardware) */
    prctl(PR_SET_PDEATHSIG, SIGTERM);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_term;         /* no SA_RESTART: poll returns at once */
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    for (int i = 0; i < MAX_CLIENTS; i++) g_cl[i].fd = -1;

    int lock = take_lock();
    if (lock < 0) return 1;
    for (int i = 0; i < NPROV; i++) g_providers[i]->init();
    char path[TGC_PATH_MAX];
    int ls = open_socket(path, sizeof path);
    if (ls < 0) {
        for (int i = 0; i < NPROV; i++) g_providers[i]->shutdown();
        return 1;
    }
    tgc_log('I', "hub", "%s: listening on %s (protocol %d)", TG_BUILD_VERSION, path, TG_HUB_VERSION);

    while (!g_term) {
        struct pollfd pfd[1 + MAX_CLIENTS + NPROV];
        int cix[MAX_CLIENTS], pix[NPROV], n = 0;
        pfd[n++] = (struct pollfd){ ls, POLLIN, 0 };
        for (int i = 0; i < MAX_CLIENTS; i++) {
            cix[i] = -1;
            if (g_cl[i].fd < 0) continue;
            cix[i] = n;
            pfd[n++] = (struct pollfd){ g_cl[i].fd, g_cl[i].pending_n ? POLLOUT : POLLIN, 0 };
        }
        for (int i = 0; i < NPROV; i++) {
            int fd = g_providers[i]->fd();
            pix[i] = fd >= 0 ? n : -1;
            if (fd >= 0) pfd[n++] = (struct pollfd){ fd, POLLIN, 0 };
        }
        int r = poll(pfd, (nfds_t)n, 100);
        if (g_term) break;
        if (r > 0) {
            if (pfd[0].revents & POLLIN) accept_clients(ls);
            for (int i = 0; i < MAX_CLIENTS; i++) {
                if (cix[i] < 0 || g_cl[i].fd < 0) continue;
                short ev = pfd[cix[i]].revents;
                if (ev & POLLOUT) flush_pending(&g_cl[i]);
                else if (ev & POLLIN) handle_request(&g_cl[i]);
                else if (ev & (POLLHUP | POLLERR | POLLNVAL)) drop_client(&g_cl[i], "left");
            }
            for (int i = 0; i < NPROV; i++)
                if (pix[i] >= 0 && pfd[pix[i]].revents) g_providers[i]->readable();
        }
        int64_t now = tgc_mono_ms();
        for (int i = 0; i < MAX_CLIENTS; i++) {
            client *c = &g_cl[i];
            if (c->fd < 0) continue;
            if (c->closing && !c->pending_n) drop_client(c, "closed by the hub");
            else if (!c->ready && now - c->since > HELLO_TIMEOUT_MS) drop_client(c, "no hello");
        }
        for (int i = 0; i < NPROV; i++) g_providers[i]->tick(now);
    }

    tgc_log('I', "hub", "stopping");
    close(ls);
    unlink(path);
    for (int i = 0; i < MAX_CLIENTS; i++)
        if (g_cl[i].fd >= 0) drop_client(&g_cl[i], "dropped: the hub stops");
    for (int i = 0; i < NPROV; i++) g_providers[i]->shutdown();
    tgc_log('I', "hub", "stopped");
    close(lock);
    return 0;
}

int main(int argc, char **argv) {
    int rc;
    if (argc >= 2 && !strcmp(argv[1], "--imu-helper")) rc = imu_helper_main();
    else if (argc >= 2 && !strcmp(argv[1], "-Z")) rc = imu_stop_cli(argc >= 3 && !strcmp(argv[2], "-f"));
    else if (argc >= 2 && !strcmp(argv[1], "--usb-restore")) rc = usb_restore_cli(argc >= 3 && !strcmp(argv[2], "-f"));
    else if (argc == 1) rc = run_hub();
    else {
        fprintf(stderr, "usage: tinkerglass_hub                 the hub (tgd starts it with the session)\n"
                        "       tinkerglass_hub -Z [-f]         send the MCU head-attitude stop (recovery);\n"
                        "                                       -f: even while a hub runs\n"
                        "       tinkerglass_hub --usb-restore [-f] restore USB peripheral mode (recovery);\n"
                        "                                       -f: even while a hub runs or no marker exists\n");
        rc = 2;
    }
    _exit(rc);                       /* the bus framework's atexit handlers never run */
}
