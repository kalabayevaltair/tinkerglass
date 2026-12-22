// SPDX-License-Identifier: AGPL-3.0-or-later
/* core.link: events for a subscriber: the session state, mods' settings and the log's new
 * lines. */
#include "link_internal.h"

/* ---- events -------------------------------------------------------------------------------- */

/* what identifies a file's or directory's state: a rename, a write or a removal changes it */
static long long stamp_of(const char *path) {
    struct stat st;
    if (stat(path, &st) < 0) return 0;
    return (long long)st.st_ino * 1000003LL + (long long)st.st_size * 7919LL +
           (long long)st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec;
}

/* the session's state as tgd keeps it: its run files and the state folder (armed, kill switch,
 * last crash) */
static long long status_stamp(void) {
    static const char *const run[] = { TG_FILE_SESSION, TG_FILE_HEALTH, TG_FILE_CRASH };
    char p[TGC_PATH_MAX];
    long long s = 0;
    for (size_t i = 0; i < sizeof run / sizeof run[0]; i++) {
        tgc_join(p, sizeof p, TG_PATH_RUN, run[i]);
        s = s * 31 + stamp_of(p);
    }
    tgc_path(p, sizeof p, TG_PATH_STATE);
    return s * 31 + stamp_of(p);
}

#define MAX_CONFS 40
typedef struct { char mod[64]; long long stamp; } conf_stamp;

/* every config/<mod>.conf with its stamp; returns how many */
static int conf_stamps(conf_stamp *out) {
    char dir[TGC_PATH_MAX], p[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, TG_PATH_CONFIG);
    DIR *d = opendir(dir);
    if (!d) return 0;
    int n = 0;
    struct dirent *e;
    while (n < MAX_CONFS && (e = readdir(d))) {
        size_t l = strlen(e->d_name);
        if (l <= 5 || l - 5 >= sizeof out[0].mod || strcmp(e->d_name + l - 5, ".conf")) continue;
        memcpy(out[n].mod, e->d_name, l - 5);
        out[n].mod[l - 5] = 0;
        snprintf(p, sizeof p, "%s/%s", dir, e->d_name);
        out[n].stamp = stamp_of(p);
        n++;
    }
    closedir(d);
    return n;
}

/* Only to a client that said a matching Hello: nothing for a refused one or before its Hello. */
void send_event(iface *f, const tinkerglass_control_v1_Event *ev) {
    if (!atomic_load(&f->greeted)) return;
    static __thread server_msg m;
    memset(&m, 0, sizeof m);
    m.which_body = tinkerglass_control_v1_ServerMessage_event_tag;
    m.body.event = *ev;
    (void)send_msg(f, &m);
}

/* The log's lines since the subscription: whole lines, at most a LogLines' worth per event, a
 * few events a tick. A rotated log (another inode): the rest of the old one first (now
 * tinkerglass.log.1, tgc_log), then the new one from its start. */
typedef struct log_tail { int on; ino_t ino; off_t off; } log_tail;

/* A Subscribe (the worker's). A log subscription starts at the end of the log when the server
 * took it (a client reads the history after subscribing, so no line falls between); the topics
 * and that mark change together, so the event thread never takes one without the other. */
void subscribe(iface *f, unsigned topics) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_LOG, TG_FILE_LOG);
    struct stat st;
    int have = (topics & TOPIC(TOPIC_LOG)) && stat(p, &st) == 0;
    pthread_mutex_lock(&f->lmu);
    atomic_store(&f->topics, topics);
    if (topics & TOPIC(TOPIC_LOG)) {
        f->log_ino = have ? st.st_ino : 0;
        f->log_off = have ? st.st_size : 0;
        f->log_mark = 1;
    }
    pthread_mutex_unlock(&f->lmu);
}

/* The topics, and a new log subscription's start into t, as one snapshot. */
static unsigned take_topics(iface *f, log_tail *t) {
    pthread_mutex_lock(&f->lmu);
    unsigned topics = atomic_load(&f->topics);
    if (!(topics & TOPIC(TOPIC_LOG))) t->on = 0;
    else if (f->log_mark) { t->on = 1; t->ino = f->log_ino; t->off = f->log_off; f->log_mark = 0; }
    pthread_mutex_unlock(&f->lmu);
    return topics;
}

static void log_events(iface *f, log_tail *t) {
    char p[TGC_PATH_MAX], old[TGC_PATH_MAX + 2];
    tgc_join(p, sizeof p, TG_PATH_LOG, TG_FILE_LOG);
    struct stat st, o;
    if (!t->on || stat(p, &st) < 0) return;
    int rotated = 0;
    if (st.st_ino != t->ino) {
        snprintf(old, sizeof old, "%s.1", p);
        rotated = t->ino && stat(old, &o) == 0 && o.st_ino == t->ino && o.st_size > t->off;
        if (rotated) st = o;
        else { t->ino = st.st_ino; t->off = 0; }
    } else if (st.st_size < t->off) {
        t->off = 0;
    }
    if (st.st_size == t->off) return;
    int fd = open(rotated ? old : p, O_RDONLY | O_CLOEXEC);
    struct stat at;
    if (fd >= 0 && (fstat(fd, &at) < 0 || at.st_ino != st.st_ino)) { close(fd); return; }   /* rotated again: next tick */
    if (fd < 0) return;
    static __thread tinkerglass_control_v1_Event ev;
    for (int n = 0; n < 8; n++) {
        memset(&ev, 0, sizeof ev);
        char *b = ev.body.log.text;
        ssize_t k = pread(fd, b, sizeof ev.body.log.text - 1, t->off);
        if (k <= 0) break;
        b[k] = 0;
        char *nl = memrchr(b, '\n', (size_t)k);
        if (!nl) {
            /* a line still being written; in the rotated log nothing is any more */
            if (k < (ssize_t)sizeof ev.body.log.text - 1 && !rotated) break;
            nl = b + k - 1;                                          /* longer than an event: cut */
        }
        nl[1] = 0;
        t->off += nl - b + 1;
        ev.which_body = tinkerglass_control_v1_Event_log_tag;
        send_event(f, &ev);
    }
    close(fd);
}

/* One per interface: looks at the session state and the config files twice a second and tells
 * the interface's subscriber what changed, and sends the log's new lines. A write blocks while no client reads the interface;
 * that holds up this interface's events only. */
void *event_thread(void *arg) {
    iface *f = arg;
    sigset_t s;
    sigemptyset(&s);
    sigaddset(&s, SIGTERM);
    sigaddset(&s, SIGINT);
    pthread_sigmask(SIG_BLOCK, &s, NULL);
    static __thread conf_stamp was[MAX_CONFS], now[MAX_CONFS];
    long long status = status_stamp();
    int nwas = conf_stamps(was);
    log_tail tail = { 0 };
    while (!g_term) {
        tgc_sleep_ms(500);
        if (g_adb) tgc_legacy_data();    /* the installed version's data tree as of this look */
        unsigned topics = take_topics(f, &tail);
        long long st = status_stamp();
        int nnow = conf_stamps(now);
        tinkerglass_control_v1_Event ev;
        if ((topics & TOPIC(TOPIC_STATUS)) && st != status) {
            memset(&ev, 0, sizeof ev);
            ev.which_body = tinkerglass_control_v1_Event_status_tag;
            send_event(f, &ev);
        }
        if (topics & TOPIC(TOPIC_CONFIG)) {
            for (int i = 0; i < nnow; i++) {
                int j = 0;
                while (j < nwas && strcmp(was[j].mod, now[i].mod)) j++;
                if (j < nwas && was[j].stamp == now[i].stamp) continue;
                memset(&ev, 0, sizeof ev);
                ev.which_body = tinkerglass_control_v1_Event_config_tag;
                snprintf(ev.body.config.mod, sizeof ev.body.config.mod, "%s", now[i].mod);
                send_event(f, &ev);
            }
        }
        log_events(f, &tail);
        status = st;
        memcpy(was, now, sizeof now[0] * (size_t)nnow);
        nwas = nnow;
    }
    atomic_store(&f->ev_done, 1);
    return NULL;
}
