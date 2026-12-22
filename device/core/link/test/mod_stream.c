/* A mod's side of a link stream through tg_stream.h, for link.test.ts (its own process: a mod
 * reads in its own time, not in the test's event loop).
 *   mod_stream <mod> timeout   accept with 200 ms to wait and nobody connecting: prints "timeout"
 *   mod_stream <mod> echo      one stream: sends back what arrives; prints "eof" at its end
 *   mod_stream <mod> flood     one stream: reads and drops what arrives, writes as fast as it can
 *   mod_stream <mod> full      its accept queue full (core.link's connect waits) until SIGUSR1; then
 *                              prints "closed" if core.link drops its connection within 2 s, else "open"
 * Prints "listening" once core.link may connect. */
#define _GNU_SOURCE                      /* struct ucred */
#include <pthread.h>
#include <signal.h>

#include "tg_stream.h"

static int g_c;

static void *drain(void *arg) {
    (void)arg;
    static char b[65536];
    while (read(g_c, b, sizeof b) > 0) {}
    return NULL;
}

/* Fills its own accept queue, so a nonblocking connect gets EAGAIN until SIGUSR1 empties it. */
static int full(const char *mod, int ls, const sigset_t *usr1) {
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    tg_stream_path(mod, a.sun_path, sizeof a.sun_path);
    listen(ls, 0);
    for (int i = 0; i < 16; i++) {
        int c = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0);
        if (connect(c, (struct sockaddr *)&a, sizeof a) < 0) { close(c); break; }
    }
    printf("listening\n");
    int sig;
    sigwait(usr1, &sig);
    for (;;) {
        int c = tg_stream_accept(ls, 3000);
        if (c < 0) { printf("no connection\n"); return 1; }
        struct ucred cr;
        socklen_t cl = sizeof cr;
        if (getsockopt(c, SOL_SOCKET, SO_PEERCRED, &cr, &cl) == 0 && cr.pid == getpid()) continue;
        struct pollfd p = { c, POLLIN, 0 };
        char b[1];
        printf(poll(&p, 1, 2000) > 0 && read(c, b, 1) == 0 ? "closed\n" : "open\n");
        return 0;
    }
}

static void on_usr2(int s) { (void)s; }

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    signal(SIGPIPE, SIG_IGN);
    setvbuf(stdout, NULL, _IONBF, 0);
    sigset_t usr1;
    sigemptyset(&usr1);
    sigaddset(&usr1, SIGUSR1);
    pthread_sigmask(SIG_BLOCK, &usr1, NULL);
    int ls = tg_stream_listen(argv[1]);
    if (ls < 0) { perror("tg_stream_listen"); return 1; }
    if (!strcmp(argv[2], "full")) return full(argv[1], ls, &usr1);
    struct sigaction sa = { .sa_handler = on_usr2 };   /* before "listening": the test signals then */
    sigaction(SIGUSR2, &sa, NULL);
    printf("listening\n");
    if (!strcmp(argv[2], "signal")) {      /* a signal while it waits: EINTR at once, not a restart */
        int c = tg_stream_accept(ls, 10000);
        printf(c < 0 && errno == EINTR ? "eintr\n" : "no eintr\n");
        return 0;
    }
    if (!strcmp(argv[2], "timeout")) {
        int c = tg_stream_accept(ls, 200);
        printf(c < 0 && errno == ETIMEDOUT ? "timeout\n" : "connected\n");
        return 0;
    }
    g_c = tg_stream_accept(ls, -1);
    if (g_c < 0) { perror("tg_stream_accept"); return 1; }
    static char b[65536];
    if (!strcmp(argv[2], "echo")) {
        ssize_t n;
        while ((n = read(g_c, b, sizeof b)) > 0)
            for (ssize_t off = 0; off < n;) {
                ssize_t w = send(g_c, b + off, (size_t)(n - off), MSG_NOSIGNAL);
                if (w <= 0) return 1;
                off += w;
            }
        printf("eof\n");
        return 0;
    }
    pthread_t t;
    pthread_create(&t, NULL, drain, NULL);
    while (send(g_c, b, sizeof b, MSG_NOSIGNAL) > 0) {}
    return 0;
}
