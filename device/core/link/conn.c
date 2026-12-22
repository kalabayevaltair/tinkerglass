// SPDX-License-Identifier: AGPL-3.0-or-later
/* core.link: framing, the writer queue, and one connection (its reader, worker and interface
 * thread).
 *
 * The writer takes stream frames before control frames (answers, events), so video does not wait
 * behind control traffic; FIFO within each. Control still goes out: each pump has at most one
 * frame queued (it waits until it is written), and after STREAMS_MAX stream frames in a row a
 * waiting control frame goes first. A StreamClosed follows its stream's last frame because the
 * pump sends it only after that frame was written. */
#include "link_internal.h"

static const char *const g_func[NIF] = { TG_USB_FUNCTIONS_LINK0, TG_USB_FUNCTIONS_LINK1 };

/* ---- framing ------------------------------------------------------------------------------- */

static uint32_t le32(const uint8_t *b) { return b[0] | b[1] << 8 | b[2] << 16 | (uint32_t)b[3] << 24; }

enum { FRAME_OK = 0, FRAME_BAD = 1, FRAME_IO = -1 };

/* One frame: reads until the header's length is complete (a transfer may arrive in pieces).
 * FRAME_BAD: not ours (dropped; the next transfer starts fresh; on --socket the connection ends).
 * A stream has no transfers: there it reads exactly the header, then exactly the payload, so the
 * next frame stays in the stream.
 * *channel: 0 a control message, else a stream's bytes. */
static int read_frame(iface *f, uint8_t *buf, size_t *len, int *channel) {
    int fd = f->out;
    size_t have = 0, want = f->fifo ? FRAME_HDR : BUF_CAP;
    for (;;) {
        if (have >= 1 && buf[0] != FRAME_MAGIC) return FRAME_BAD;
        if (have >= FRAME_HDR) {
            uint32_t n = le32(buf + 4);
            if (buf[1] != FRAME_VERSION || buf[3] || n > (buf[2] ? STREAM_CHUNK : PAYLOAD_MAX)) return FRAME_BAD;
            if (have >= FRAME_HDR + n) { *len = n; *channel = buf[2]; return FRAME_OK; }
            if (f->fifo) want = FRAME_HDR + n;
        }
        if (atomic_load(&f->ending)) { errno = 0; return FRAME_IO; }
        ssize_t r = read(fd, buf + have, want - have);
        if (r < 0 && errno == EINTR && !g_term && !atomic_load(&f->ending)) continue;
        if (r < 0) return FRAME_IO;
        if (r == 0) {
            /* a zero-length packet ends a transfer of whole packets; on a stream it is the end of
             * the client */
            if (f->fifo) { errno = 0; return FRAME_IO; }
            continue;
        }
        have += (size_t)r;
    }
}

static int write_all(iface *f, int fd, const uint8_t *b, size_t n) {
    while (n) {
        ssize_t w = write(fd, b, n);
        if (w < 0 && errno == EINTR) {
            if (g_term || atomic_load(&f->out_stopping)) {
                if (!g_term) errno = EPIPE;
                return -1;
            }
            continue;
        }
        if (w <= 0) return -1;
        b += w;
        n -= (size_t)w;
        if (atomic_load(&f->out_stopping)) { errno = EPIPE; return -1; }
    }
    return 0;
}

void put_header(uint8_t *dst, int channel, uint32_t n) {
    dst[0] = FRAME_MAGIC; dst[1] = FRAME_VERSION; dst[2] = (uint8_t)channel; dst[3] = 0;
    dst[4] = n & 0xff; dst[5] = n >> 8 & 0xff; dst[6] = n >> 16 & 0xff; dst[7] = n >> 24;
}

int encode_frame(uint8_t *dst, size_t cap, const server_msg *m, const char *who) {
    if (cap < FRAME_HDR) return -1;
    pb_ostream_t os = pb_ostream_from_buffer(dst + FRAME_HDR, cap - FRAME_HDR);
    if (!pb_encode(&os, tinkerglass_control_v1_ServerMessage_fields, m)) {
        lg('E', "%s: cannot encode a reply: %s", who, PB_GET_ERROR(&os));
        return -1;
    }
    uint32_t n = (uint32_t)os.bytes_written;
    put_header(dst, 0, n);
    return (int)(FRAME_HDR + n);
}

/* The writer thread alone calls this: f->in stays open until out_stop() joins it. */
static int write_frame(iface *f, const uint8_t *buf, size_t len) {
    int fd = f->in;
    if (fd < 0) { errno = EBADF; return -1; }
    int rc = write_all(f, fd, buf, len);
    if (rc == 0 && !f->fifo && len % PACKET == 0) {
        ssize_t z = write(fd, buf, 0);               /* a zero-length packet ends the transfer */
        (void)z;
    }
    return rc;
}

/* ---- the writer queue ---------------------------------------------------------------------- */

/* Wake queued senders with a failure; the writer is done with their stack frames before it
 * broadcasts. */
static void out_fail_locked(iface *f, int err) {
    for (int k = 0; k < 2; k++) {
        outmsg *o = k ? f->sout_head : f->out_head;
        while (o) {
            outmsg *next = o->next;
            o->rc = -1;
            o->err = err;
            o->done = 1;
            o = next;
        }
    }
    f->out_head = f->out_tail = f->sout_head = f->sout_tail = NULL;
    pthread_cond_broadcast(&f->wcv);
}

/* The next frame to write (under wmu), NULL when none waits. */
static outmsg *out_take_locked(iface *f) {
    int stream = f->sout_head && (!f->out_head || f->stream_streak < STREAMS_MAX);
    outmsg **head = stream ? &f->sout_head : &f->out_head, **tail = stream ? &f->sout_tail : &f->out_tail;
    outmsg *o = *head;
    if (!o) return NULL;
    *head = o->next;
    if (!*head) *tail = NULL;
    f->stream_streak = stream ? f->stream_streak + 1 : 0;
    return o;
}

/* One writer thread owns the endpoint and keeps frames whole; no producer holds wmu across a
 * write. */
static void *out_writer(void *arg) {
    iface *f = arg;
    sigset_t sigs;
    sigemptyset(&sigs);
    sigaddset(&sigs, SIGTERM);
    sigaddset(&sigs, SIGINT);
    sigaddset(&sigs, SIGHUP);
    pthread_sigmask(SIG_BLOCK, &sigs, NULL);     /* SIGUSR1 stays open: out_stop wakes the write */
    for (;;) {
        outmsg *o = NULL;
        int job = 0;
        pthread_mutex_lock(&f->wmu);
        for (;;) {
            if (atomic_load(&f->out_stopping) || f->out_error) {
                out_fail_locked(f, ECANCELED);
                atomic_store(&f->writer_dead, 1);
                pthread_mutex_unlock(&f->wmu);
                return NULL;
            }
            o = out_take_locked(f);
            if (!o) { pthread_cond_wait(&f->wcv, &f->wmu); continue; }
            if (o->job && atomic_load(&f->gen) != o->gen) {
                o->rc = -1;
                o->err = ECANCELED;
                o->done = 1;
                pthread_cond_broadcast(&f->wcv);
                o = NULL;
                continue;
            }
            if (o->job) { job = 1; f->out_job_active = 1; }
            break;
        }
        pthread_mutex_unlock(&f->wmu);
        errno = 0;
        int rc = write_frame(f, o->buf, o->len);
        int err = rc < 0 ? (errno ? errno : EIO) : 0;
        pthread_mutex_lock(&f->wmu);
        o->rc = rc;
        o->err = err;
        o->done = 1;
        if (job) f->out_job_active = 0;
        pthread_cond_broadcast(&f->wcv);
        if (rc < 0 && !atomic_load(&f->out_stopping)) {
            f->out_error = 1;
            f->out_errno = err;
            out_fail_locked(f, err);
            atomic_store(&f->writer_dead, 1);
            pthread_mutex_unlock(&f->wmu);
            return NULL;
        }
        if (atomic_load(&f->out_stopping)) {
            out_fail_locked(f, ECANCELED);
            atomic_store(&f->writer_dead, 1);
            pthread_mutex_unlock(&f->wmu);
            return NULL;
        }
        pthread_mutex_unlock(&f->wmu);
    }
}

static int out_start(iface *f) {
    pthread_mutex_lock(&f->wmu);
    f->out_head = f->out_tail = f->sout_head = f->sout_tail = NULL;
    f->stream_streak = 0;
    f->out_error = 0;
    f->out_errno = 0;
    f->out_job_active = 0;
    atomic_store(&f->out_stopping, 0);
    atomic_store(&f->writer_dead, 0);
    f->writer_on = pthread_create(&f->writer, NULL, out_writer, f) == 0;
    if (!f->writer_on) {
        atomic_store(&f->out_stopping, 1);
        atomic_store(&f->writer_dead, 1);
        pthread_cond_broadcast(&f->wcv);
    }
    pthread_mutex_unlock(&f->wmu);
    return f->writer_on ? 0 : -1;
}

/* Stops the writer of the connection that just ended (or failed to start), wakes every caller
 * waiting for it and discards what was still queued. */
static void out_stop(iface *f) {
    pthread_mutex_lock(&f->wmu);
    atomic_store(&f->out_stopping, 1);
    int on = f->writer_on;
    pthread_cond_broadcast(&f->wcv);
    pthread_mutex_unlock(&f->wmu);
    if (on) {
        /* again until it is out: a signal between taking a frame and entering write() is lost */
        while (!atomic_load(&f->writer_dead)) { pthread_kill(f->writer, SIGUSR1); tgc_sleep_ms(20); }
        pthread_join(f->writer, NULL);
        f->writer_on = 0;
    }
    pthread_mutex_lock(&f->wmu);
    out_fail_locked(f, ECANCELED);
    pthread_mutex_unlock(&f->wmu);
}

/* Queue buf (alive while the sender waits) and return once it is written or failed. A job frame
 * is dropped if the client generation changed before the writer took it. A stream's frame (s: the
 * pump keeps its backpressure without holding wmu across the write) returns 1 if the stream ended. */
int out_send(iface *f, const uint8_t *buf, size_t len, int job, uint32_t gen, stream *s, int fd) {
    outmsg o;
    memset(&o, 0, sizeof o);
    o.buf = buf;
    o.len = len;
    o.job = job;
    o.gen = gen;
    pthread_mutex_lock(&f->wmu);
    if (atomic_load(&f->out_stopping) || f->out_error || (job && atomic_load(&f->gen) != gen)) {
        int e = atomic_load(&f->out_stopping) ? ECANCELED : (f->out_error && f->out_errno ? f->out_errno : ECANCELED);
        pthread_mutex_unlock(&f->wmu);
        errno = e;
        return -1;
    }
    if (s && atomic_load(&s->fd) != fd) {
        pthread_mutex_unlock(&f->wmu);
        return 1;
    }
    outmsg **head = s ? &f->sout_head : &f->out_head, **tail = s ? &f->sout_tail : &f->out_tail;
    if (*tail) (*tail)->next = &o;
    else *head = &o;
    *tail = &o;
    pthread_cond_broadcast(&f->wcv);
    while (!o.done) pthread_cond_wait(&f->wcv, &f->wmu);
    int rc = o.rc, err = o.err;
    pthread_mutex_unlock(&f->wmu);
    if (rc < 0) { errno = err ? err : EIO; return -1; }
    return 0;
}

static int send_raw(iface *f, const uint8_t *buf, size_t len) {
    return out_send(f, buf, len, 0, 0, NULL, -1);
}

int send_msg(iface *f, const server_msg *m) {
    static __thread uint8_t out[FRAME_HDR + PAYLOAD_MAX];
    int len = encode_frame(out, sizeof out, m, f->name);
    if (len < 0) return 0;
    return out_send(f, out, (size_t)len, 0, 0, NULL, -1);
}

/* ---- one interface ------------------------------------------------------------------------- */

static void client_ends(iface *f) {
    pty_close(f);
    execs_end(f);
    streams_end(f);
}

/* Answer a Hello of another protocol with Welcome + Closing in one write: on USB FunctionFS,
 * a second write blocks forever if the refused client closes right after reading Welcome. */
static int refuse(iface *f, const tinkerglass_control_v1_Hello *h, const server_msg *welcome) {
    static __thread server_msg cl;
    static __thread uint8_t out[2 * (FRAME_HDR + 512)];
    memset(&cl, 0, sizeof cl);
    cl.which_body = tinkerglass_control_v1_ServerMessage_event_tag;
    cl.body.event.which_body = tinkerglass_control_v1_Event_closing_tag;
    snprintf(cl.body.event.body.closing.reason, sizeof cl.body.event.body.closing.reason,
             "this tinkerglass (%s) speaks control protocol %d, \"%s\" speaks %u: update %s", TG_BUILD_VERSION, PROTOCOL,
             h->client, (unsigned)h->protocol, h->protocol < PROTOCOL ? (h->client[0] ? h->client : "the client")
                                                                      : "tinkerglass on the goggles");
    lg('W', "%s: %s", f->name, cl.body.event.body.closing.reason);
    int n1 = encode_frame(out, sizeof out, welcome, f->name);
    if (n1 < 0) return 0;
    int n2 = encode_frame(out + n1, sizeof out - (size_t)n1, &cl, f->name);
    if (n2 < 0) return send_raw(f, out, (size_t)n1);
    return send_raw(f, out, (size_t)(n1 + n2));
}

/* The reader's: waits while QUEUE requests wait already (a client that sends more than that
 * unanswered holds up its own connection). -1 once the connection ends. */
static int queue_put(iface *f, const uint8_t *b, size_t n) {
    pthread_mutex_lock(&f->qmu);
    while (f->qn == QUEUE && !f->qclosed) pthread_cond_wait(&f->qcv, &f->qmu);
    int ok = !f->qclosed;
    if (ok) {
        qmsg *m = &f->q[(f->qhead + f->qn) % QUEUE];
        memcpy(m->b, b, n);
        m->len = n;
        f->qn++;
        pthread_cond_broadcast(&f->qcv);
    }
    pthread_mutex_unlock(&f->qmu);
    return ok ? 0 : -1;
}

/* The worker's: the next request, or -1 once the connection ends (what still waits is dropped). */
static int queue_get(iface *f, uint8_t *b, size_t *n) {
    pthread_mutex_lock(&f->qmu);
    while (!f->qn && !f->qclosed) pthread_cond_wait(&f->qcv, &f->qmu);
    int ok = f->qn > 0 && !f->qclosed;
    if (ok) {
        qmsg *m = &f->q[f->qhead];
        memcpy(b, m->b, m->len);
        *n = m->len;
        f->qhead = (f->qhead + 1) % QUEUE;
        f->qn--;
        pthread_cond_broadcast(&f->qcv);
    }
    pthread_mutex_unlock(&f->qmu);
    return ok ? 0 : -1;
}

static void queue_close(iface *f) {
    pthread_mutex_lock(&f->qmu);
    f->qclosed = 1;
    f->qn = 0;
    pthread_cond_broadcast(&f->qcv);
    pthread_mutex_unlock(&f->qmu);
}

/* The worker ends the connection (a write failed, or --socket refused its client): the reader
 * stops, wherever it waits. */
static void conn_end(iface *f) {
    atomic_store(&f->ending, 1);
    queue_close(f);
    while (atomic_load(&f->reading)) { pthread_kill(f->reader, SIGUSR1); tgc_sleep_ms(20); }
}

/* The requests of one connection, in order. */
static void *worker(void *arg) {
    iface *f = arg;
    sigset_t sigs;
    sigemptyset(&sigs);
    sigaddset(&sigs, SIGTERM);
    sigaddset(&sigs, SIGINT);
    pthread_sigmask(SIG_BLOCK, &sigs, NULL);
    static __thread uint8_t buf[PAYLOAD_MAX];
    static __thread client_msg in;
    static __thread server_msg out;
    int bad = 0, early = 0;
    size_t len;
    while (queue_get(f, buf, &len) == 0) {
        if (len && buf[0] == 0x0a) {     /* the reader's test, so the counts match even if it does not decode */
            pthread_mutex_lock(&f->smu);
            f->hellos_taken++;
            pthread_mutex_unlock(&f->smu);
        }
        memset(&in, 0, sizeof in);
        pb_istream_t is = pb_istream_from_buffer(buf, len);
        if (!pb_decode(&is, tinkerglass_control_v1_ClientMessage_fields, &in)) {
            if (bad++ < 3) lg('W', "%s: undecodable message: %s", f->name, PB_GET_ERROR(&is));
            continue;
        }
        memset(&out, 0, sizeof out);
        /* nothing before a matching Hello. A client that never said one here kept its connection
         * across a new server (a version switch): told once to reconnect; a refused one was told. */
        if (!atomic_load(&f->greeted) && in.which_body != tinkerglass_control_v1_ClientMessage_hello_tag) {
            if (!f->refused && !early++) {
                out.which_body = tinkerglass_control_v1_ServerMessage_event_tag;
                out.body.event.which_body = tinkerglass_control_v1_Event_closing_tag;
                snprintf(out.body.event.body.closing.reason, sizeof out.body.event.body.closing.reason,
                         "say Hello first: this server started after the connection");
                lg('I', "%s: a message before Hello: told to reconnect", f->name);
                send_msg(f, &out);       /* not send_event: that one serves greeted clients only */
            }
            continue;
        }
        switch (in.which_body) {
        case tinkerglass_control_v1_ClientMessage_hello_tag: {
            const tinkerglass_control_v1_Hello *h = &in.body.hello;
            lg('I', "%s: hello from \"%s\" (role %d, protocol %u)", f->name, h->client, (int)h->role,
               (unsigned)h->protocol);
            client_ends(f);
            subscribe(f, 0);
            out.which_body = tinkerglass_control_v1_ServerMessage_welcome_tag;
            tinkerglass_control_v1_Welcome *w = &out.body.welcome;
            w->protocol = PROTOCOL;
            snprintf(w->version, sizeof w->version, "%s", TG_BUILD_VERSION);
            f->refused = h->protocol != PROTOCOL;
            atomic_store(&f->greeted, !f->refused);
            if (f->refused) {
                /* --socket: one client, and it is told */
                if (refuse(f, h, &out) < 0 || g_adb) { conn_end(f); return NULL; }
                continue;
            }
            break;
        }
        case tinkerglass_control_v1_ClientMessage_subscribe_tag: {
            unsigned t = 0;
            for (pb_size_t i = 0; i < in.body.subscribe.topics_count; i++)
                if (in.body.subscribe.topics[i] > 0 && in.body.subscribe.topics[i] < 32) t |= 1u << in.body.subscribe.topics[i];
            subscribe(f, t);
            continue;                    /* no answer */
        }
        case tinkerglass_control_v1_ClientMessage_request_tag:
            out.which_body = tinkerglass_control_v1_ServerMessage_response_tag;
            if (handle_request(f, &in.body.request, &out.body.response)) continue;   /* its thread answers */
            break;
        default:
            continue;                    /* a newer client's message this server does not know */
        }
        int sent = send_msg(f, &out);
        start_pump(f);                   /* a stream the answer opened */
        run_after(f);                    /* a request that ends the session: once its answer is out */
        if (sent < 0) {
            if (!g_term) lg('I', "%s: write failed (%s)", f->name, strerror(errno));
            conn_end(f);
            break;
        }
    }
    return NULL;
}

/* One connection (an opening of the endpoints, or the --socket client), in the calling thread:
 * the reader, with its worker beside it. */
void serve(iface *f) {
    uint8_t *buf = malloc(BUF_CAP);
    pthread_t w;
    f->reader = pthread_self();
    f->qhead = f->qn = f->qclosed = 0;
    f->pump_slot = -1;
    f->hellos_read = f->hellos_taken = 0;
    atomic_store(&f->ending, 0);
    atomic_store(&f->reading, 1);
    if (!buf || out_start(f) < 0 || pthread_create(&w, NULL, worker, f) != 0) {
        lg('E', "%s: no worker thread", f->name);
        atomic_store(&f->reading, 0);
        out_stop(f);
        free(buf);
        return;
    }
    int bad = 0;
    while (!g_term) {
        size_t len = 0;
        int ch = 0, r = read_frame(f, buf, &len, &ch);
        if (r == FRAME_IO) {
            /* a host's client leaving is the normal end, not worth a line */
            if (!g_term && !atomic_load(&f->ending) && (!g_adb || errno))
                lg('I', "%s: closed (%s)", f->name, errno ? strerror(errno) : "end of input");
            break;
        }
        if (r == FRAME_BAD) {
            /* --socket has no transfers to start fresh at: where the next frame starts is unknown */
            if (g_adb) { lg('W', "%s: not a frame: ending the connection", f->name); break; }
            if (bad++ < 3) lg('W', "%s: dropped a transfer that is not a frame", f->name);
            continue;
        }
        /* a Hello (field 1 of ClientMessage, frozen: its first byte) ends the client's streams
         * here, not when the worker gets to it: a stream frame after it reaches no old mod */
        if (!ch && len && buf[FRAME_HDR] == 0x0a) streams_hello(f);
        if (ch) stream_in(f, ch, buf + FRAME_HDR, len);
        else if (queue_put(f, buf + FRAME_HDR, len) < 0) break;
    }
    /* stopping: a frame that woke this read must not end the writer before main's closing_all has
     * told the client (it starts within its 200 ms poll), or the client waits out its request */
    for (int t = 0; g_term && !g_adb && atomic_load(&f->greeted) && t < 50; t++) tgc_sleep_ms(10);
    atomic_store(&f->reading, 0);
    atomic_store(&f->ending, 1);
    streams_end(f);                  /* the mod sees EOF now, not after a long request ends */
    queue_close(f);
    out_stop(f);                     /* wake a worker waiting for an answer, end the writer */
    pthread_join(w, NULL);
    client_ends(f);
    free(buf);
}

void *iface_thread(void *arg) {
    iface *f = arg;
    sigset_t s;
    sigemptyset(&s);
    sigaddset(&s, SIGTERM);
    sigaddset(&s, SIGINT);
    pthread_sigmask(SIG_BLOCK, &s, NULL);       /* the main thread handles those */
    char dir[TGC_PATH_MAX], ep_out[TGC_PATH_MAX + 8], ep_in[TGC_PATH_MAX + 8];
    char abs[64];
    snprintf(abs, sizeof abs, "/dev/usb-ffs/%s", g_func[f->n]);
    tgc_path(dir, sizeof dir, abs);
    snprintf(ep_out, sizeof ep_out, "%s/ep1", dir);
    snprintf(ep_in, sizeof ep_in, "%s/ep2", dir);
    int said_missing = 0, said_open = 0;
    while (!g_term) {
        if (access(ep_out, F_OK) || access(ep_in, F_OK)) {
            if (!said_missing++) lg('I', "%s: no endpoints at %s (the USB mode is off); waiting", f->name, dir);
            tgc_sleep_ms(1000);
            continue;
        }
        said_missing = 0;
        f->out = open(ep_out, O_RDONLY | O_CLOEXEC);
        int in = f->out < 0 ? -1 : open(ep_in, O_WRONLY | O_CLOEXEC);
        pthread_mutex_lock(&f->wmu);
        f->in = in;
        pthread_mutex_unlock(&f->wmu);
        if (f->out < 0 || f->in < 0) {
            if (!g_term) lg('W', "%s: cannot open its endpoints: %s", f->name, strerror(errno));
        } else {
            struct stat st;
            f->fifo = fstat(f->out, &st) == 0 && S_ISFIFO(st.st_mode);
            atomic_store(&f->greeted, 0);
            f->refused = 0;
            if (!said_open++) lg('I', "%s: serving %s", f->name, dir);
            serve(f);
        }
        pthread_mutex_lock(&f->wmu);
        if (f->in >= 0) close(f->in);
        f->in = -1;
        pthread_mutex_unlock(&f->wmu);
        if (f->out >= 0) close(f->out);
        f->out = -1;
        subscribe(f, 0);
        if (!g_term) tgc_sleep_ms(500);         /* not a busy loop while the function is down */
    }
    atomic_store(&f->done, 1);
    return NULL;
}
