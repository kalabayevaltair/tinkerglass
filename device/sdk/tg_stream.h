/*
 * tg_stream.h — a mod's side of a link stream (docs/architecture.md, "Streams"). A host client
 * opens a stream to the mod on its connection to the goggles (StreamOpen with the mod's id: over a
 * link interface of the USB mode or ADB); core.link connects to the mod's socket in its run dir
 * (TG_FILE_STREAM_SOCKET) and relays the bytes as they come, both ways, without a header of its
 * own. The mod sees a connected socket. It ends when either side closes it or the client's
 * connection ends: the other side sees EOF at once. One client or several is the mod's choice:
 * accept again for the next.
 *
 * Read what arrives without delay: core.link never waits for a mod, it holds what the socket
 * buffer takes (limits.link_stream_buffer) and drops the stream when that is full. Write with
 * MSG_NOSIGNAL (or ignore SIGPIPE): a stream that ended is EPIPE, not a signal.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_STREAM_H
#define TG_STREAM_H

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include "tg_contract.h"

/* run/<mod>/stream.sock: under $TG_RUN_ROOT (core.menu sets it for apps) or the contract's run dir */
static inline int tg_stream_path(const char *mod, char *out, size_t n) {
    const char *root = getenv("TG_RUN_ROOT");
    int r = snprintf(out, n, "%s/%s/%s", root && *root ? root : TG_PATH_RUN, mod, TG_FILE_STREAM_SOCKET);
    return r > 0 && (size_t)r < n ? 0 : -1;
}

/* Offer streams for `mod` (a socket an earlier run left is replaced). The listening socket
 * (close-on-exec), or -1 with errno. */
static inline int tg_stream_listen(const char *mod) {
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    if (tg_stream_path(mod, a.sun_path, sizeof a.sun_path) < 0) { errno = ENAMETOOLONG; return -1; }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    unlink(a.sun_path);
    if (bind(fd, (struct sockaddr *)&a, sizeof a) < 0 || listen(fd, 4) < 0) {
        int e = errno;
        close(fd);
        errno = e;
        return -1;
    }
    return fd;
}

/* The next stream on `fd` (tg_stream_listen's): its socket (blocking, close-on-exec), or -1 with
 * errno, ETIMEDOUT after timeout_ms (< 0: wait for ever), EINTR when a signal came first (a mod's
 * SIGTERM handler then gets to stop it). */
static inline int tg_stream_accept(int fd, int timeout_ms) {
    struct pollfd p = { fd, POLLIN, 0 };
    int r = poll(&p, 1, timeout_ms);
    if (r == 0) errno = ETIMEDOUT;
    if (r <= 0) return -1;
    int c;
    do c = accept(fd, NULL, NULL); while (c < 0 && errno == EINTR);
    if (c >= 0) fcntl(c, F_SETFD, FD_CLOEXEC);
    return c;
}

#endif
