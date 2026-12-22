// SPDX-License-Identifier: AGPL-3.0-or-later
/* core.link: the requests that change the goggles' state, each by running `tgd <command>`. */
#include "link_internal.h"

/* ---- changes: tgd does them --------------------------------------------------------------- */

static void progress(const ctx *c, const char *step, int writing) {
    static __thread tinkerglass_control_v1_Event ev;
    memset(&ev, 0, sizeof ev);
    ev.which_body = tinkerglass_control_v1_Event_progress_tag;
    ev.body.progress.request = c->id;
    ev.body.progress.writing = writing;
    snprintf(ev.body.progress.step, sizeof ev.body.progress.step, "%s", step);
    send_event(c->f, &ev);
}

/* The installed version's tgd (`current`); -1 when nothing is installed. */
static int installed_tgd(char *out, size_t n) {
    char dir[TGC_PATH_MAX];
    if (tgd_version_path(dir, sizeof dir) < 0) return -1;
    snprintf(out, n, "%s/%s", dir, TG_FILE_TGD);
    return access(out, X_OK) == 0 ? 0 : -1;
}

/* The child's side of running tgd: its own session (an ADB connection that ends, the USB link
 * that dies with a stopping session, must not take a commit with them: no SIGHUP, and a broken
 * pipe is an error to it, not a signal), signals as a fresh program has them, and the stock UI's
 * domain for what has to run there (a start, the USB switch: init lets only that domain set its
 * properties) as `runcon` would. */
static void child_exec(char *const argv[], int domain) {
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    signal(SIGPIPE, SIG_IGN);
    setsid();
#ifndef TG_HOST
    if (domain) {
        int fd = open("/proc/self/attr/exec", O_WRONLY | O_CLOEXEC);
        if (fd < 0 || write(fd, TG_INIT_SESSION_DOMAIN, strlen(TG_INIT_SESSION_DOMAIN)) < 0) {
            dprintf(1, "cannot enter %s: %s\n", TG_INIT_SESSION_DOMAIN, strerror(errno));
            _exit(1);
        }
        close(fd);
    }
#else
    (void)domain;
#endif
    execv(argv[0], argv);
    dprintf(1, "cannot run %s: %s\n", argv[0], strerror(errno));
    _exit(127);
}

/* Run tgd with argv (argv[0] its path) and wait: its stdout's last line becomes the answer's
 * message, each line on its stderr (its log while it works) a Progress event, the first one saying
 * what runs and whether it writes /vendor or the boot trigger. Returns tgd's exit code, -1 when it
 * could not run or was killed. */
static int run_tgd(const ctx *c, response *r, char *const argv[], int domain, int writing) {
    char what[160] = "tgd";
    for (int i = 1; argv[i] && strlen(what) + strlen(argv[i]) + 2 < sizeof what; i++) { strcat(what, " "); strcat(what, argv[i]); }
    progress(c, what, writing);
    int out[2], err[2];
    if (pipe2(out, O_CLOEXEC) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "%s: %s", what, strerror(errno)); return -1; }
    if (pipe2(err, O_CLOEXEC) < 0) { close(out[0]); close(out[1]); set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "%s: %s", what, strerror(errno)); return -1; }
    pid_t pid = fork();
    if (pid == 0) {
        int nul = open("/dev/null", O_RDONLY);
        if (nul >= 0) dup2(nul, 0);
        dup2(out[1], 1);
        dup2(err[1], 2);
        child_exec(argv, domain);
    }
    close(out[1]);
    close(err[1]);
    if (pid < 0) { close(out[0]); close(err[0]); set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "%s: %s", what, strerror(errno)); return -1; }
    char ob[2048] = "", eb[1024];
    size_t ol = 0, el = 0;
    struct pollfd pf[2] = { { .fd = out[0], .events = POLLIN }, { .fd = err[0], .events = POLLIN } };
    while (pf[0].fd >= 0 || pf[1].fd >= 0) {
        if (poll(pf, 2, -1) < 0) { if (errno == EINTR) continue; break; }
        if (pf[0].fd >= 0 && pf[0].revents) {
            if (ol >= sizeof ob - 1) {          /* keep the end: the last line is the answer */
                memmove(ob, ob + sizeof ob / 2, ol - sizeof ob / 2);
                ol -= sizeof ob / 2;
            }
            ssize_t k = read(out[0], ob + ol, sizeof ob - 1 - ol);
            if (k > 0) ol += (size_t)k; else if (k == 0 || errno != EINTR) { close(out[0]); pf[0].fd = -1; }
        }
        if (pf[1].fd >= 0 && pf[1].revents) {
            ssize_t k = read(err[0], eb + el, sizeof eb - 1 - el);
            if (k > 0) el += (size_t)k; else if (k == 0 || errno != EINTR) { close(err[0]); pf[1].fd = -1; }
            eb[el] = 0;
            char *nl;
            while ((nl = strchr(eb, '\n')) || (el == sizeof eb - 1)) {
                if (nl) *nl = 0;
                if (eb[0]) progress(c, eb, writing);
                size_t used = nl ? (size_t)(nl - eb) + 1 : el;
                memmove(eb, eb + used, el - used + 1);
                el -= used;
            }
        }
    }
    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    ob[ol] = 0;
    while (ol && (ob[ol - 1] == '\n' || ob[ol - 1] == '\r')) ob[--ol] = 0;
    char *last = strrchr(ob, '\n');
    snprintf(r->message, sizeof r->message, "%s", last ? last + 1 : ob);
    if (g_adb) tgc_legacy_data();        /* a commit may have moved 0.3.0's data tree over */
    int code = WIFEXITED(st) ? WEXITSTATUS(st) : -1;
    if (code != 0) {
        r->code = tinkerglass_control_v1_Code_CODE_FAILED;
        if (!r->message[0]) snprintf(r->message, sizeof r->message, "%s failed (%s %d)", what,
                                     WIFEXITED(st) ? "exit" : "signal", WIFEXITED(st) ? code : WTERMSIG(st));
        lg('W', "%s: %s", what, r->message);
    } else {
        r->code = tinkerglass_control_v1_Code_CODE_OK;
    }
    return code;
}

/* A request that ends this server's session (the USB link dies with it): answered first
 * (CODE_ENDING), then tgd is started for it (serve() does that once the answer is out). The
 * worker is forked and checked here, before ENDING, and execs only on the byte run_after sends. */
static void after_answer(const ctx *c, response *r, const char *bin, const char *arg, const char *what) {
    iface *f = c->f;
    int gate[2];
    if (pipe2(gate, O_CLOEXEC) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "%s: %s", what, strerror(errno));
        return;
    }
    lg('I', "%s: %s %s", f->name, strrchr(bin, '/') + 1, arg);
    pid_t pid = fork();
    if (pid == 0) {
        close(gate[1]);
        char go;
        ssize_t n;
        while ((n = read(gate[0], &go, 1)) < 0 && errno == EINTR) {}
        close(gate[0]);
        if (n != 1) _exit(0);
        int nul = open("/dev/null", O_RDWR);
        if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); }
        char *argv[] = { (char *)bin, (char *)arg, NULL };
        child_exec(argv, 0);
    }
    if (pid < 0) {
        int e = errno;
        close(gate[0]); close(gate[1]);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "%s: %s", what, strerror(e));
        return;
    }
    close(gate[0]);
    f->after_gate = gate[1];
    set_msg(r, tinkerglass_control_v1_Code_CODE_ENDING, "%s: this link closes with the session", what);
}

void run_after(iface *f) {
    if (f->after_power) {
        f->after_power = 0;
        power_publish(f);
    }
    if (f->after_gate < 0) return;
    int fd = f->after_gate;
    f->after_gate = -1;
    char go = 1;
    while (write(fd, &go, 1) < 0 && errno == EINTR) {}
    close(fd);
}

static int need_tgd(response *r, char *bin, size_t n) {
    if (installed_tgd(bin, n) == 0) return 0;
    set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "tinkerglass is not installed");
    return -1;
}

void do_start(const ctx *c, response *r) {
    char bin[TGC_PATH_MAX];
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    if (tgc_session_running()) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_ALREADY_RUNNING, "the mods are running already");
        return;
    }
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_DISABLED);
    if (tgc_exists(p)) {   /* a detached start would say nothing */
        set_msg(r, tinkerglass_control_v1_Code_CODE_FAILED, "the kill switch is on: no session starts (boot start on or off lifts it)");
        return;
    }
    char *argv[] = { bin, "start", "--detach", NULL };
    run_tgd(c, r, argv, 1, 0);
}

void do_stop(const ctx *c, response *r) {
    char bin[TGC_PATH_MAX];
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    if (!g_adb) { after_answer(c, r, bin, "stop", "stopping"); return; }
    char *argv[] = { bin, "stop", NULL };
    run_tgd(c, r, argv, 0, 0);
}

static int tgd1(const ctx *c, response *r, const char *bin, const char *a1, const char *a2, int writing) {
    char *argv[] = { (char *)bin, (char *)a1, (char *)a2, NULL };
    return run_tgd(c, r, argv, 0, writing);
}

/* tgd arm, disarm and safe on|off in the order that never opens a gap: "off" disarms before the
 * kill switch goes; "on" lifts it right before arming (arm refuses while it is on) and puts it back
 * when arming fails; "never" sets it, then stops the session. */
void do_boot(const ctx *c, const tinkerglass_control_v1_SetBoot *q, response *r) {
    char bin[TGC_PATH_MAX], p[TGC_PATH_MAX];
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_DISABLED);
    int never = tgc_exists(p);
    switch (q->mode) {
    case tinkerglass_control_v1_BootMode_BOOT_MODE_NEVER:
        if (tgd1(c, r, bin, "safe", "on", 1) != 0 || !tgc_session_running()) return;
        if (!g_adb) { after_answer(c, r, bin, "stop", "kill switch on, stopping"); return; }
        tgd1(c, r, bin, "stop", NULL, 0);
        if (r->code == tinkerglass_control_v1_Code_CODE_OK) snprintf(r->message, sizeof r->message, "kill switch on; the mods stopped");
        return;
    case tinkerglass_control_v1_BootMode_BOOT_MODE_OFF:
        if (tgd1(c, r, bin, "disarm", NULL, 1) != 0) return;
        if (never) tgd1(c, r, bin, "safe", "off", 1);
        return;
    case tinkerglass_control_v1_BootMode_BOOT_MODE_ON:
        /* a failed `safe off` may have lifted the kill switch already (it removes it before it
         * plants the trigger) */
        if (((never && tgd1(c, r, bin, "safe", "off", 1) != 0) || tgd1(c, r, bin, "arm", NULL, 1) != 0) && never) {
            response again;
            memset(&again, 0, sizeof again);
            if (tgd1(c, &again, bin, "safe", "on", 1) != 0) {
                size_t l = strlen(r->message);
                snprintf(r->message + l, sizeof r->message - l, "; the kill switch could not be put back: %s", again.message);
            }
        }
        return;
    default:
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "SetBoot needs a mode: on, off or never");
    }
}

#define STAGE_HEX 16                     /* do_stage's name: stage- and 8 random bytes */

/* A path below the temp folder, as do_stage names a stage and nothing else: Discard and Commit
 * remove it. */
static int stage_path(const char *stage, char *real, size_t n) {
    size_t l = strlen(TG_PATH_TMP);
    if (strncmp(stage, TG_PATH_TMP, l) || stage[l] != '/' || strncmp(stage + l + 1, "stage-", 6)) return -1;
    const char *hex = stage + l + 7;
    if (strspn(hex, "0123456789abcdef") != STAGE_HEX || hex[STAGE_HEX]) return -1;
    tgc_path(real, n, stage);
    return tgc_is_dir(real) ? 0 : -1;
}

void do_stage(response *r) {
    char tmp[TGC_PATH_MAX], real[TGC_PATH_MAX + 32];
    /* the first user after a boot empties the folder: before anything is written into it */
    if (tgc_tmp_dir(tmp, sizeof tmp) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "temp folder %s: %s", TG_PATH_TMP, strerror(errno));
        return;
    }
    unsigned char b[STAGE_HEX / 2];
    if (getentropy(b, sizeof b) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "no random name: %s", strerror(errno)); return; }
    char name[32] = "stage-";
    for (size_t i = 0; i < sizeof b; i++) snprintf(name + 6 + 2 * i, 3, "%02x", b[i]);
    snprintf(real, sizeof real, "%s/%s", tmp, name);
    if (mkdir(real, 0771) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot create %s: %s", name, strerror(errno)); return; }
    r->which_body = tinkerglass_control_v1_Response_stage_tag;
    snprintf(r->body.stage.path, sizeof r->body.stage.path, "%s/%s", TG_PATH_TMP, name);
}

/* The install receipt: "<ram|vendor> <id> <dir> <previous|->" (install.c) */
static int read_receipt(tinkerglass_control_v1_Committed *cm) {
    char p[TGC_PATH_MAX], line[256], mode[8], prev[96];
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_INSTALL_ID);
    if (tgc_read(p, line, sizeof line) <= 0 ||
        sscanf(line, "%7s %32s %95s %95s", mode, cm->install_id, cm->dir, prev) != 4) return -1;
    snprintf(cm->previous, sizeof cm->previous, "%s", strcmp(prev, "-") ? prev : "");
    return 0;
}

/* What `tgd commit` published, from its own last line: "installed <dir>[ in RAM] (install id <id>,
 * previous <prev>)" on success, "receipt <id> published for <dir> (previous: <prev>), but ..." on
 * exit 3. The receipt file is shared: a second interface's commit can replace it before this one
 * reads it. */
static int commit_identity(const char *line, const char *want_id, tinkerglass_control_v1_Committed *cm) {
    char dir[96], id[33], prev[96];
    if (!strncmp(line, "installed ", 10)) {
        const char *p = strstr(line, "(install id ");
        if (sscanf(line + 10, "%95s", dir) != 1 || !p || sscanf(p, "(install id %32[0-9a-f], previous %95[^)])", id, prev) != 2)
            return -1;
    } else if (!strncmp(line, "receipt ", 8)) {
        if (sscanf(line + 8, "%32[0-9a-f] published for %95s (previous: %95[^)])", id, dir, prev) != 3) return -1;
    } else {
        return -1;
    }
    if (strcmp(id, want_id)) return -1;
    snprintf(cm->install_id, sizeof cm->install_id, "%s", id);
    snprintf(cm->dir, sizeof cm->dir, "%s", dir);
    snprintf(cm->previous, sizeof cm->previous, "%s", strcmp(prev, "none") ? prev : "");
    return 0;
}

/* A stage the host gave up on before Commit: never a stage a commit may be running on (Commit
 * removes its stage itself). */
void do_discard(const tinkerglass_control_v1_Discard *q, response *r) {
    char real[TGC_PATH_MAX];
    if (stage_path(q->stage, real, sizeof real) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Discard needs a stage from NewStage");
        return;
    }
    if (tgc_rm_rf(real) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot remove %s: %s", q->stage, strerror(errno));
        return;
    }
    lg('I', "discarded %s", q->stage);
}

void do_commit(const ctx *c, const tinkerglass_control_v1_Commit *q, response *r) {
    char real[TGC_PATH_MAX], bin[TGC_PATH_MAX + 16], cur[128] = "", before[256] = "", p[TGC_PATH_MAX];
    if (stage_path(q->stage, real, sizeof real) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Commit needs a stage from NewStage");
        return;
    }
    snprintf(bin, sizeof bin, "%s/files/%s", real, TG_FILE_TGD);
    if (chmod(bin, 0755) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "the stage has no %s", TG_FILE_TGD);
        tgc_rm_rf(real);
        return;
    }
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_INSTALL_ID);
    tgc_read(p, before, sizeof before);
    /* this commit's own receipt: another interface's commit cannot replace it unnoticed */
    unsigned char rb[16];
    char want_id[33] = "";
    if (getentropy(rb, sizeof rb) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "no random install id: %s", strerror(errno));
        tgc_rm_rf(real);
        return;
    }
    for (size_t i = 0; i < sizeof rb; i++) snprintf(want_id + 2 * i, 3, "%02x", rb[i]);
    char *argv[8] = { bin, "commit", (char *)q->stage };
    int ai = 3;
    if (q->ram) argv[ai++] = "--ram";
    argv[ai++] = "--id"; argv[ai++] = want_id; argv[ai] = NULL;
    int rc = run_tgd(c, r, argv, 0, 1);
    char now[256] = "";
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_INSTALL_ID);   /* again: the data tree may have moved */
    tgc_read(p, now, sizeof now);
    /* exit 0, or 3 (published, a later step failed): the receipt is this commit's. Its own line
     * names it even when another interface's commit has replaced the shared receipt since. */
    tinkerglass_control_v1_Committed *cm = &r->body.committed;
    int mine = (rc == 0 || rc == 3) &&
               (commit_identity(r->message, want_id, cm) == 0 ||
                (strcmp(now, before) && read_receipt(cm) == 0 && !strcmp(cm->install_id, want_id) &&
                 tgd_current_dir(cur, sizeof cur) == 0 && !strcmp(cur, cm->dir)));
    if (mine) {
        r->which_body = tinkerglass_control_v1_Response_committed_tag;
        tgc_path(p, sizeof p, TG_PATH_BOOT_RC);
        cm->boot_start = !q->ram && tgc_exists(p);
    } else if (rc == 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_FAILED, "the commit reported success but left no receipt for the current version");
    }
    if (tgc_is_dir(real)) tgc_rm_rf(real);   /* tgd removes it after a commit; not after a failed one */
}

static int token_ok(const char *s) { return tgc_valid_token(s, 95); }

void do_settle(const ctx *c, const tinkerglass_control_v1_Settle *q, response *r) {
    char bin[TGC_PATH_MAX];
    if (!token_ok(q->dir) || !token_ok(q->install_id)) { set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Settle needs a dir and an install ID"); return; }
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    char *argv[] = { bin, "settle", (char *)q->dir, (char *)q->install_id, q->arm ? "arm" : "disarm", NULL };
    run_tgd(c, r, argv, 0, 1);
}

/* swapped: by this command (exit 0, or 3: swapped, a later step failed), not by a concurrent
 * commit between the two reads of `current` */
static void rolled(response *r, const char *before, int rc) {
    char cur[128] = "";
    tgd_current_dir(cur, sizeof cur);
    r->which_body = tinkerglass_control_v1_Response_rolled_tag;
    r->body.rolled.swapped = (rc == 0 || rc == 3) && strcmp(cur, before) != 0;
    snprintf(r->body.rolled.current, sizeof r->body.rolled.current, "%s", cur);
}

void do_revert(const ctx *c, const tinkerglass_control_v1_Revert *q, response *r) {
    char bin[TGC_PATH_MAX], cur[128] = "";
    if (!token_ok(q->dir) || !token_ok(q->install_id) || !token_ok(q->previous)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Revert needs a dir, an install ID and the previous version");
        return;
    }
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    if (!g_adb && tgc_session_running()) {
        /* three operands: run_after takes two; the session stops first, so this is done from ADB */
        set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "a revert stops the session this link belongs to: revert over ADB");
        return;
    }
    tgd_current_dir(cur, sizeof cur);
    char *argv[] = { bin, "revert", (char *)q->dir, (char *)q->install_id, (char *)q->previous, NULL };
    rolled(r, cur, run_tgd(c, r, argv, 0, 1));
}

void do_rollback(const ctx *c, response *r) {
    char bin[TGC_PATH_MAX], cur[128] = "";
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    tgd_current_dir(cur, sizeof cur);
    rolled(r, cur, tgd1(c, r, bin, "rollback", NULL, 1));
}

/* Version dirs left on /vendor (busy ones an uninstall kept); with `tgd`, the first that has one. */
static int version_dirs(char *tgd, size_t n) {
    char root[TGC_PATH_MAX], p[TGC_PATH_MAX];
    tgc_path(root, sizeof root, TG_PATH_VENDOR_ROOT);
    DIR *d = opendir(root);
    if (!d) return 0;
    int count = 0;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (e->d_name[0] != 'v' || !tgc_valid_token(e->d_name, 95)) continue;
        snprintf(p, sizeof p, "%s/%s", root, e->d_name);
        if (!tgc_is_dir(p)) continue;
        count++;
        snprintf(p, sizeof p, "%s/%s/%s", root, e->d_name, TG_FILE_TGD);
        if (tgd && !tgd[0] && access(p, X_OK) == 0) snprintf(tgd, n, "%s", p);
    }
    closedir(d);
    return count;
}

/* Copies of a leftover's tgd that hosts up to 0.3.0 put there, and the `tinkerglass-dev` dir of
 * earlier dev tools. */
static void remove_local_tmp(void) {
    char dir[TGC_PATH_MAX], p[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, "/data/local/tmp");
    DIR *d = opendir(dir);
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d)))
        if (!strncmp(e->d_name, "tinkerglass-", 12)) { snprintf(p, sizeof p, "%s/%s", dir, e->d_name); tgc_rm_rf(p); }
    closedir(d);
}

void do_uninstall(const ctx *c, const tinkerglass_control_v1_Uninstall *q, response *r) {
    char bin[TGC_PATH_MAX] = "", copy[TGC_PATH_MAX + 32] = "";
    const char *flag = q->purge ? "--purge" : NULL;
    if (!g_adb && tgc_session_running()) {
        /* its result would come after the link is gone: the host stops first, then uninstalls over ADB */
        set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "an uninstall stops the session this link belongs to: stop it first");
        return;
    }
    if (installed_tgd(bin, sizeof bin) < 0) {
        bin[0] = 0;
        version_dirs(bin, sizeof bin);
        if (!bin[0]) {
            remove_local_tmp();
            set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "nothing installed");
            return;
        }
        /* a version an earlier uninstall kept because it was in use: its tgd, from a copy (a tgd
         * up to 0.3.0 deletes its own running binary, and the open inode keeps /vendor writable) */
        char tmp[TGC_PATH_MAX];
        if (tgc_tmp_dir(tmp, sizeof tmp) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "temp folder: %s", strerror(errno)); return; }
        snprintf(copy, sizeof copy, "%s/tgd-leftover.%d", tmp, (int)getpid());
        if (tgc_copy_file(bin, copy, 0755) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot copy %s: %s", bin, strerror(errno)); return; }
        lg('I', "uninstall with the tgd of %s, kept on /vendor by an earlier uninstall", bin);
        snprintf(bin, sizeof bin, "%s", copy);
    }
    int ram = tgd_is_ram();
    tgd1(c, r, bin, "uninstall", flag, 1);
    if (copy[0]) unlink(copy);
    remove_local_tmp();
    if (r->code != tinkerglass_control_v1_Code_CODE_OK) return;
    r->which_body = tinkerglass_control_v1_Response_uninstalled_tag;
    r->body.uninstalled.left = (uint32_t)version_dirs(NULL, 0);
    r->body.uninstalled.ram = ram;
}

void do_leave_ram(const ctx *c, response *r) {
    char bin[TGC_PATH_MAX];
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    if (!g_adb && tgd_is_ram() && tgc_session_running()) { after_answer(c, r, bin, "leave-ram", "ending the RAM try"); return; }
    tgd1(c, r, bin, "leave-ram", NULL, 0);
}

/* run/switch.req, taken by the running supervisor within its 200 ms tick. */
void do_switch(response *r) {
    char p[TGC_PATH_MAX];
    if (!tgc_session_running()) { set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "no session runs"); return; }
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_SWITCH_REQ);
    if (tgc_write_str(p, "switch\n") < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot ask the session: %s", strerror(errno)); return; }
    for (int t = 0; t < 2000 && tgc_exists(p); t += 50) tgc_sleep_ms(50);
    if (unlink(p) == 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "the running session did not take the switch"); return; }
    lg('I', "the session switches to the installed version");
}

void do_usb(const ctx *c, const tinkerglass_control_v1_Usb *q, response *r) {
    char bin[TGC_PATH_MAX];
    int was = usb_mode_active();
    const char *a = NULL;
    switch (q->action) {
    case tinkerglass_control_v1_UsbAction_USB_ACTION_UNSPECIFIED: break;
    case tinkerglass_control_v1_UsbAction_USB_ACTION_ON: a = "on"; break;
    case tinkerglass_control_v1_UsbAction_USB_ACTION_OFF: a = "off"; break;
    case tinkerglass_control_v1_UsbAction_USB_ACTION_SWITCH: a = "switch"; break;
    default:
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "unknown USB action %d", (int)q->action);
        return;
    }
    if (a) {
        if (need_tgd(r, bin, sizeof bin) < 0) return;
        char *argv[] = { bin, "usb", (char *)a, NULL };
        if (run_tgd(c, r, argv, !strcmp(a, "switch"), 0) != 0) return;
    }
    r->which_body = tinkerglass_control_v1_Response_usb_tag;
    tinkerglass_control_v1_UsbState *u = &r->body.usb;
    u->enabled = usb_mode_enabled();
    u->active = usb_mode_active();
    plat_prop_get("sys.usb.config", u->config, sizeof u->config);
    u->switching = q->action == tinkerglass_control_v1_UsbAction_USB_ACTION_SWITCH && !was;
}

void do_journal(const tinkerglass_control_v1_Journal *q) {
    char t[sizeof q->text];
    snprintf(t, sizeof t, "%s", q->text);
    for (char *x = t; *x; x++) if (*x == '\n' || *x == '\r') *x = ' ';
    tgc_log('I', "journal", "%s", t);
}
