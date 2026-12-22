// SPDX-License-Identifier: AGPL-3.0-or-later
/* The bridge's session over a socketpair standing in for the link stream, with fake sources: a
 * stale HELO accepted first still lets the current PC start (also when that HELO's QUIT came with
 * it, or asked for the same stream in other words), a request the bridge cannot serve is refused,
 * a second request with other settings ends the session. The link stream is served from its
 * socket in the run dir, and not offered when the ready marker cannot be written; STAT's interval
 * ends when the source's counters were read. */
#define _GNU_SOURCE
#include <assert.h>
#include <limits.h>
#include <signal.h>
#include <sys/un.h>
/* TG_TEST_STUCK_KIDS: the bridge's TERM and KILL to another process do not arrive, as for a session process stuck in the kernel */
static int stuck_kill(pid_t pid, int sig);
#define kill stuck_kill
#define main bridge_main
#include "../bridge/screencast_bridge.c"
#undef main
#undef kill
static int stuck_kill(pid_t pid, int sig) {
    if (getenv("TG_TEST_STUCK_KIDS") && pid > 1 && pid != getpid() && (sig == SIGTERM || sig == SIGKILL)) return 0;
    return kill(pid, sig);
}

/* ---- fake sources ---- */
static int g_restarts;
static uint32_t g_au_n;

int liveview_open(char *why, size_t n) { (void)why; (void)n; return 0; }
int liveview_next(au_t *out, int ms) {
    usleep((useconds_t)(ms < 5 ? ms : 5) * 1000);
    static const uint8_t key[] = { 0, 0, 0, 1, 0x67, 1, 2, 3 };
    out->data = malloc(sizeof key);
    memcpy(out->data, key, sizeof key);
    out->n = sizeof key;
    out->pts_us = now_us();
    out->key = 1;
    g_au_n++;
    return 1;
}
static uint64_t g_sample_age;            /* how long ago the fake counters were read */
void liveview_counters(lv_counters_t *c) { memset(c, 0, sizeof *c); c->t = now_us() - g_sample_age; }
void liveview_restart(void) { g_restarts++; }
void liveview_close(void) {}
int drone_open(int scale, int fps, char *why, size_t n) { (void)scale; (void)fps; (void)why; (void)n; return 0; }
int drone_next(dframe_t *out, int ms) {
    usleep((useconds_t)(ms < 5 ? ms : 5) * 1000);
    out->w = 720;
    out->h = 540;
    out->n = 720u * 540 * 3 / 2;
    out->data = calloc(1, out->n);
    out->pts_us = now_us();
    return 1;
}
void drone_counters(lv_counters_t *c) { memset(c, 0, sizeof *c); c->t = now_us(); }
void drone_close(void) {}
/* ---- the PC side ---- */
static int g_pc;
static uint8_t g_batch[256];           /* records held back to go out in one write */
static size_t g_batch_n;
static int g_batching;

static void pc_send(const char tag[4], const uint32_t *v, int n) {
    uint8_t b[64];
    put32(b, (uint32_t)(4 + 4 * n));
    memcpy(b + 4, tag, 4);
    for (int i = 0; i < n; i++) put32(b + 8 + 4 * i, v[i]);
    if (g_batching) {
        assert(g_batch_n + (size_t)(8 + 4 * n) <= sizeof g_batch);
        memcpy(g_batch + g_batch_n, b, (size_t)(8 + 4 * n));
        g_batch_n += (size_t)(8 + 4 * n);
        return;
    }
    assert(write(g_pc, b, (size_t)(8 + 4 * n)) == 8 + 4 * n);
}

static void pc_flush(void) {
    assert(write(g_pc, g_batch, g_batch_n) == (ssize_t)g_batch_n);
    g_batch_n = 0;
    g_batching = 0;
}

static void helo(uint32_t nonce, uint32_t pixfmt, uint32_t scale, uint32_t fps) {
    const uint32_t v[5] = { SCREENCAST_VERSION, nonce, pixfmt, scale, fps };
    pc_send("HELO", v, 5);
}

static void read_exact(void *buf, size_t n) {
    uint8_t *p = buf;
    while (n) {
        ssize_t r = read(g_pc, p, n);
        assert(r > 0);
        p += r;
        n -= (size_t)r;
    }
}

/* the next record: its tag, its body in `body` (NUL-terminated), its length */
static size_t next_record(char tag[5], uint8_t *body, size_t cap) {
    uint8_t h[8];
    read_exact(h, 8);
    size_t n = get32(h) - 4;
    memcpy(tag, h + 4, 4);
    tag[4] = 0;
    uint8_t *tmp = malloc(n + 1);
    read_exact(tmp, n);
    memcpy(body, tmp, n < cap - 1 ? n : cap - 1);
    body[n < cap - 1 ? n : cap - 1] = 0;
    free(tmp);
    return n;
}

static void *run_session(void *unused) { (void)unused; session(); return NULL; }

static pthread_t start(void) {
    int sv[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    g_cfd = sv[0];
    g_pc = sv[1];
    atomic_store(&g_stop, 0);
    g_end[0] = 0;
    g_rx_n = 0;
    g_broken = 0;
    g_restarts = 0;
    pthread_t t;
    assert(pthread_create(&t, NULL, run_session, NULL) == 0);
    return t;
}

static void finish(pthread_t t) {
    pthread_join(t, NULL);
    close(g_cfd);
    close(g_pc);
}

/* reads up to DONE; the reason, and how many FRAM records came after INFO(nonce) (-1: no such INFO) */
static const char *until_done(uint32_t nonce, int *frames_after) {
    static uint8_t body[512];
    char tag[5];
    int seen = 0;
    *frames_after = 0;
    for (;;) {
        next_record(tag, body, sizeof body);
        if (!strcmp(tag, "INFO") && get32(body + 4) == nonce) seen = 1;
        else if (!strcmp(tag, "FRAM") && seen && ++*frames_after == 3) pc_send("QUIT", NULL, 0);
        else if (!strcmp(tag, "DONE")) { if (!seen) *frames_after = -1; return (const char *)body; }
    }
}

/* a USB bridge stuck where SIGTERM does not end it (DJI's library): it holds bridge.lock and says it serves USB */
static int hold_usb(void) {
    signal(SIGTERM, SIG_IGN);
    int fd = open(tmp_path(TG_FILE_SCREENCAST_LOCK), O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    struct flock claim = { .l_type = F_WRLCK, .l_whence = SEEK_SET };
    if (fd < 0 || fcntl(fd, F_SETLK, &claim) < 0 || ftruncate(fd, 0) < 0 || pwrite(fd, "usb\n", 4, 0) != 4) return 1;
    close(open(tmp_path("held"), O_WRONLY | O_CREAT | O_CLOEXEC, 0644));
    for (;;) pause();
}

static atomic_int g_link_done, g_link_rc;
static void *run_link(void *unused) { (void)unused; atomic_store(&g_link_rc, serve_link()); atomic_store(&g_link_done, 1); return NULL; }

static pthread_t link_start(void) {
    atomic_store(&g_link_done, 0);
    pthread_t t;
    assert(pthread_create(&t, NULL, run_link, NULL) == 0);
    return t;
}

static int link_wait(pthread_t t) {
    for (int i = 0; i < 300 && !atomic_load(&g_link_done); i++) usleep(10000);
    assert(atomic_load(&g_link_done));
    pthread_join(t, NULL);
    return atomic_load(&g_link_rc);
}

/* the link: the PC that opens run/screencast/stream.sock is served, and the ready marker goes with
 * the bridge; without the marker the stream is not offered at all, not for FIRST_CLIENT_S */
static void link_tests(void) {
    char dir[] = "/tmp/screencast-link-XXXXXX", run[320], ready[320];
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    const char *sock = a.sun_path;
    assert(mkdtemp(dir));
    snprintf(run, sizeof run, "%s/screencast", dir);
    assert(mkdir(run, 0755) == 0);
    setenv("TG_RUN_ROOT", dir, 1);
    setenv("TG_RUN_DIR", run, 1);
    assert(tg_stream_path("screencast", a.sun_path, sizeof a.sun_path) == 0);
    snprintf(ready, sizeof ready, "%s", tmp_path(TG_FILE_APP_READY));   /* tmp_path's buffer is the bridge's too */

    /* the link thread serves a PC as soon as it connects: the session state must be fresh by then */
    atomic_store(&g_stop, 0);
    g_end[0] = 0;
    g_rx_n = 0;
    g_broken = 0;
    g_restarts = 0;
    pthread_t t = link_start();
    int fd = -1;
    for (int i = 0; i < 300 && fd < 0; i++) {
        fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) { close(fd); fd = -1; usleep(10000); }
    }
    assert(fd >= 0);
    for (int i = 0; i < 300 && access(ready, F_OK) != 0; i++) usleep(10000);
    assert(access(ready, F_OK) == 0);
    g_pc = fd;   /* session() reads the PC's HELO before it writes anything */
    int frames;
    helo(4242, SCREENCAST_PIXFMT_H264, 0, 0);
    assert(!strcmp(until_done(4242, &frames), "the PC quit") && frames >= 3);
    close(g_pc);
    assert(link_wait(t) == 0 && access(ready, F_OK) < 0);

    char blocker[330];
    snprintf(blocker, sizeof blocker, "%s.tmp", ready);
    assert(mkdir(blocker, 0755) == 0);
    unlink(sock);
    t = link_start();
    assert(link_wait(t) == 1 && access(sock, F_OK) == 0);
    fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    assert(connect(fd, (struct sockaddr *)&a, sizeof a) < 0 && errno == ECONNREFUSED);
    close(fd);
    rmdir(blocker);
    unlink(sock);
    status_remove();   /* the session's home status, written in TG_RUN_DIR */
    assert(rmdir(run) == 0 && rmdir(dir) == 0);
    unsetenv("TG_RUN_ROOT");
    unsetenv("TG_RUN_DIR");
}

int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "--serve")) return bridge_main(argc - 1, argv + 1);
    if (argc > 1 && !strcmp(argv[1], "--hold-usb")) return hold_usb();
    signal(SIGPIPE, SIG_IGN);
    int frames;

    link_tests();

    /* a stale HELO first: the current PC still gets its INFO, and the liveview restarts at a key frame */
    pthread_t t = start();
    helo(111, SCREENCAST_PIXFMT_H264, 0, 0);
    helo(222, SCREENCAST_PIXFMT_H264, 0, 0);
    const char *why = until_done(222, &frames);
    finish(t);
    assert(frames >= 3 && g_restarts == 1);
    assert(!strcmp(why, "the PC quit"));

    /* the default format (0, H.264) with drone controls is refused, not silently served */
    t = start();
    helo(333, 0, 2, 10);
    why = until_done(333, &frames);
    finish(t);
    assert(frames == 0 && strstr(why, "scale and fps must be 0"));

    /* a later HELO with other settings ends the session */
    t = start();
    helo(444, SCREENCAST_PIXFMT_NV12, 2, 10);
    char tag[5];
    uint8_t body[64];
    next_record(tag, body, sizeof body);
    assert(!strcmp(tag, "INFO") && get32(body + 4) == 444 && get32(body + 8) == 720 && get32(body + 12) == 540);
    helo(555, SCREENCAST_PIXFMT_H264, 0, 0);
    why = until_done(555, &frames);
    finish(t);
    assert(frames == 0 && strstr(why, "other settings"));   /* the current PC sees the reason, not a silence */

    /* a stale NV12 HELO with the defaults, then the current PC asking for them by value: the same stream */
    t = start();
    helo(666, SCREENCAST_PIXFMT_NV12, 0, 0);
    helo(777, SCREENCAST_PIXFMT_NV12, 2, 30);
    why = until_done(777, &frames);
    finish(t);
    assert(frames >= 3 && !strcmp(why, "the PC quit"));

    /* an earlier session's HELO and its QUIT, then the current HELO, all in one read: the QUIT is not the current PC's */
    t = start();
    g_batching = 1;
    helo(888, SCREENCAST_PIXFMT_H264, 0, 0);
    pc_send("QUIT", NULL, 0);
    helo(999, SCREENCAST_PIXFMT_H264, 0, 0);
    pc_flush();
    why = until_done(999, &frames);
    finish(t);
    assert(frames >= 3 && !strcmp(why, "the PC quit"));

    /* the log past its cap, written by the bridge and a session process that inherited it: each rotation moves a
     * full log to .1, never the file another process has just reopened */
    char dir[] = "/tmp/screencast-rotate-XXXXXX";
    assert(mkdtemp(dir));
    snprintf(g_log_path, sizeof g_log_path, "%s/bridge.log", dir);
    assert((g_log = fopen(g_log_path, "we")));
    g_quota = mmap(NULL, sizeof *g_quota, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    assert(g_quota != MAP_FAILED);
    atomic_store(&g_quota->window_ms, (long long)(now_us() / 1000));
    atomic_store(&g_quota->lines, INT_MIN);         /* no quota here: lines enough for several rotations */
    pid_t kid = fork();
    assert(kid >= 0);
    for (int i = 0; i < 1500; i++) vlog("%s %d %0400d", kid ? "bridge" : "session", i, 0);
    if (!kid) _exit(0);
    int st;
    assert(waitpid(kid, &st, 0) == kid && WIFEXITED(st) && !WEXITSTATUS(st));
    char prev[320];
    snprintf(prev, sizeof prev, "%s.1", g_log_path);
    struct stat cur, old;
    assert(stat(g_log_path, &cur) == 0 && stat(prev, &old) == 0);
    assert(old.st_size > TG_LIMIT_LOG_BYTES && cur.st_size <= TG_LIMIT_LOG_BYTES + 1024);
    /* a .1 that cannot be replaced: the log stops at its cap instead of growing on */
    unlink(prev);
    assert(mkdir(prev, 0755) == 0);
    for (int i = 0; i < 1500; i++) vlog("bridge %d %0400d", i, 0);
    assert(!g_log && stat(g_log_path, &cur) == 0 && cur.st_size <= TG_LIMIT_LOG_BYTES + 1024);
    rmdir(prev);
    unlink(g_log_path);
    rmdir(dir);

    /* STAT covers the interval up to when the counters were read, not up to when it went out */
    g_sample_age = 300000;
    t = start();
    helo(1010, SCREENCAST_PIXFMT_H264, 0, 0);
    for (;;) {
        uint8_t b[64];
        next_record(tag, b, sizeof b);
        if (strcmp(tag, "STAT")) continue;
        uint64_t at = (uint64_t)get32(b) << 32 | get32(b + 4);
        assert(now_us() - at >= g_sample_age);
        break;
    }
    pc_send("QUIT", NULL, 0);
    why = until_done(1010, &frames);
    finish(t);
    g_sample_age = 0;

    puts("screencast bridge ok");
    return 0;
}
