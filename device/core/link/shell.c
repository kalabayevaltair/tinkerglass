// SPDX-License-Identifier: AGPL-3.0-or-later
/* core.link: the root shell, an interactive PTY per interface and one-shot commands in
 * threads. */
#include "link_internal.h"

/* ---- root shell (one-shot exec and interactive PTY) ---------------------------------------- */

static const char *shell_bin(void) {
    return access("/system/bin/sh", X_OK) == 0 ? "/system/bin/sh" : "/bin/sh";
}

static void reset_child_signals(void) {
    sigset_t empty;
    sigemptyset(&empty);
    pthread_sigmask(SIG_SETMASK, &empty, NULL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    signal(SIGHUP, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
}

static int wait_exit_code(int st) {
    if (WIFEXITED(st)) return WEXITSTATUS(st);
    if (WIFSIGNALED(st)) return 128 + WTERMSIG(st);
    return 1;
}

/* `id`: a ShellExec's request; `session`: a PTY's (the other one 0) */
static void send_shell_data(iface *f, uint32_t id, uint32_t session, const uint8_t *buf, size_t len, int exited, int exit_code) {
    static __thread tinkerglass_control_v1_Event ev;
    memset(&ev, 0, sizeof ev);
    ev.which_body = tinkerglass_control_v1_Event_shell_tag;
    ev.body.shell.id = id;
    ev.body.shell.session = session;
    if (len > sizeof ev.body.shell.data.bytes) len = sizeof ev.body.shell.data.bytes;
    if (len) memcpy(ev.body.shell.data.bytes, buf, len);
    ev.body.shell.data.size = (pb_size_t)len;
    ev.body.shell.exited = exited != 0;
    ev.body.shell.exit_code = exit_code;
    send_event(f, &ev);
}

static void *pty_reader(void *arg) {
    iface *f = arg;
    sigset_t s;
    sigfillset(&s);
    pthread_sigmask(SIG_BLOCK, &s, NULL);
    int fd = f->pty_rfd;
    pid_t pid = f->pty_rpid;
    uint32_t sid = f->pty_rsid;
    uint8_t buf[8192];
    while (!g_term) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, 200);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) {
            /* check whether the master was closed by pty_close */
            pthread_mutex_lock(&f->pty_mu);
            int alive = (f->pty_fd == fd);
            pthread_mutex_unlock(&f->pty_mu);
            if (!alive) break;
            continue;
        }
        if (pfd.revents & (POLLIN | POLLHUP)) {
            ssize_t n = read(fd, buf, sizeof buf);
            if (n > 0) {
                send_shell_data(f, 0, sid, buf, (size_t)n, 0, 0);
                continue;
            }
            if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            break;
        }
        if (pfd.revents & (POLLERR | POLLNVAL)) break;
    }
    int st = 0, reaped = 0;
    for (int i = 0; i < 20; i++) {
        pid_t w = waitpid(pid, &st, WNOHANG);
        if (w == pid) { reaped = 1; break; }
        if (w < 0) { reaped = 1; break; }
        tgc_sleep_ms(25);
    }
    if (!reaped) {
        kill(-pid, SIGHUP);
        kill(-pid, SIGKILL);
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    }
    int notify = 0;
    pthread_mutex_lock(&f->pty_mu);
    if (f->pty_fd == fd) {               /* the shell ended by itself, not by pty_close */
        f->pty_fd = -1;
        f->pty_pid = 0;
        notify = 1;
    }
    pthread_mutex_unlock(&f->pty_mu);
    close(fd);
    if (notify && !g_term) send_shell_data(f, 0, sid, NULL, 0, 1, wait_exit_code(st));
    return NULL;
}

/* 1 when it ended a shell that still ran (its reader then says nothing) */
int pty_close(iface *f) {
    int has = 0;
    pid_t pid = 0;
    pthread_t thr;
    pthread_mutex_lock(&f->pty_mu);
    pid = f->pty_pid;
    has = f->pty_has_thr;
    thr = f->pty_thr;
    f->pty_fd = -1;
    f->pty_pid = 0;
    f->pty_has_thr = 0;
    pthread_mutex_unlock(&f->pty_mu);
    if (pid > 0) kill(-pid, SIGHUP);
    if (has) pthread_join(thr, NULL);    /* it closes the master: no other thread may get its number meanwhile */
    return pid > 0;
}

void do_shell_open(iface *f, const tinkerglass_control_v1_ShellOpen *q, response *r) {
    pthread_mutex_lock(&f->pty_mu);
    uint32_t old = f->pty_session;
    pthread_mutex_unlock(&f->pty_mu);
    /* the replaced shell's end, as its client would hear of a natural one (killed by SIGHUP) */
    if (pty_close(f)) send_shell_data(f, 0, old, NULL, 0, 1, 128 + SIGHUP);
    int master = open("/dev/ptmx", O_RDWR | O_NOCTTY | O_CLOEXEC | O_NONBLOCK);  /* input must not block (do_shell_input) */
    if (master < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "open /dev/ptmx: %s", strerror(errno));
        return;
    }
    char pts[64];
    if (grantpt(master) < 0 || unlockpt(master) < 0 || ptsname_r(master, pts, sizeof pts) != 0) {
        int e = errno;
        close(master);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "pty setup: %s", strerror(e));
        return;
    }
    struct winsize ws = {
        .ws_row = (unsigned short)(q->rows ? q->rows : 24),
        .ws_col = (unsigned short)(q->cols ? q->cols : 80),
    };
    ioctl(master, TIOCSWINSZ, &ws);
    pid_t pid = fork();
    if (pid < 0) {
        int e = errno;
        close(master);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "fork: %s", strerror(e));
        return;
    }
    if (pid == 0) {
        reset_child_signals();
        setsid();
        int slave = open(pts, O_RDWR);
        if (slave < 0) _exit(126);
        ioctl(slave, TIOCSCTTY, 0);
        ioctl(slave, TIOCSWINSZ, &ws);
        dup2(slave, STDIN_FILENO);
        dup2(slave, STDOUT_FILENO);
        dup2(slave, STDERR_FILENO);
        if (slave > 2) close(slave);
        close(master);
        setenv("TERM", q->term[0] ? q->term : "xterm-256color", 1);
        const char *sh = shell_bin();
        if (q->command[0]) execl(sh, "sh", "-c", q->command, (char *)NULL);
        else execl(sh, "sh", (char *)NULL);
        _exit(127);
    }
    pthread_mutex_lock(&f->pty_mu);
    uint32_t sid = ++f->pty_session;
    f->pty_fd = master;
    f->pty_pid = pid;
    f->pty_rfd = master;
    f->pty_rpid = pid;
    f->pty_rsid = sid;
    int ok = pthread_create(&f->pty_thr, NULL, pty_reader, f) == 0;
    f->pty_has_thr = ok;
    pthread_mutex_unlock(&f->pty_mu);
    if (!ok) {
        kill(-pid, SIGKILL);
        close(master);
        while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
        pthread_mutex_lock(&f->pty_mu);
        f->pty_fd = -1; f->pty_pid = 0;
        pthread_mutex_unlock(&f->pty_mu);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot start shell reader thread");
        return;
    }
    r->which_body = tinkerglass_control_v1_Response_shell_opened_tag;
    r->body.shell_opened.session = sid;
}

/* A copy of the master, so neither pty_mu nor a full PTY holds up the interface: a shell that does
 * not read its input for 2 s gets an error answer instead. */
void do_shell_input(iface *f, const tinkerglass_control_v1_ShellInput *q, response *r) {
    pthread_mutex_lock(&f->pty_mu);
    int fd = f->pty_session == q->session && f->pty_fd >= 0 ? fcntl(f->pty_fd, F_DUPFD_CLOEXEC, 0) : -1;
    pthread_mutex_unlock(&f->pty_mu);
    if (fd < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "no open shell session %u", (unsigned)q->session);
        return;
    }
    const uint8_t *b = q->data.bytes;
    size_t n = q->data.size;
    int64_t end = tgc_mono_ms() + 2000;
    while (n) {
        ssize_t w = write(fd, b, n);
        if (w > 0) { b += w; n -= (size_t)w; continue; }
        if (w < 0 && errno != EAGAIN && errno != EINTR) {
            set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "shell write: %s", strerror(errno));
            break;
        }
        int64_t left = end - tgc_mono_ms();
        struct pollfd p = { .fd = fd, .events = POLLOUT };
        if (left <= 0 || (w < 0 && errno == EAGAIN && poll(&p, 1, (int)left) == 0)) {
            set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "the shell does not read its input");
            break;
        }
    }
    close(fd);
}

void do_shell_resize(iface *f, const tinkerglass_control_v1_ShellResize *q, response *r) {
    pthread_mutex_lock(&f->pty_mu);
    int fd = (f->pty_session == q->session) ? f->pty_fd : -1;
    if (fd >= 0) {
        struct winsize ws = { .ws_row = (unsigned short)q->rows, .ws_col = (unsigned short)q->cols };
        ioctl(fd, TIOCSWINSZ, &ws);
    }
    pthread_mutex_unlock(&f->pty_mu);
    if (fd < 0) set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "no open shell session %u", (unsigned)q->session);
}

void do_shell_close(iface *f, const tinkerglass_control_v1_ShellClose *q) {
    pthread_mutex_lock(&f->pty_mu);
    int match = !q->session || f->pty_session == q->session;
    pthread_mutex_unlock(&f->pty_mu);
    if (match) pty_close(f);
}

/* ---- one-shot shell commands: a thread each, so the interface keeps answering --------------- */

#define EXECS_MAX TG_LIMIT_LINK_SHELL_EXECS_MAX

typedef struct exec_job {
    iface *f;                            /* NULL: a free slot (under g_exec_mu) */
    unsigned gen;                        /* f's client when it started: the only one it writes to */
    uint32_t id;
    int fd;                              /* the read end of the command's output */
    pid_t pid;                           /* its process group; 0 once its thread reaps it (under g_exec_mu) */
    int64_t deadline;                    /* tgc_mono_ms; 0: none (under g_exec_mu) */
    uint32_t timeout_ms;
    atomic_int late;                     /* the watchdog killed it (set under g_exec_mu) */
} exec_job;
static exec_job g_exec[EXECS_MAX];
static pthread_mutex_t g_exec_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_watching;                   /* exec_watch runs (under g_exec_mu) */

/* Kills each command at its deadline. Not the command's own thread: that one may wait in the
 * writer queue for as long as the host does not read, and the deadline must not wait with it.
 * Runs while a command with a deadline does. */
static void *exec_watch(void *arg) {
    (void)arg;
    sigset_t s;
    sigfillset(&s);
    pthread_sigmask(SIG_BLOCK, &s, NULL);
    pthread_mutex_lock(&g_exec_mu);
    for (;;) {
        int64_t now = tgc_mono_ms();
        int left = 0;
        for (int i = 0; i < EXECS_MAX; i++) {
            exec_job *j = &g_exec[i];
            if (!j->f || j->pid <= 0 || !j->deadline || atomic_load(&j->late)) continue;
            if (now < j->deadline) { left = 1; continue; }
            kill(-j->pid, SIGKILL);      /* pid > 0: its thread has not reaped it, so it is ours */
            atomic_store(&j->late, 1);
        }
        if (!left) break;
        pthread_mutex_unlock(&g_exec_mu);
        tgc_sleep_ms(50);
        pthread_mutex_lock(&g_exec_mu);
    }
    g_watching = 0;
    pthread_mutex_unlock(&g_exec_mu);
    return NULL;
}

/* Dropped once f's client ended, whatever f->in is now: the writer checks the generation under
 * the same lock execs_end() takes before it starts another client. */
static int send_job(const exec_job *j, const server_msg *m) {
    static __thread uint8_t out[FRAME_HDR + PAYLOAD_MAX];
    int len = encode_frame(out, sizeof out, m, j->f->name);
    if (len < 0) return 0;
    return out_send(j->f, out, (size_t)len, 1, j->gen, NULL, -1);
}

/* Streams the output, waits for the exit and answers after the last output; kills the group when
 * the client ends or the server stops (exec_watch at the deadline). The exited leader stays a
 * zombie until pid is 0, so a kill never reaches a reused pid. */
static void *exec_thread(void *arg) {
    exec_job *j = arg;
    sigset_t s;
    sigfillset(&s);
    pthread_sigmask(SIG_BLOCK, &s, NULL);
    static __thread server_msg m;
    tinkerglass_control_v1_ShellData *sd = &m.body.event.body.shell;
    int fd = j->fd, exited = 0, st = 0;
    /* late: a child that left the group may keep the output open */
    while (!exited && !g_term && atomic_load(&j->f->gen) == j->gen && !atomic_load(&j->late)) {
        if (fd >= 0) {
            struct pollfd p = { .fd = fd, .events = POLLIN };
            if (poll(&p, 1, 200) <= 0) continue;
            memset(&m, 0, sizeof m);
            ssize_t n = read(fd, sd->data.bytes, sizeof sd->data.bytes);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) { close(fd); fd = -1; continue; }      /* the command closed its output */
            m.which_body = tinkerglass_control_v1_ServerMessage_event_tag;
            m.body.event.which_body = tinkerglass_control_v1_Event_shell_tag;
            sd->id = j->id;
            sd->data.size = (pb_size_t)n;
            send_job(j, &m);
        } else {
            siginfo_t si;
            memset(&si, 0, sizeof si);
            int w = waitid(P_PID, (id_t)j->pid, &si, WEXITED | WNOHANG | WNOWAIT);
            if ((w == 0 && si.si_pid) || (w < 0 && errno == ECHILD)) exited = 1;
            else tgc_sleep_ms(50);
        }
    }
    if (fd >= 0) close(fd);
    pthread_mutex_lock(&g_exec_mu);
    pid_t pid = j->pid;
    if (!exited) kill(-pid, SIGKILL);
    j->pid = 0;
    int late = atomic_load(&j->late);
    pthread_mutex_unlock(&g_exec_mu);
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    memset(&m, 0, sizeof m);
    m.which_body = tinkerglass_control_v1_ServerMessage_response_tag;
    response *r = &m.body.response;
    r->id = j->id;
    if (late) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_TIMEOUT, "the command ran longer than its %u ms and was killed",
                (unsigned)j->timeout_ms);
    } else {
        r->which_body = tinkerglass_control_v1_Response_shell_exit_tag;
        r->body.shell_exit.exit_code = wait_exit_code(st);
    }
    if (exited || late) send_job(j, &m);
    pthread_mutex_lock(&g_exec_mu);
    j->f = NULL;
    pthread_mutex_unlock(&g_exec_mu);
    return NULL;
}

int do_shell_exec(const ctx *c, const tinkerglass_control_v1_ShellExec *q, response *r) {
    exec_job *j = NULL;
    pthread_mutex_lock(&g_exec_mu);
    for (int i = 0; i < EXECS_MAX && !j; i++) if (!g_exec[i].f) j = &g_exec[i];
    if (j) *j = (exec_job){ .f = c->f };
    pthread_mutex_unlock(&g_exec_mu);
    if (!j) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_BUSY, "%d shell commands run already: try again when one ended", EXECS_MAX);
        return 0;
    }
    int p[2];
    pid_t pid = -1;
    if (pipe2(p, O_CLOEXEC) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "pipe: %s", strerror(errno));
        goto fail;
    }
    pid = fork();
    if (pid == 0) {
        reset_child_signals();
        setpgid(0, 0);
        int dn = open("/dev/null", O_RDONLY);
        if (dn >= 0) { dup2(dn, STDIN_FILENO); if (dn > 2) close(dn); }
        dup2(p[1], STDOUT_FILENO);
        dup2(p[1], STDERR_FILENO);
        execl(shell_bin(), "sh", "-c", q->command, (char *)NULL);
        _exit(127);
    }
    close(p[1]);
    if (pid < 0) {
        close(p[0]);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "fork: %s", strerror(errno));
        goto fail;
    }
    setpgid(pid, pid);                   /* here too: the group exists before anyone kills it */
    pthread_t t;
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    pthread_mutex_lock(&g_exec_mu);
    j->gen = atomic_load(&c->f->gen);
    j->id = c->id;
    j->fd = p[0];
    j->pid = pid;
    j->timeout_ms = q->timeout_ms;
    j->deadline = q->timeout_ms ? tgc_mono_ms() + q->timeout_ms : 0;
    int ok = 1;
    if (j->deadline && !g_watching) ok = g_watching = pthread_create(&t, &a, exec_watch, NULL) == 0;
    pthread_mutex_unlock(&g_exec_mu);
    ok = ok && pthread_create(&t, &a, exec_thread, j) == 0;
    pthread_attr_destroy(&a);
    if (ok) return 1;
    pthread_mutex_lock(&g_exec_mu);
    kill(-pid, SIGKILL);
    j->pid = 0;                          /* before the reap: nobody kills a reused pid */
    pthread_mutex_unlock(&g_exec_mu);
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
    close(p[0]);
    set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot start a thread for the command");
fail:
    pthread_mutex_lock(&g_exec_mu);
    j->f = NULL;
    pthread_mutex_unlock(&g_exec_mu);
    return 0;
}

/* f's client went or said Hello again: its commands are killed, unanswered. f's reader or worker. */
void execs_end(iface *f) {
    pthread_mutex_lock(&f->wmu);
    while (f->out_job_active) pthread_cond_wait(&f->wcv, &f->wmu);
    atomic_fetch_add(&f->gen, 1);
    pthread_mutex_unlock(&f->wmu);
    pthread_mutex_lock(&g_exec_mu);
    for (int i = 0; i < EXECS_MAX; i++)
        if (g_exec[i].f == f && g_exec[i].pid > 0) kill(-g_exec[i].pid, SIGKILL);
    pthread_mutex_unlock(&g_exec_mu);
}
