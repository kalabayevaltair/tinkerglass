// SPDX-License-Identifier: AGPL-3.0-or-later
/* core.link: a client's byte streams to a mod (tg_stream.h), on channels 1-255 of its
 * connection. */
#include "link_internal.h"

/* ---- streams: a client's byte streams to a mod, on channels 1-255 of its connection --------- */

/* Ends the stream in `slot` (under smu): nobody writes it any more, and the mod sees EOF at once.
 * Its pump closes the socket and frees the slot when it notices; before the pump runs, this does. */
static void stream_end(iface *f, int slot) {
    stream *s = &f->streams[slot];
    int fd = atomic_exchange(&s->fd, -1);
    if (fd < 0) return;
    shutdown(fd, SHUT_RDWR);
    if (!s->pumped) { close(fd); s->busy = 0; }
}

void streams_end(iface *f) {
    pthread_mutex_lock(&f->smu);
    for (int i = 0; i < STREAMS_MAX; i++) stream_end(f, i);
    pthread_mutex_unlock(&f->smu);
}

/* The reader's, for a Hello it queues: the old client's streams end, and a StreamOpen of that
 * client still in the queue ahead of the Hello publishes nothing (do_stream_open). */
void streams_hello(iface *f) {
    pthread_mutex_lock(&f->smu);
    f->hellos_read++;
    for (int i = 0; i < STREAMS_MAX; i++) stream_end(f, i);
    pthread_mutex_unlock(&f->smu);
}

/* To the client that opened the stream only (gen): a later client may use the same channel. */
static void send_stream_closed(iface *f, int channel, const char *reason, unsigned gen) {
    static __thread server_msg m;
    uint8_t out[FRAME_HDR + 160];
    memset(&m, 0, sizeof m);
    m.which_body = tinkerglass_control_v1_ServerMessage_event_tag;
    m.body.event.which_body = tinkerglass_control_v1_Event_stream_closed_tag;
    tinkerglass_control_v1_StreamClosed *sc = &m.body.event.body.stream_closed;
    sc->channel = (uint32_t)channel;
    snprintf(sc->reason, sizeof sc->reason, "%s", reason);
    lg('I', "%s: stream %d ended: %s", f->name, channel, reason);
    int len = encode_frame(out, sizeof out, &m, f->name);
    if (len > 0) out_send(f, out, (size_t)len, 1, gen, NULL, -1);
}

typedef struct pump_arg { iface *f; int slot, fd, channel; unsigned gen; } pump_arg;

/* The mod's side of one stream: what it writes goes out as frames of the stream's channel, as
 * fast as the host reads them (USB flow control). Its frame waits in the writer's stream queue
 * (ahead of control frames), without the pump holding the writer's mutex across the write. */
static void *pump(void *arg) {
    pump_arg a = *(pump_arg *)arg;
    free(arg);
    sigset_t sigs;
    sigfillset(&sigs);
    pthread_sigmask(SIG_BLOCK, &sigs, NULL);
    iface *f = a.f;
    stream *s = &f->streams[a.slot];
    uint8_t *buf = malloc(FRAME_HDR + STREAM_CHUNK);
    char why[96] = "the mod closed the stream";
    if (!buf) snprintf(why, sizeof why, "no memory for the stream");
    while (buf) {
        ssize_t n = read(a.fd, buf + FRAME_HDR, STREAM_CHUNK);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) snprintf(why, sizeof why, "reading from the mod: %s", strerror(errno));
        if (n <= 0) break;
        put_header(buf, a.channel, (uint32_t)n);
        int rc = out_send(f, buf, FRAME_HDR + (size_t)n, 0, 0, s, a.fd);
        if (rc < 0) snprintf(why, sizeof why, "the connection's write failed");
        if (rc) break;
    }
    pthread_mutex_lock(&f->smu);
    int expect = a.fd, mine = atomic_compare_exchange_strong(&s->fd, &expect, -1);
    int report = mine;
    if (!mine && s->why[0]) {
        snprintf(why, sizeof why, "%s", s->why);
        report = 1;
    }
    s->why[0] = 0;
    pthread_mutex_unlock(&f->smu);
    if (report) send_stream_closed(f, a.channel, why, a.gen);
    close(a.fd);
    free(buf);
    pthread_mutex_lock(&f->smu);
    s->busy = 0;                         /* a new stream cannot take its why or its StreamClosed */
    pthread_mutex_unlock(&f->smu);
    return NULL;
}

/* Host to mod (the reader's): never blocks. A mod that leaves its socket full (the buffer is
 * limits.link_stream_buffer) loses the stream, not the connection its client shares. */
void stream_in(iface *f, int channel, const uint8_t *b, size_t n) {
    char why[96] = "";
    pthread_mutex_lock(&f->smu);
    for (int i = 0; i < STREAMS_MAX; i++) {
        stream *s = &f->streams[i];
        int fd = atomic_load(&s->fd);
        if (fd < 0 || s->channel != channel) continue;
        size_t done = 0;
        while (done < n) {
            ssize_t w = send(fd, b + done, n - done, MSG_DONTWAIT | MSG_NOSIGNAL);
            if (w < 0 && errno == EINTR) continue;
            if (w <= 0) break;
            done += (size_t)w;
        }
        if (done < n) {
            snprintf(why, sizeof why, "%s", errno == EAGAIN || errno == EWOULDBLOCK ? "the mod stopped reading"
                     : errno == EPIPE || errno == ECONNRESET ? "the mod closed the stream" : strerror(errno));
            snprintf(s->why, sizeof s->why, "%s", why);
            stream_end(f, i);
        }
        break;
    }
    pthread_mutex_unlock(&f->smu);
}

/* A channel no open stream uses, after the last one handed out: a late frame of a stream that
 * just ended never reaches the next one. Under smu. */
static int free_channel(iface *f) {
    for (int k = 0; k < 255; k++) {
        int ch = (f->next_channel + k) % 255 + 1;
        int used = 0;
        for (int i = 0; i < STREAMS_MAX; i++)
            if (f->streams[i].busy && f->streams[i].channel == ch) used = 1;
        if (!used) { f->next_channel = ch; return ch; }
    }
    return 0;
}

/* Connects to the mod's socket; its pump starts once the answer is out (start_pump), so the
 * client knows the channel before its first frame. */
void do_stream_open(iface *f, const tinkerglass_control_v1_StreamOpen *q, response *r) {
    if (!tgc_valid_token(q->service, sizeof q->service - 1)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "StreamOpen needs a service (a mod id)");
        return;
    }
    /* a stream that just ended keeps its slot until its pump retired: a few ms, unless the pump
     * waits for a frame the host does not read; only this worker takes slots */
    int slot = -1;
    for (int t = 0; slot < 0 && t < 20; t++) {
        int retiring = 0;
        pthread_mutex_lock(&f->smu);
        for (int i = 0; i < STREAMS_MAX && slot < 0; i++) {
            if (!f->streams[i].busy) slot = i;
            else if (atomic_load(&f->streams[i].fd) < 0) retiring = 1;
        }
        pthread_mutex_unlock(&f->smu);
        if (slot >= 0 || !retiring) break;
        tgc_sleep_ms(10);
    }
    if (slot < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_BUSY, "%d streams are open on this connection already", STREAMS_MAX);
        return;
    }
    char dir[TGC_PATH_MAX];
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    tgc_join(dir, sizeof dir, TG_PATH_RUN, q->service);
    if (snprintf(a.sun_path, sizeof a.sun_path, "%s/%s", dir, TG_FILE_STREAM_SOCKET) >= (int)sizeof a.sun_path) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "the stream socket's path is too long: %s/%s", dir, TG_FILE_STREAM_SOCKET);
        return;
    }
    /* the instance the client launched is gone: whatever listens now is another one, and a mod
     * that accepts one connection (Screen Cast closes its listener then) must keep it for its client */
    if (q->pid && kill((pid_t)q->pid, 0) < 0 && errno == ESRCH) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "the %s instance the client started (pid %u) has exited",
                q->service, (unsigned)q->pid);
        return;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    int e = fd < 0 ? errno : 0;
    if (fd >= 0) {
        /* a mod whose accept queue is full must not hold the connection's request worker */
        int64_t end = tgc_mono_ms() + TG_LIMIT_LINK_STREAM_OPEN_MS;
        for (;;) {
            if (connect(fd, (struct sockaddr *)&a, sizeof a) == 0) { e = 0; break; }
            e = errno;
            if (e == EINPROGRESS) {
                int64_t left = end - tgc_mono_ms();
                struct pollfd p = { .fd = fd, .events = POLLOUT };
                int pr = left > 0 ? poll(&p, 1, (int)left) : 0;
                if (pr > 0) {
                    socklen_t el = sizeof e;
                    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &e, &el) == 0 && e == 0) break;
                } else e = pr == 0 ? ETIMEDOUT : errno;
                break;
            }
            if (e == EAGAIN || e == EINTR) {
                if (tgc_mono_ms() >= end) { e = ETIMEDOUT; break; }
                tgc_sleep_ms(20);
                continue;
            }
            break;
        }
        if (e == 0) {
            int fl = fcntl(fd, F_GETFL);
            if (fl >= 0) fcntl(fd, F_SETFL, fl & ~O_NONBLOCK);
        }
    }
    if (fd < 0 || e != 0) {
        if (fd >= 0) close(fd);
        if (e == ENOENT || e == ECONNREFUSED)
            set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "%s offers no stream now (is it running?)", q->service);
        else if (e == ETIMEDOUT)
            set_msg(r, tinkerglass_control_v1_Code_CODE_BUSY, "%s did not take the stream within %d ms", q->service, TG_LIMIT_LINK_STREAM_OPEN_MS);
        else
            set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "connecting to %s: %s", a.sun_path, strerror(e));
        return;
    }
    if (q->pid) {
        /* the listener's pid as of its listen(): a replaced instance that still listens is not
         * the one the client launched */
        struct ucred cr = { 0 };
        socklen_t cl = sizeof cr;
        if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cr, &cl) < 0 || cr.pid != (pid_t)q->pid) {
            close(fd);
            set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "another %s instance answered (pid %d, not %u)",
                    q->service, (int)cr.pid, (unsigned)q->pid);
            return;
        }
    }
    int size = TG_LIMIT_LINK_STREAM_BUFFER;      /* the kernel caps it at net.core.wmem_max */
    setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &size, sizeof size);
    pthread_mutex_lock(&f->smu);
    if (f->hellos_read != f->hellos_taken) {     /* a newer client said Hello while this connected */
        pthread_mutex_unlock(&f->smu);
        close(fd);
        set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "%s: the client that asked has been replaced", q->service);
        return;
    }
    int ch = free_channel(f);
    f->streams[slot].busy = 1;
    f->streams[slot].channel = ch;
    f->streams[slot].pumped = 0;
    f->streams[slot].gen = atomic_load(&f->gen);
    f->streams[slot].why[0] = 0;
    atomic_store(&f->streams[slot].fd, fd);
    pthread_mutex_unlock(&f->smu);
    f->pump_slot = slot;
    r->which_body = tinkerglass_control_v1_Response_stream_opened_tag;
    r->body.stream_opened.channel = (uint32_t)ch;
    lg('I', "%s: stream %d to %s", f->name, ch, q->service);
}

/* the worker's, after the answer to the StreamOpen */
void start_pump(iface *f) {
    int slot = f->pump_slot;
    if (slot < 0) return;
    f->pump_slot = -1;
    stream *s = &f->streams[slot];
    char why[96] = "";
    int report = 0;
    pthread_mutex_lock(&f->smu);
    if (atomic_load(&f->ending)) {
        stream_end(f, slot);
        pthread_mutex_unlock(&f->smu);
        return;
    }
    int fd = atomic_load(&s->fd), ok = 0;
    if (fd >= 0) {
        pump_arg *a = malloc(sizeof *a);
        if (!a) {
            stream_end(f, slot);
            snprintf(why, sizeof why, "no memory for the stream");
            report = 1;
        } else {
            *a = (pump_arg){ .f = f, .slot = slot, .fd = fd, .channel = s->channel, .gen = s->gen };
            pthread_t t;
            pthread_attr_t at;
            pthread_attr_init(&at);
            pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
            ok = pthread_create(&t, &at, pump, a) == 0;
            pthread_attr_destroy(&at);
            if (ok) s->pumped = 1;
            else {
                free(a);
                stream_end(f, slot);
                snprintf(why, sizeof why, "no thread for the stream");
                report = 1;
            }
        }
    } else if (s->why[0]) {
        snprintf(why, sizeof why, "%s", s->why);
        s->why[0] = 0;
        report = 1;
    }
    int ch = s->channel;
    unsigned gen = s->gen;
    pthread_mutex_unlock(&f->smu);
    if (report) send_stream_closed(f, ch, why, gen);
}

void do_stream_close(iface *f, const tinkerglass_control_v1_StreamClose *q, response *r) {
    int found = 0;
    pthread_mutex_lock(&f->smu);
    for (int i = 0; i < STREAMS_MAX; i++)
        if (atomic_load(&f->streams[i].fd) >= 0 && f->streams[i].channel == (int)q->channel) { stream_end(f, i); found = 1; }
    pthread_mutex_unlock(&f->smu);
    if (!found) set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "no open stream %u", (unsigned)q->channel);
}
