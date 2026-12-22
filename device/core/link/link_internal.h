// SPDX-License-Identifier: AGPL-3.0-or-later
/* core.link's shared declarations: the connection (iface) and what its parts (link.c, conn.c,
 * streams.c, shell.c, changes.c, events.c) call across files. Not an interface for anything else. */
#ifndef TG_LINK_INTERNAL_H
#define TG_LINK_INTERNAL_H

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <poll.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#include "pb_decode.h"
#include "pb_encode.h"
#include "tg_request.h"
#include "tgc.h"
#include "tinkerglass-control.pb.h"
#include "tgd.h"

#ifndef TG_BUILD_VERSION
#define TG_BUILD_VERSION "dev"
#endif

#define NIF 2
#define FRAME_MAGIC 'T'
#define FRAME_VERSION 1
#define FRAME_HDR 8
#define PAYLOAD_MAX TG_LIMIT_LINK_PAYLOAD_MAX
#define STREAM_CHUNK TG_LIMIT_LINK_STREAM_CHUNK
#define STREAMS_MAX TG_LIMIT_LINK_STREAMS_MAX
#define PACKET 512                       /* high-speed bulk packets; a multiple of it gets a ZLP */
#define BUF_CAP (((FRAME_HDR + STREAM_CHUNK + PACKET - 1) / PACKET + 1) * PACKET)
#define QUEUE 16                         /* requests waiting for the worker; more hold up the reader */
#define PROTOCOL _tinkerglass_control_v1_Protocol_MAX   /* the schema's highest: the one spoken */

typedef tinkerglass_control_v1_ClientMessage client_msg;
typedef tinkerglass_control_v1_ServerMessage server_msg;
typedef tinkerglass_control_v1_Response response;

typedef struct qmsg { size_t len; uint8_t b[PAYLOAD_MAX]; } qmsg;

/* One frame queued for the writer thread, on its sender's stack: the sender stays here until the
 * writer has finished with it. */
typedef struct outmsg {
    struct outmsg *next;
    uint32_t gen;                        /* job: the client this frame belongs to */
    size_t len;
    const uint8_t *buf;
    int job, done, rc, err;
} outmsg;

typedef struct stream {
    atomic_int fd;                       /* the mod's socket, -1: ended (changed under smu) */
    int busy;                            /* the slot is taken until its pump retired (under smu) */
    int channel;
    unsigned gen;                        /* the client that opened it: the only one told it ended */
    int pumped;                          /* its pump runs and closes fd at its end (under smu) */
    char why[96];                        /* an external end's reason for its pump to report (under smu) */
} stream;

typedef struct iface {
    int n;
    char name[16];                       /* for the log: "link 0", "link 1", "adb" */
    int out, in;                         /* ep1 (we read), ep2 (we write; stable while serve() runs) */
    int fifo;                            /* a stream, not an endpoint (--socket, host tests): EOF ends */
    pthread_t reader;                    /* the thread in serve() */
    atomic_int reading, ending;          /* serve() reads; the worker ended the connection */
    pthread_mutex_t qmu;                 /* the requests the reader took, for the worker */
    pthread_cond_t qcv;
    qmsg *q;
    int qhead, qn, qclosed;
    pthread_mutex_t smu;                 /* the connection's streams */
    stream streams[STREAMS_MAX];
    int next_channel;
    int pump_slot;                       /* a stream the request being answered opened, -1: none */
    unsigned hellos_read, hellos_taken;  /* Hello frames the reader queued / the worker took (under smu) */
    atomic_int greeted;                  /* a client said a matching Hello: only then is it served */
    int refused;                         /* its Hello had another protocol (the worker's) */
    pthread_mutex_t wmu;                 /* the writer queue and f->in; never held across a write */
    pthread_cond_t wcv;
    outmsg *out_head, *out_tail;         /* control frames (answers, events) */
    outmsg *sout_head, *sout_tail;       /* stream frames: written first (conn.c) */
    int stream_streak;                   /* stream frames written in a row (the writer's) */
    int out_error, out_errno, out_job_active;
    atomic_int out_stopping;
    atomic_int writer_dead;
    pthread_t writer;
    int writer_on;
    atomic_uint gen;                     /* its client; changed under wmu when that client ends */
    atomic_uint topics;                  /* the subscription: 1 << Topic (a Subscribe sets it under lmu) */
    pthread_mutex_t lmu;                 /* a Subscribe's topics with log_mark, log_ino, log_off */
    int log_mark;                        /* a log subscription came: its start is log_ino/log_off */
    ino_t log_ino;
    off_t log_off;
    int after_gate;                      /* a tgd already forked for an ending request: execs on a byte */
    int after_power;                     /* a Power request answered: publish its prepared file */
    pthread_t thread, ev_thread;
    atomic_int done, ev_done;
    /* interactive PTY shell (at most one per interface; protected by pty_mu) */
    pthread_mutex_t pty_mu;
    int pty_fd;                          /* master fd, or -1; pty_reader owns (closes) it */
    pid_t pty_pid;                       /* child process group leader, or 0 */
    uint32_t pty_session;                /* monotonic id of the current/last PTY */
    int pty_has_thr;
    pthread_t pty_thr;
    int pty_rfd;                         /* snapshot for pty_reader */
    pid_t pty_rpid;
    uint32_t pty_rsid;
} iface;

typedef struct ctx { iface *f; uint32_t id; } ctx;

#define TOPIC(t) (1u << tinkerglass_control_v1_Topic_##t)

extern int g_adb;                         /* --socket: a host's server over ADB */
extern volatile sig_atomic_t g_term;

/* link.c: logging, answers, the request dispatch */
void lg(char level, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
void set_msg(response *r, int code, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
int clean_path(const char *p);
int handle_request(iface *f, const tinkerglass_control_v1_Request *q, response *r);
void power_publish(const iface *f);       /* a Power request's prepared file, once answered */

/* conn.c: framing, the writer queue, one interface */
int encode_frame(uint8_t *dst, size_t cap, const server_msg *m, const char *who);
void put_header(uint8_t *dst, int channel, uint32_t n);
int out_send(iface *f, const uint8_t *buf, size_t len, int job, uint32_t gen, stream *s, int fd);
int send_msg(iface *f, const server_msg *m);
void serve(iface *f);
void *iface_thread(void *arg);

/* streams.c */
void do_stream_open(iface *f, const tinkerglass_control_v1_StreamOpen *q, response *r);
void do_stream_close(iface *f, const tinkerglass_control_v1_StreamClose *q, response *r);
void start_pump(iface *f);
void stream_in(iface *f, int channel, const uint8_t *b, size_t n);
void streams_end(iface *f);
void streams_hello(iface *f);

/* shell.c: the interactive PTY and one-shot commands */
void do_shell_open(iface *f, const tinkerglass_control_v1_ShellOpen *q, response *r);
void do_shell_input(iface *f, const tinkerglass_control_v1_ShellInput *q, response *r);
void do_shell_resize(iface *f, const tinkerglass_control_v1_ShellResize *q, response *r);
void do_shell_close(iface *f, const tinkerglass_control_v1_ShellClose *q);
int do_shell_exec(const ctx *c, const tinkerglass_control_v1_ShellExec *q, response *r);
int pty_close(iface *f);
void execs_end(iface *f);

/* changes.c: requests that run tgd */
void do_start(const ctx *c, response *r);
void do_stop(const ctx *c, response *r);
void do_boot(const ctx *c, const tinkerglass_control_v1_SetBoot *q, response *r);
void do_stage(response *r);
void do_commit(const ctx *c, const tinkerglass_control_v1_Commit *q, response *r);
void do_discard(const tinkerglass_control_v1_Discard *q, response *r);
void do_settle(const ctx *c, const tinkerglass_control_v1_Settle *q, response *r);
void do_revert(const ctx *c, const tinkerglass_control_v1_Revert *q, response *r);
void do_rollback(const ctx *c, response *r);
void do_uninstall(const ctx *c, const tinkerglass_control_v1_Uninstall *q, response *r);
void do_leave_ram(const ctx *c, response *r);
void do_switch(response *r);
void do_usb(const ctx *c, const tinkerglass_control_v1_Usb *q, response *r);
void do_journal(const tinkerglass_control_v1_Journal *q);
void run_after(iface *f);

/* events.c */
void send_event(iface *f, const tinkerglass_control_v1_Event *ev);
void subscribe(iface *f, unsigned topics);
void *event_thread(void *arg);

#endif
