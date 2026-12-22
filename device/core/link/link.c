// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * core.link — serves the control protocol of contract/tinkerglass-control.proto
 * (docs/architecture.md, "Control link"): on the two identical link interfaces of the tinkerglass
 * USB mode ("link 0" and "link 1", the session's connections), or to one client on an abstract
 * Unix socket (the host's own server, over ADB).
 *
 *   tinkerglass_link <version dir>     started by tgd with every session (like the hub)
 *   tinkerglass_link --socket <name>   started by a host over ADB, from its own bundle (in the
 *                                      temp folder): the same frames and requests, for whatever
 *                                      version is installed (or none), to the one client that
 *                                      connects to @<name> (adb forward); prints "listening <name>"
 *                                      once it may; ends with that client, when nobody connects
 *                                      in time, or when stdin (the host's ADB shell) closes
 *
 * Why its own process: tgd stays small (it is the safety-critical part), tg-usbd only holds
 * the interfaces' ep0 and outlives sessions (restarting it unbinds USB, and it keeps the binary
 * of the boot until the next boot), and the requests need a session anyway (Launch goes through
 * core.menu in the UI). A crash here closes the two control interfaces and nothing else; tgd
 * restarts it.
 *
 * Requests: launch, status (with tgd's), settings (through the writer every client shares,
 * tgc_cfg_*), files (read anything readable here; write anywhere but /system and /vendor, whole
 * files only: next to it, then renamed), disk usage, UI reload, reboot or power-off, and every
 * change a host makes: install (a stage in the temp folder, commit, settle, revert), start, stop,
 * boot start, rollback, uninstall, the USB mode, and developer tools. Changes run `tgd <command>` (tgd stays
 * the only writer of /vendor and boot start): the installed version's tgd, the stage's for a
 * commit; its line is the answer's message, its log lines are Progress events while it runs.
 * Events: a subscriber hears when the session's state or a mod's settings changed, and gets the
 * log's new lines (an event thread per interface looks twice a second). Streams: a client's byte
 * streams to a mod that listens on run/<mod>/stream.sock (tg_stream.h), on channels 1-255 of its
 * connection.
 *
 * Each interface (and the --socket client) is a connection of its own. Per connection: a reader
 * (opens the two endpoint files, ep1 host to goggles and ep2 goggles to host, tg-usbd holds ep0;
 * reads one frame per transfer; reopens after an error) hands control messages to a worker and
 * stream bytes to their mod's socket, so a stream never waits on a request. The worker answers
 * the requests in order; only a ShellExec runs in a thread of its own and answers when its command
 * ends (clients match answers by id), so a long command holds up nothing else. One pump thread
 * per open stream reads what the mod sends. One writer thread owns the endpoint: senders queue a
 * stack frame around their own buffer and wait, so frames stay whole without a lock held across
 * a write (stream frames go before control frames: conn.c), and stopping the connection
 * interrupts the writer and drops what was queued. Launch leaves core.menu a launch request (tg_request.h; the path of a menu tap) and
 * waits for the app to report ready (`ready` with its pid in its run dir).
 *
 * --socket runs in the ADB shell's domain (su), the interfaces in the session's (dji_services): the
 * same code, other permissions. --socket first makes SELinux permissive (it refuses to serve when
 * that does not take: nothing of ours works under enforcing from the ADB shell). Not stdin and stdout: Windows' adb.exe translates them as text
 * (0x1a ends its stdin, LF becomes CRLF); a forwarded socket carries bytes as they are.
 *
 * Files: this one has main, the request dispatch and the plain requests (launch, status,
 * settings, files); conn.c the framing, the writer queue and one connection; streams.c, shell.c,
 * changes.c (the requests that run tgd) and events.c the rest; link_internal.h what they share.
 *
 * Host test builds (-DTG_HOST) put every device path under $TG_ROOT (tgc_path).
 */
#include "link_internal.h"

#define MAX_ENTRIES 32
#define MAX_ARGS_TOTAL 12

static char g_version_dir[TGC_PATH_MAX];  /* the session's; "" with --socket: what `current` names */
int g_adb;                                /* --socket: a host's server over ADB */
volatile sig_atomic_t g_term;
static pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_launch_mu = PTHREAD_MUTEX_INITIALIZER;
static iface g_if[NIF];

void lg(char level, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    pthread_mutex_lock(&g_log_mu);
    tgc_vlog(level, "link", fmt, ap);
    pthread_mutex_unlock(&g_log_mu);
    va_end(ap);
}

static volatile sig_atomic_t g_client = -1;   /* --socket: the client's socket */

/* Any thread may take the signal (adbd's SIGHUP is blocked in few): shutting the client's socket
 * down (async-signal-safe) wakes the reader wherever it waits. */
static void on_term(int sig) {
    (void)sig;
    g_term = 1;
    int c = g_client;
    if (c >= 0) shutdown(c, SHUT_RDWR);
}
static void on_wake(int sig) { (void)sig; }

void set_msg(response *r, int code, const char *fmt, ...) {
    r->code = (tinkerglass_control_v1_Code)code;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(r->message, sizeof r->message, fmt, ap);
    va_end(ap);
}

/* ---- apps: the menu file, processes, ready markers -------------------------------------- */

typedef struct entry {
    char id[64], mod[64], label[48];
    char run[TGC_PATH_MAX];              /* the program's real path */
} entry;

/* The version's directory: the session's, or with --socket the one `current` names now (an install may
 * change it while a host is connected). 0, or -1 when nothing is installed. */
static int version_dir(char *out, size_t n) {
    if (g_version_dir[0]) { snprintf(out, n, "%s", g_version_dir); return 0; }
    return tgd_version_path(out, n);
}

/* App entries of the running version's menu file (the format core.menu reads:
 * <id>\t<priority>\t<label>\t<subtitle>\t<icon>\t<run>\t<args>). */
static int load_entries(entry *e, int max) {
    char path[TGC_PATH_MAX], dir[TGC_PATH_MAX];
    if (version_dir(dir, sizeof dir) < 0) return 0;
    snprintf(path, sizeof path, "%s/%s", dir, TG_FILE_MENU);
    FILE *f = fopen(path, "re");
    if (!f) return 0;
    char line[1024];
    int n = 0;
    while (n < max && fgets(line, sizeof line, f)) {
        line[strcspn(line, "\r\n")] = 0;
        char *field[7], *p = line;
        int nf = 0;
        while (nf < 7 && (field[nf] = strsep(&p, "\t"))) nf++;
        if (nf < 7 || !field[0][0] || !field[5][0] || strstr(field[5], "..")) continue;
        entry *x = &e[n++];
        snprintf(x->id, sizeof x->id, "%s", field[0]);
        snprintf(x->mod, sizeof x->mod, "%s", field[0]);
        char *dot = strrchr(x->mod, '.');          /* mod id: the entry id before its last '.' */
        if (dot) *dot = 0;
        snprintf(x->label, sizeof x->label, "%s", field[2]);
        snprintf(x->run, sizeof x->run, "%s/%s", dir, field[5]);
    }
    fclose(f);
    return n;
}

static const entry *find_entry(const entry *e, int n, const char *name) {
    for (int i = 0; i < n; i++) if (!strcmp(e[i].id, name)) return &e[i];
    for (int i = 0; i < n; i++) if (!strcmp(e[i].mod, name)) return &e[i];
    return NULL;
}

/* Is pid running the program `run`? (/proc/<pid>/exe, as tgd's stop_apps; a zombie has none) */
static int runs(pid_t pid, const char *run) {
    if (pid <= 0) return 0;
    char p[64], exe[TGC_PATH_MAX];
    snprintf(p, sizeof p, "/proc/%d/exe", (int)pid);
    ssize_t k = readlink(p, exe, sizeof exe - 1);
    if (k <= 0) return 0;
    exe[k] = 0;
    return !strcmp(exe, run);
}

/* The parent of pid (field 4 of /proc/<pid>/stat, after the command that may hold spaces and parentheses); 0 if unknown. */
static pid_t parent_of(pid_t pid) {
    char p[64], b[512];
    snprintf(p, sizeof p, "/proc/%d/stat", (int)pid);
    FILE *f = fopen(p, "re");
    size_t n = f ? fread(b, 1, sizeof b - 1, f) : 0;
    if (f) fclose(f);
    b[n] = 0;
    const char *rp = strrchr(b, ')');
    int ppid = 0;
    return rp && sscanf(rp + 1, " %*c %d", &ppid) == 1 ? (pid_t)ppid : 0;
}

/* A process running `run`, other than `skip`; 0 if none. A process whose parent runs the same program is one of its
 * workers (Screen Cast's network sessions), not the app a launch started or replaced. */
static pid_t find_pid(const char *run, pid_t skip) {
    DIR *d = opendir("/proc");
    if (!d) return 0;
    pid_t found = 0;
    struct dirent *de;
    while (!found && (de = readdir(d))) {
        if (de->d_name[0] < '1' || de->d_name[0] > '9') continue;
        pid_t pid = (pid_t)atoi(de->d_name);
        if (pid != skip && runs(pid, run) && !runs(parent_of(pid), run)) found = pid;
    }
    closedir(d);
    return found;
}

/* find_pid for every entry in one /proc pass: status has up to MAX_ENTRIES apps and each pass
 * reads every process's link; one pass instead of one per app keeps status round trips short. */
static void find_pids(const entry *e, int n, pid_t *pids) {
    for (int i = 0; i < n; i++) pids[i] = 0;
    if (n <= 0) return;                  /* nothing installed: no /proc pass */
    DIR *d = opendir("/proc");
    if (!d) return;
    struct dirent *de;
    while ((de = readdir(d))) {
        if (de->d_name[0] < '1' || de->d_name[0] > '9') continue;
        pid_t pid = (pid_t)atoi(de->d_name);
        char p[64], exe[TGC_PATH_MAX];
        snprintf(p, sizeof p, "/proc/%d/exe", (int)pid);
        ssize_t k = readlink(p, exe, sizeof exe - 1);
        if (k <= 0) continue;
        exe[k] = 0;
        for (int i = 0; i < n; i++) {
            if (pids[i] || strcmp(exe, e[i].run)) continue;
            if (runs(parent_of(pid), exe)) continue;
            pids[i] = pid;
        }
    }
    closedir(d);
}

/* The pid in run/<mod>/ready (an app writes it once it serves its clients), 0 if none. */
static pid_t ready_pid(const char *mod) {
    char dir[TGC_PATH_MAX], p[TGC_PATH_MAX], b[32];
    tgc_join(dir, sizeof dir, TG_PATH_RUN, mod);
    snprintf(p, sizeof p, "%s/%s", dir, TG_FILE_APP_READY);
    if (tgc_read(p, b, sizeof b) <= 0) return 0;
    return (pid_t)atoi(b);
}

/* ---- requests ------------------------------------------------------------------------------ */

static int valid_arg(const char *a) {
    if (!*a) return 0;
    for (const unsigned char *c = (const unsigned char *)a; *c; c++)
        if (*c <= ' ' || *c == 0x7f) return 0;
    return 1;
}

static void do_launch(const tinkerglass_control_v1_Launch *l, response *r) {
    if (!tgc_valid_token(l->entry, sizeof l->entry - 1)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Launch needs an entry id");
        return;
    }
    if (l->args_count > MAX_ARGS_TOTAL) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "at most %d arguments", MAX_ARGS_TOTAL);
        return;
    }
    char args[900];
    int alen = 0;
    args[0] = 0;
    for (pb_size_t i = 0; i < l->args_count; i++) {
        if (!valid_arg(l->args[i])) {
            set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "argument %u is empty or has whitespace", (unsigned)i + 1);
            return;
        }
        alen += snprintf(args + alen, sizeof args - (size_t)alen, " %s", l->args[i]);
    }

    pthread_mutex_lock(&g_launch_mu);
    static entry e[MAX_ENTRIES];         /* only under g_launch_mu */
    int n = load_entries(e, MAX_ENTRIES);
    const entry *x = find_entry(e, n, l->entry);
    char vdir[TGC_PATH_MAX];
    if (!x) {
        if (version_dir(vdir, sizeof vdir) < 0)
            set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "tinkerglass is not installed");
        else
            set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED,
                    "no app \"%s\" in the installed tinkerglass version (is its mod installed?)", l->entry);
        goto out;
    }
    char line[1000];
    int len = snprintf(line, sizeof line, "%s%s\n", x->id, args);
    if (len >= 511) {                    /* core.menu reads one line of up to 511 bytes */
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "the arguments are too long");
        goto out;
    }
    pid_t old = find_pid(x->run, 0);
    if (old && !l->replace) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_ALREADY_RUNNING, "%s is already running (pid %d)", x->id, (int)old);
        r->which_body = tinkerglass_control_v1_Response_launch_tag;
        r->body.launch.pid = (uint32_t)old;
        r->body.launch.ready = ready_pid(x->mod) == old;
        goto out;
    }

    char prefix[TGC_PATH_MAX], req[TG_REQUEST_PATH];
    tgc_join(prefix, sizeof prefix, TG_PATH_RUN, TG_FILE_LAUNCH);
    if (tg_request_put(prefix, "link", line, (size_t)len, req, sizeof req) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "cannot write the launch request (%s): is the modded UI running?",
                strerror(errno));
        goto out;
    }
    lg('I', "launch %s%s (%u argument%s)%s", x->id, old ? " over a running one" : "", (unsigned)l->args_count,
       l->args_count == 1 ? "" : "s", l->ready_timeout_ms ? ", waiting for ready" : "");
    int64_t t0 = tgc_mono_ms();
    while (tgc_exists(req) && tgc_mono_ms() - t0 < TG_LIMIT_LINK_LAUNCH_TAKE_MS && !g_term) tgc_sleep_ms(25);
    if (unlink(req) == 0) {             /* still ours, untaken: withdrawn */
        set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI,
                "the goggles' menu did not take the request: is the modded UI running (start the mods)?");
        goto out;
    }

    uint32_t wait = l->ready_timeout_ms > TG_LIMIT_LINK_READY_MAX_MS ? TG_LIMIT_LINK_READY_MAX_MS : l->ready_timeout_ms;
    int64_t deadline = tgc_mono_ms() + (wait ? wait : 3000);
    pid_t seen = 0;
    for (;;) {
        pid_t skip = runs(old, x->run) ? old : 0;   /* the old one, while it is still taking its leave */
        pid_t p = find_pid(x->run, skip);
        if (p) seen = p;
        pid_t rp = ready_pid(x->mod);
        if (rp > 0 && rp != old && runs(rp, x->run)) {
            r->which_body = tinkerglass_control_v1_Response_launch_tag;
            r->body.launch.pid = (uint32_t)rp;
            r->body.launch.ready = true;
            lg('I', "%s ready (pid %d) after %lld ms", x->id, (int)rp, (long long)(tgc_mono_ms() - t0));
            goto out;
        }
        if (!wait && p) {
            r->which_body = tinkerglass_control_v1_Response_launch_tag;
            r->body.launch.pid = (uint32_t)p;
            goto out;
        }
        if (seen && !p && !runs(seen, x->run)) {
            set_msg(r, tinkerglass_control_v1_Code_CODE_FAILED, "%s exited during its start (its log is in run/%s/)",
                    x->id, x->mod);
            lg('W', "%s", r->message);
            goto out;
        }
        if (tgc_mono_ms() >= deadline || g_term) break;
        tgc_sleep_ms(25);
    }
    if (seen) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_TIMEOUT, "%s started (pid %d) but was not ready after %u ms",
                x->id, (int)seen, (unsigned)wait);
        r->which_body = tinkerglass_control_v1_Response_launch_tag;
        r->body.launch.pid = (uint32_t)seen;
    } else {
        set_msg(r, tinkerglass_control_v1_Code_CODE_FAILED, "%s did not start", x->id);
    }
    lg('W', "%s", r->message);
out:
    pthread_mutex_unlock(&g_launch_mu);
}

static void do_status(response *r) {
    r->which_body = tinkerglass_control_v1_Response_status_tag;
    tinkerglass_control_v1_Status *s = &r->body.status;
    snprintf(s->version, sizeof s->version, "%s", TG_BUILD_VERSION);
    s->now_ms = tgc_now_ms();
    tgd_status_fill(&s->tgd_status);     /* the same as `tgd status` (tgd's state.c) */
    s->has_tgd_status = true;
    /* this program is the host's, not the installed version's: tgd's build is the installed one */
    if (g_adb) snprintf(s->tgd_status.tgd, sizeof s->tgd_status.tgd, "%s", s->tgd_status.version);
    pthread_mutex_lock(&g_launch_mu);
    static entry e[MAX_ENTRIES];         /* only under g_launch_mu */
    static pid_t pids[MAX_ENTRIES];      /* only under g_launch_mu */
    int n = load_entries(e, MAX_ENTRIES);
    find_pids(e, n, pids);
    for (int i = 0; i < n && s->apps_count < sizeof s->apps / sizeof s->apps[0]; i++) {
        tinkerglass_control_v1_App *a = &s->apps[s->apps_count++];
        snprintf(a->entry, sizeof a->entry, "%s", e[i].id);
        snprintf(a->label, sizeof a->label, "%s", e[i].label);
        pid_t pid = pids[i];
        a->pid = (uint32_t)pid;
        a->ready = pid && ready_pid(e[i].mod) == pid;
    }
    pthread_mutex_unlock(&g_launch_mu);
}

/* ---- settings ------------------------------------------------------------------------------ */

/* A mod without settings: none in the installed version, or no version installed */
static void no_settings(response *r, const char *mod) {
    char dir[TGC_PATH_MAX];
    if (version_dir(dir, sizeof dir) < 0) set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "tinkerglass is not installed");
    else set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "%s has no settings in the installed version", mod);
}

static int fill_mod(tinkerglass_control_v1_ModConfig *mc, const char *mod) {
    static __thread tgc_cfg_field f[32];
    int n = tgc_cfg_fields(mod, f, 32);
    if (n <= 0) return n;
    snprintf(mc->mod, sizeof mc->mod, "%s", mod);
    for (int i = 0; i < n && mc->values_count < sizeof mc->values / sizeof mc->values[0]; i++) {
        tinkerglass_control_v1_Setting *s = &mc->values[mc->values_count++];
        snprintf(s->key, sizeof s->key, "%s", f[i].key);
        if (tgc_cfg_get(mod, f[i].key, s->value, sizeof s->value) < 0) s->value[0] = 0;
    }
    return n;
}

static void do_get_config(const tinkerglass_control_v1_GetConfig *q, response *r) {
    r->which_body = tinkerglass_control_v1_Response_config_tag;
    tinkerglass_control_v1_Config *c = &r->body.config;
    if (q->mod[0]) {
        if (fill_mod(&c->mods[0], q->mod) <= 0) {
            r->which_body = 0;
            no_settings(r, q->mod);
            return;
        }
        c->mods_count = 1;
        return;
    }
    char mods[2048];
    tgc_cfg_mods(mods, sizeof mods);
    char *save = NULL;
    for (char *m = strtok_r(mods, "\n", &save); m; m = strtok_r(NULL, "\n", &save)) {
        if (c->mods_count >= sizeof c->mods / sizeof c->mods[0]) break;
        if (fill_mod(&c->mods[c->mods_count], m) > 0) c->mods_count++;
    }
}

/* nanopb.options sizes ModManifest.manifest as the limit, one byte to tell a longer file, and the NUL */
_Static_assert(sizeof(((tinkerglass_control_v1_ModManifest *)0)->manifest) == TG_LIMIT_MOD_MANIFEST_MAX + 2,
               "ModManifest.manifest max_size must be limits.mod_manifest_max + 2");

static void do_get_manifest(const tinkerglass_control_v1_GetManifest *q, response *r) {
    char dir[TGC_PATH_MAX], path[TGC_PATH_MAX];
    if (version_dir(dir, sizeof dir) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "tinkerglass is not installed");
        return;
    }
    if (!tgc_valid_token(q->mod, sizeof q->mod - 1)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "GetManifest needs a mod id");
        return;
    }
    tinkerglass_control_v1_ModManifest *m = &r->body.manifest;
    snprintf(path, sizeof path, "%s/%s/%s.json", dir, TG_FILE_MANIFESTS, q->mod);
    long n = tgc_read(path, m->manifest, sizeof m->manifest);
    if (n < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND,
                "%s is not in the installed version, or that version has no manifests yet: reinstall", q->mod);
        return;
    }
    if (n > TG_LIMIT_MOD_MANIFEST_MAX) {
        m->manifest[0] = 0;
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "the installed mod.json of %s is longer than %d bytes", q->mod,
                TG_LIMIT_MOD_MANIFEST_MAX);
        return;
    }
    r->which_body = tinkerglass_control_v1_Response_manifest_tag;
    snprintf(m->mod, sizeof m->mod, "%s", q->mod);
}

/* The session reloads its UI (run/reload.req); -1 with ESRCH when none runs (--socket). */
static int request_reload(void) {
    char p[TGC_PATH_MAX];
    if (!tgc_session_running()) { errno = ESRCH; return -1; }
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_RELOAD_REQ);
    return tgc_write_str(p, "link\n");
}

static void do_set_config(const tinkerglass_control_v1_SetConfig *q, response *r) {
    if (!tgc_valid_token(q->mod, sizeof q->mod - 1) || !q->values_count) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "SetConfig needs a mod and at least one setting");
        return;
    }
    const char *keys[32], *vals[32];
    pb_size_t n = q->values_count > 32 ? 32 : q->values_count;
    for (pb_size_t i = 0; i < n; i++) { keys[i] = q->values[i].key; vals[i] = q->values[i].value; }
    int reload = 0;
    char bad[TGC_CFG_KEY];
    if (tgc_cfg_set(q->mod, (int)n, keys, vals, &reload, bad, sizeof bad) < 0) {
        if (bad[0]) set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "%s has no setting \"%s\"", q->mod, bad);
        else set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot save the settings of %s: %s", q->mod, strerror(errno));
        return;
    }
    r->which_body = tinkerglass_control_v1_Response_config_set_tag;
    tinkerglass_control_v1_ConfigSet *cs = &r->body.config_set;
    for (pb_size_t i = 0; i < n; i++) {
        tinkerglass_control_v1_Setting *s = &cs->values[cs->values_count++];
        snprintf(s->key, sizeof s->key, "%s", keys[i]);
        if (tgc_cfg_get(q->mod, keys[i], s->value, sizeof s->value) < 0) s->value[0] = 0;
    }
    cs->reload_needed = reload;
    if (reload && q->apply) cs->reloading = request_reload() == 0;
    lg('I', "settings of %s changed (%u key%s)%s", q->mod, (unsigned)n, n == 1 ? "" : "s",
       cs->reloading ? ", reloading the UI" : reload ? ", a UI reload is needed" : "");
}

static void do_reload(response *r) {
    if (request_reload() < 0) {
        if (errno == ESRCH) set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "no session runs: start the mods");
        else set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot request the reload: %s", strerror(errno));
        return;
    }
    lg('I', "UI reload requested");
}

/* The session does it (run/power.req, as `tgd power` writes it): it stops this link on the way,
 * so the request is written here, under another name, and published once this answer is out
 * (run_after): a request that cannot be written is answered CODE_IO, not OK. One at a time, as
 * the links share the prepared file: another one meanwhile is answered CODE_BUSY. */
static pthread_mutex_t g_power_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_power_pending;

void power_publish(const iface *f) {
    char from[TGC_PATH_MAX], to[TGC_PATH_MAX];
    tgc_join(from, sizeof from, TG_PATH_RUN, TG_FILE_POWER_REQ ".link");
    tgc_join(to, sizeof to, TG_PATH_RUN, TG_FILE_POWER_REQ);
    pthread_mutex_lock(&g_power_mu);
    if (rename(from, to) < 0) lg('W', "%s: cannot publish the power request: %s", f->name, strerror(errno));
    else lg('I', "power request published");
    g_power_pending = 0;
    pthread_mutex_unlock(&g_power_mu);
}

static void do_power(iface *f, const tinkerglass_control_v1_Power *q, response *r) {
    int off = q->action == tinkerglass_control_v1_PowerAction_POWER_ACTION_OFF;
    if (!off && q->action != tinkerglass_control_v1_PowerAction_POWER_ACTION_REBOOT) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Power needs an action: reboot or off");
        return;
    }
    if (!tgc_session_running()) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI,
                "no session runs: the session %s the goggles, so the mods have to be running",
                off ? "switches off" : "reboots");
        return;
    }
    pthread_mutex_lock(&g_power_mu);
    if (g_power_pending) {
        pthread_mutex_unlock(&g_power_mu);
        set_msg(r, tinkerglass_control_v1_Code_CODE_BUSY, "another power request is on its way");
        return;
    }
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_POWER_REQ ".link");
    if (tgc_write_str(p, off ? "off\n" : "reboot\n") < 0) {
        int e = errno;
        pthread_mutex_unlock(&g_power_mu);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot write the power request: %s", strerror(e));
        unlink(p);
        return;
    }
    g_power_pending = 1;
    pthread_mutex_unlock(&g_power_mu);
    f->after_power = 1;
}

/* ---- files --------------------------------------------------------------------------------- */

#define FILE_CHUNK 12288

static int below(const char *path, const char *dir) {
    size_t l = strlen(dir);
    return !strncmp(path, dir, l) && (path[l] == '/' || !path[l]);
}

/* an absolute path without empty, "." or ".." parts: "//system/x" is /system/x to the kernel,
 * but not to below() */
int clean_path(const char *p) {
    if (p[0] != '/') return 0;
    if (!p[1]) return 1;
    for (const char *s = p + 1;;) {
        size_t l = strcspn(s, "/");
        if (!l || (l == 1 && s[0] == '.') || (l == 2 && s[0] == '.' && s[1] == '.')) return 0;
        if (!s[l]) return 1;
        s += l + 1;
    }
}

static void do_read_file(const tinkerglass_control_v1_ReadFile *q, response *r) {
    if (!clean_path(q->path)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "ReadFile needs an absolute path without empty, . or .. parts");
        return;
    }
    char real[TGC_PATH_MAX];
    if (below(q->path, "/proc")) snprintf(real, sizeof real, "%s", q->path);   /* host tests: the real one */
    else tgc_path(real, sizeof real, q->path);
    r->which_body = tinkerglass_control_v1_Response_file_tag;
    tinkerglass_control_v1_FileData *d = &r->body.file;
    int fd = open(real, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        if (errno == ENOENT) return;             /* exists = false */
        r->which_body = 0;
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot read %s: %s", q->path, strerror(errno));
        return;
    }
    struct stat st;
    fstat(fd, &st);
    d->exists = true;
    /* /proc and /sys files report size 0 (the answer names the end of this piece instead) */
    long long size = S_ISREG(st.st_mode) ? (long long)st.st_size : 0;
    long long off = q->offset < 0 ? size + q->offset : q->offset;
    if (off < 0) off = 0;
    uint32_t want = q->length && q->length < FILE_CHUNK ? q->length : FILE_CHUNK;
    /* a /proc file gives at most a page per read: fill the piece, so only the end is short */
    ssize_t got = 0, k;
    while ((size_t)got < want && (k = pread(fd, d->data.bytes + got, want - (size_t)got, (off_t)(off + got))) != 0) {
        if (k < 0) { if (errno == EINTR) continue; got = -1; break; }
        got += k;
    }
    close(fd);
    if (got < 0) {
        r->which_body = 0;
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot read %s: %s", q->path, strerror(errno));
        return;
    }
    d->data.size = (pb_size_t)got;
    d->offset = (uint64_t)off;
    d->size = (uint64_t)(size ? size : off + got);
}

static void do_write_file(const tinkerglass_control_v1_WriteFile *q, response *r) {
    if (!clean_path(q->path) || q->path[1] == 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "WriteFile needs an absolute path without empty, . or .. parts");
        return;
    }
    if (below(q->path, "/system") || below(q->path, "/vendor")) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_DENIED,
                "%s is below /system or /vendor: those change only through an install", q->path);
        return;
    }
    char real[TGC_PATH_MAX], part[TGC_PATH_MAX + 8], dir[TGC_PATH_MAX];
    tgc_path(real, sizeof real, q->path);
    if (q->remove) {
        if (unlink(real) < 0 && errno != ENOENT) {
            set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot delete %s: %s", q->path, strerror(errno));
            return;
        }
        r->which_body = tinkerglass_control_v1_Response_written_tag;
        lg('I', "deleted %s", q->path);
        return;
    }
    snprintf(part, sizeof part, "%s.part", real);
    snprintf(dir, sizeof dir, "%s", real);
    char *slash = strrchr(dir, '/');
    if (slash && slash != dir) { slash[1] = 0; tgc_mkdirs(dir, 0755); }
    int fd = open(part, O_WRONLY | O_CREAT | O_CLOEXEC | (q->offset == 0 ? O_TRUNC : 0), 0644);
    if (fd < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot write %s: %s", q->path, strerror(errno));
        return;
    }
    struct stat st;
    fstat(fd, &st);
    if ((uint64_t)st.st_size != q->offset) {
        close(fd);
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "%s: the next piece starts at %lld, not %llu (start again at 0)",
                q->path, (long long)st.st_size, (unsigned long long)q->offset);
        return;
    }
    if (q->data.size && pwrite(fd, q->data.bytes, q->data.size, (off_t)q->offset) != (ssize_t)q->data.size) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot write %s: %s", q->path, strerror(errno));
        close(fd);
        return;
    }
    fchmod(fd, 0644);
    int rc = q->last ? fsync(fd) : 0;
    close(fd);
    uint64_t size = q->offset + q->data.size;
    if (q->last && (rc < 0 || rename(part, real) < 0)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot complete %s: %s", q->path, strerror(errno));
        unlink(part);
        return;
    }
    if (q->last && !below(q->path, TG_PATH_TMP)) lg('I', "wrote %s (%llu bytes)", q->path, (unsigned long long)size);
    r->which_body = tinkerglass_control_v1_Response_written_tag;
    r->body.written.size = size;
}

/* The mounted block devices (statvfs of each mount point); host tests give their own mount list */
static void do_disk_usage(response *r) {
    r->which_body = tinkerglass_control_v1_Response_disk_usage_tag;
    tinkerglass_control_v1_DiskUsage *du = &r->body.disk_usage;
    char mounts[TGC_PATH_MAX];
    FILE *f = fopen(tgc_path(mounts, sizeof mounts, "/proc/mounts"), "re");
    if (!f) return;
    char line[512];
    while (fgets(line, sizeof line, f) && du->mounts_count < sizeof du->mounts / sizeof du->mounts[0]) {
        char dev[256], mnt[256];
        if (sscanf(line, "%255s %255s", dev, mnt) != 2 || strncmp(dev, "/dev/", 5)) continue;
        struct statvfs v;
        if (statvfs(mnt, &v) < 0 || !v.f_blocks) continue;
        unsigned long long fr = v.f_frsize ? v.f_frsize : v.f_bsize;
        unsigned long long total = v.f_blocks * fr / 1024, avail = v.f_bavail * fr / 1024,
                           used = (v.f_blocks - v.f_bfree) * fr / 1024;
        tinkerglass_control_v1_Mount *m = &du->mounts[du->mounts_count++];
        snprintf(m->device, sizeof m->device, "%s", dev);
        snprintf(m->path, sizeof m->path, "%s", mnt);
        m->total_kb = total;
        m->used_kb = used;
        m->avail_kb = avail;
    }
    fclose(f);
}

/* 1: answered later, by the request's own thread (ShellExec) */
int handle_request(iface *f, const tinkerglass_control_v1_Request *q, response *r) {
    r->id = q->id;
    if (g_adb) tgc_legacy_data();     /* an install of 0.3.0 or older keeps its data elsewhere */
    ctx c = { f, q->id };
    switch (q->which_body) {
    case tinkerglass_control_v1_Request_launch_tag: do_launch(&q->body.launch, r); break;
    case tinkerglass_control_v1_Request_status_tag: do_status(r); break;
    case tinkerglass_control_v1_Request_get_config_tag: do_get_config(&q->body.get_config, r); break;
    case tinkerglass_control_v1_Request_set_config_tag: do_set_config(&q->body.set_config, r); break;
    case tinkerglass_control_v1_Request_read_file_tag: do_read_file(&q->body.read_file, r); break;
    case tinkerglass_control_v1_Request_write_file_tag: do_write_file(&q->body.write_file, r); break;
    case tinkerglass_control_v1_Request_disk_usage_tag: do_disk_usage(r); break;
    case tinkerglass_control_v1_Request_reload_tag: do_reload(r); break;
    case tinkerglass_control_v1_Request_get_manifest_tag: do_get_manifest(&q->body.get_manifest, r); break;
    case tinkerglass_control_v1_Request_power_tag: do_power(f, &q->body.power, r); break;
    case tinkerglass_control_v1_Request_start_tag: do_start(&c, r); break;
    case tinkerglass_control_v1_Request_stop_tag: do_stop(&c, r); break;
    case tinkerglass_control_v1_Request_boot_tag: do_boot(&c, &q->body.boot, r); break;
    case tinkerglass_control_v1_Request_stage_tag: do_stage(r); break;
    case tinkerglass_control_v1_Request_commit_tag: do_commit(&c, &q->body.commit, r); break;
    case tinkerglass_control_v1_Request_discard_tag: do_discard(&q->body.discard, r); break;
    case tinkerglass_control_v1_Request_settle_tag: do_settle(&c, &q->body.settle, r); break;
    case tinkerglass_control_v1_Request_revert_tag: do_revert(&c, &q->body.revert, r); break;
    case tinkerglass_control_v1_Request_rollback_tag: do_rollback(&c, r); break;
    case tinkerglass_control_v1_Request_uninstall_tag: do_uninstall(&c, &q->body.uninstall, r); break;
    case tinkerglass_control_v1_Request_leave_ram_tag: do_leave_ram(&c, r); break;
    case tinkerglass_control_v1_Request_switch_version_tag: do_switch(r); break;
    case tinkerglass_control_v1_Request_usb_tag: do_usb(&c, &q->body.usb, r); break;
    case tinkerglass_control_v1_Request_journal_tag: do_journal(&q->body.journal); break;
    case tinkerglass_control_v1_Request_shell_exec_tag: return do_shell_exec(&c, &q->body.shell_exec, r);
    case tinkerglass_control_v1_Request_shell_open_tag: do_shell_open(f, &q->body.shell_open, r); break;
    case tinkerglass_control_v1_Request_shell_input_tag: do_shell_input(f, &q->body.shell_input, r); break;
    case tinkerglass_control_v1_Request_shell_resize_tag: do_shell_resize(f, &q->body.shell_resize, r); break;
    case tinkerglass_control_v1_Request_shell_close_tag: do_shell_close(f, &q->body.shell_close); break;
    case tinkerglass_control_v1_Request_stream_open_tag: do_stream_open(f, &q->body.stream_open, r); break;
    case tinkerglass_control_v1_Request_stream_close_tag: do_stream_close(f, &q->body.stream_close, r); break;
    default:
        set_msg(r, tinkerglass_control_v1_Code_CODE_UNKNOWN_REQUEST,
                "this tinkerglass version does not know that request (update the mods)");
    }
    return 0;
}

/* ---- main ---------------------------------------------------------------------------------- */

/* The server ends (the session stops, or switches and starts a new server): a client keeps its
 * interface across that and would talk to the next server without knowing that its subscription
 * is gone. A Closing tells it to reconnect. A client that does not read could block the write, so
 * each goes from a thread of its own and the server waits for them at most 300 ms. */
static void *say_closing(void *arg) {
    iface *f = arg;
    tinkerglass_control_v1_Event ev;
    memset(&ev, 0, sizeof ev);
    ev.which_body = tinkerglass_control_v1_Event_closing_tag;
    snprintf(ev.body.closing.reason, sizeof ev.body.closing.reason, "the server stops (the session stops or restarts)");
    send_event(f, &ev);
    atomic_store(&f->greeted, 0);
    return NULL;
}

static void closing_all(void) {
    for (int i = 0; i < NIF; i++) {
        pthread_t t;
        if (!atomic_load(&g_if[i].greeted) || pthread_create(&t, NULL, say_closing, &g_if[i]) != 0) {
            atomic_store(&g_if[i].greeted, 0);
            continue;
        }
        pthread_detach(t);
    }
    for (int t = 0; t < 30; t++) {
        int left = 0;
        for (int i = 0; i < NIF; i++) left += atomic_load(&g_if[i].greeted);
        if (!left) break;
        tgc_sleep_ms(10);
    }
}

static void wake_and_wait(int started) {
    /* wake the threads out of their blocking calls; bounded */
    for (int t = 0; t < 40; t++) {
        int left = 0;
        for (int i = 0; i < NIF; i++) {
            if ((started >> i & 1) && !atomic_load(&g_if[i].done)) { left++; pthread_kill(g_if[i].thread, SIGUSR1); }
            if ((started >> (i + NIF) & 1) && !atomic_load(&g_if[i].ev_done)) { left++; pthread_kill(g_if[i].ev_thread, SIGUSR1); }
        }
        if (!left) break;
        tgc_sleep_ms(50);
    }
}

/* The other builds' server folders in the temp folder (host-<sha16>), not this one's: one copy
 * per host build would pile up until the next boot. A running server whose files go keeps running;
 * its host pushes them again next time. A fresh one may be another host's upload in progress. */
static void remove_other_servers(const char *tmp) {
    char exe[TGC_PATH_MAX], own[TGC_PATH_MAX], p[TGC_PATH_MAX];
    ssize_t k = readlink("/proc/self/exe", exe, sizeof exe - 1);
    exe[k > 0 ? k : 0] = 0;
    char *slash = strrchr(exe, '/');
    snprintf(own, sizeof own, "%.*s", slash ? (int)(slash - exe) : 0, exe);
    DIR *d = opendir(tmp);
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (strncmp(e->d_name, "host-", 5)) continue;
        snprintf(p, sizeof p, "%s/%s", tmp, e->d_name);
        if (!strcmp(p, own) || tgc_tmp_fresh_host(tmp, e->d_name)) continue;
        if (tgc_rm_rf(p) < 0) lg('W', "cannot remove another build's server %s: %s", p, strerror(errno));
    }
    closedir(d);
}

/* An interface's state before its first connection; 0, or -1 without memory for its queue. */
static int iface_init(iface *f, int n, const char *name) {
    *f = (iface){ .n = n, .out = -1, .in = -1, .pty_fd = -1, .pump_slot = -1, .after_gate = -1 };
    snprintf(f->name, sizeof f->name, "%s", name);
    pthread_mutex_init(&f->wmu, NULL);
    pthread_cond_init(&f->wcv, NULL);
    atomic_init(&f->out_stopping, 1);
    atomic_init(&f->writer_dead, 1);
    pthread_mutex_init(&f->pty_mu, NULL);
    pthread_mutex_init(&f->qmu, NULL);
    pthread_cond_init(&f->qcv, NULL);
    pthread_mutex_init(&f->smu, NULL);
    pthread_mutex_init(&f->lmu, NULL);
    for (int i = 0; i < STREAMS_MAX; i++) atomic_init(&f->streams[i].fd, -1);
    f->q = malloc(QUEUE * sizeof *f->q);
    return f->q ? 0 : -1;
}

/* stdin is the host's ADB shell: it ends when the host or its adb goes away. Then so does this
 * server, connected or not (the client's socket is shut down, which ends serve()). */
static void *stdin_watch(void *arg) {
    (void)arg;
    sigset_t s;
    sigfillset(&s);
    pthread_sigmask(SIG_BLOCK, &s, NULL);
    char b[256];
    for (;;) {
        ssize_t r = read(0, b, sizeof b);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
    }
    g_term = 1;
    int c = g_client;
    if (c >= 0) shutdown(c, SHUT_RDWR);
    return NULL;
}

/* The name of an abstract socket: what a host may pass, nothing to escape anywhere. */
static int valid_name(const char *n) {
    size_t l = strlen(n);
    if (!l || l > 64) return 0;
    for (const char *c = n; *c; c++)
        if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '-' || *c == '_' || *c == '.')) return 0;
    return 1;
}

/* One client on the abstract socket @name, in this thread; its events from an event thread, as on
 * an interface. The listening socket closes at the first client: a second one is refused. */
static int serve_socket(const char *name) {
    char tmp[TGC_PATH_MAX];
#ifndef TG_FLAT   /* the flat layout works under enforcing: what needs the session's domain its hosts do elsewhere */
    /* Anything but "permissive" needs the switch: under enforcing the goggles deny the read of
     * /sys/fs/selinux/enforce itself, so a stock boot answers "unknown", not "enforcing". */
    if (selinux_enforcing() != 0) {
        /* the kernel's flag takes a moment to show: wait for it, unless nothing was written */
        int e = 1;
        if (selinux_permissive("link", "adb") == 0)
            for (int t = 0; t < 6000 && (e = selinux_enforcing()) != 0; t += 100) tgc_sleep_ms(100);
        if (e != 0) {
            lg('E', "adb: SELinux stays enforcing; refusing to serve");
            printf("enforcing\n");
            fflush(stdout);
            return 3;
        }
    }
#endif
    if (tgc_tmp_dir(tmp, sizeof tmp) < 0) lg('W', "temp folder %s: %s", TG_PATH_TMP, strerror(errno));
    else remove_other_servers(tmp);
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    size_t l = strlen(name);
    memcpy(a.sun_path + 1, name, l);              /* sun_path[0] = 0: abstract, nothing on disk */
    socklen_t al = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + l);
    int ls = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (ls < 0 || bind(ls, (struct sockaddr *)&a, al) < 0 || listen(ls, 1) < 0) {
        lg('E', "adb: cannot listen on @%s: %s", name, strerror(errno));
        return 1;
    }
    pthread_t watch;
    if (pthread_create(&watch, NULL, stdin_watch, NULL) == 0) pthread_detach(watch);
    printf("listening %s\n", name);
    fflush(stdout);
    struct pollfd pf = { .fd = ls, .events = POLLIN };
    int64_t end = tgc_mono_ms() + TG_LIMIT_LINK_ACCEPT_MS;
    int c = -1;
    while (!g_term && c < 0) {
        int64_t left = end - tgc_mono_ms();
        if (left <= 0) break;
        int r = poll(&pf, 1, left > 200 ? 200 : (int)left);  /* short: g_term from the stdin watch */
        if (r > 0) c = accept4(ls, NULL, NULL, SOCK_CLOEXEC);
        else if (r < 0 && errno != EINTR) break;
    }
    close(ls);
    if (c < 0) {
        lg('W', "adb: %s", g_term ? "the host's shell closed before it connected" : "nobody connected in time");
        return 1;
    }
    g_client = c;
    if (g_term) shutdown(c, SHUT_RDWR);          /* the watch may have looked before g_client was set */
    iface *f = &g_if[0];
    if (iface_init(f, 0, "adb") < 0) {
        lg('E', "adb: no memory");
        return 1;
    }
    f->out = f->in = c;
    f->fifo = 1;
    tgc_legacy_data();                           /* before the event thread's first look, not at the first request */
    int started = pthread_create(&f->ev_thread, NULL, event_thread, f) == 0 ? 1 << NIF : 0;
    atomic_store(&f->done, 1);
    serve(f);
    g_term = 1;
    wake_and_wait(started);
    return 0;
}

int main(int argc, char **argv) {
    g_adb = argc == 3 && !strcmp(argv[1], "--socket") && valid_name(argv[2]);
    if (!g_adb && (argc != 2 || argv[1][0] != '/')) {
        fprintf(stderr, "usage: tinkerglass_link <version dir>     (tgd starts it with the session)\n"
                        "       tinkerglass_link --socket <name>   (a host, over ADB: [A-Za-z0-9._-], at most 64)\n");
        return 2;
    }
    umask(022);                                  /* the ADB shell's is 000 */
    if (!g_adb) snprintf(g_version_dir, sizeof g_version_dir, "%s", argv[1]);
    prctl(PR_SET_PDEATHSIG, SIGTERM);            /* never outlive tgd (or the host's shell) */

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_term;                     /* no SA_RESTART: blocking calls return */
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);                /* adbd's, when the host's adb went away */
    sa.sa_handler = on_wake;
    sigaction(SIGUSR1, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    if (g_adb) _exit(serve_socket(argv[2]));

    char lock[TGC_PATH_MAX];
    tgc_join(lock, sizeof lock, TG_PATH_RUN, TG_FILE_LINK_LOCK);
    int lfd = open(lock, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (lfd >= 0 && flock(lfd, LOCK_EX | LOCK_NB) < 0) {
        lg('E', "another link holds %s; exiting", lock);
        _exit(1);
    }
    lg('I', "started (protocol %d, build %s)", PROTOCOL, TG_BUILD_VERSION);

    int started = 0;
    for (int i = 0; i < NIF; i++) {
        char name[16];
        snprintf(name, sizeof name, "link %d", i);
        if (iface_init(&g_if[i], i, name) < 0 || pthread_create(&g_if[i].thread, NULL, iface_thread, &g_if[i]) != 0) {
            lg('E', "link %d: no thread", i);
            atomic_store(&g_if[i].done, 1);
        } else started |= 1 << i;
        if (pthread_create(&g_if[i].ev_thread, NULL, event_thread, &g_if[i]) != 0) {
            lg('E', "link %d: no event thread", i);
            atomic_store(&g_if[i].ev_done, 1);
        } else started |= 1 << (i + NIF);
    }
    while (!g_term) tgc_sleep_ms(200);
    closing_all();
    wake_and_wait(started);
    lg('I', "stopped");
    _exit(0);
}
