/* SPDX-License-Identifier: AGPL-3.0-or-later */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#include "tg_request.h"
#include "tg_status.h"
#include "tg_ui.h"
#include "tgc.h"

#define MAX_MODS 32
#define MAX_FIELDS TG_LIMIT_SETTINGS_FIELDS   /* the manifest check keeps a mod within it */
#define MAX_OPTS 16
#define MAX_WHEN 4   /* contract/mod.schema.json, config `when` */
#define TXT 64
#define LOG_LINES 64
#define TAIL_BYTES 32768
#define MAX_COMPONENTS 24
#define MAX_ROWS (TG_HOME_SOURCES + 2 + LOG_LINES)

static int split(char *s, char sep, char **out, int max);

typedef struct {
    const char *key, *label, *def, *unit, *opt[MAX_OPTS];
    const char *when_key[MAX_WHEN], *when_values[MAX_WHEN];   /* values: a|b|… */
    char value[TGC_CFG_VALUE], orig[TGC_CFG_VALUE];
    int kind, nopt, min, max, step, live, secret, nwhen;      /* kind TG_ITEM_ROW: a string, set in the web app only */
} field_t;

#define MAX_OPEN TG_LIMIT_MENU_ENTRIES
typedef struct {
    const char *id, *name;
    const char *open_id[MAX_OPEN], *open_label[MAX_OPEN];   /* the menu entries its page starts (plan.ts, "open") */
    int app[MAX_OPEN], napp, nopen;                        /* app: those of them in this install's menu */
    field_t f[MAX_FIELDS];
    int nf;
} modset_t;

static modset_t g_mods[MAX_MODS];
static int g_nmods;

#define MAX_APPS TG_LIMIT_MENU_ENTRIES   /* the menu's mods have no other launch path */
enum { APP_APP, APP_TOGGLE, APP_ACTION };
typedef struct {
    const char *id, *label, *subtitle, *state;
    int kind, on, want, after;   /* after: listed for the next UI (the reload at closing would stop it) */
    int64_t until;
} app_t;
static app_t g_apps[MAX_APPS];
static int g_napps;

typedef struct {
    const char *id, *label, *glyph, *idle, *hint, *footer;
    const char *page_idle, *page_hint;   /* the card on the mod's page (page != 0): its own wording, else idle and hint */
    char path[TGC_PATH_MAX];
    struct stat file;
    int order, card, page, live;
    tg_status st;
} home_t;
static home_t g_home[MAX_MODS];
static int g_nhome;

typedef struct { ino_t ino; off_t offset; } line_id;
typedef struct {
    line_id id;
    int src, level;
    char stamp[25], comp[40];
    const char *msg;
} log_line;

typedef struct {
    const char *label;
    char path[TGC_PATH_MAX], tail[TAIL_BYTES + 2];
    struct stat file;
    off_t start;
    int len, errors, nrecent;
    log_line recent[TG_HOME_ERRORS], last;    /* last: the error furthest down the file (none: msg NULL) */
} source_t;
static source_t g_sources[TG_HOME_SOURCES];
static int g_nsources;

static const uint32_t TONE_DOT[] = { TG_UI_DOT_GREY, TG_UI_DOT_GREEN, TG_UI_DOT_AMBER, TG_UI_DOT_RED, TG_UI_DOT_BLUE };

#define REFRESH_MS 1500
#define PENDING_MS 400
#define WANT_MS 8000
#define NOTE_MS 1500

static char g_str[2 * MAX_ROWS + 16][256];
static size_t g_strn;
static int g_error_total, g_nerr;
static log_line g_errors[TG_HOME_ERRORS];

static const char *strf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static const char *strf(const char *fmt, ...) {
    if (g_strn == sizeof g_str / sizeof g_str[0]) return "";
    char *b = g_str[g_strn++];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(b, sizeof g_str[0], fmt, ap);
    va_end(ap);
    return b;
}

/* Include the preceding delimiter, so a tail starting on a line boundary keeps that line. */
static int read_tail(source_t *s) {
    int fd = tg_status_open(s->path);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) < 0) { close(fd); return -1; }
    off_t start = st.st_size > TAIL_BYTES ? st.st_size - TAIL_BYTES - 1 : 0;
    ssize_t n;
    do n = pread(fd, s->tail, sizeof s->tail - 1, start); while (n < 0 && errno == EINTR);
    close(fd);
    if (n < 0) return -1;
    s->file = st;
    s->start = start;
    s->tail[n] = 0;
    if (start) {
        char *nl = memchr(s->tail, '\n', (size_t)n);
        size_t skip = nl ? (size_t)(nl + 1 - s->tail) : (size_t)n;
        s->start += (off_t)skip;
        n -= (ssize_t)skip;
        memmove(s->tail, s->tail + skip, (size_t)n + 1);
    }
    for (int i = 0; i < n; i++) if (s->tail[i] == '\n') s->tail[i] = 0;
    return (int)n;
}

static int toggle_on(const app_t *a) {
    char p[TGC_PATH_MAX], b[1024];
    tgc_join(p, sizeof p, TG_PATH_RUN, a->state);
    if (tg_status_read(p, b, sizeof b) < 0) return 0;
    tg_status s;
    tg_status_parse(b, &s);
    if (!s.pid) s.pid = strtol(b, NULL, 10);
    return s.pid > 1 && tg_status_writer_alive(&s);
}

static const char *run_name(const char *id) {
    return !strncmp(id, "core.", 5) ? id + 5 : id;
}

static void sort_home(void) {
    for (int i = 1; i < g_nhome; i++)
        for (int j = i; j > 0 && g_home[j - 1].order > g_home[j].order; j--) {
            home_t t = g_home[j];
            g_home[j] = g_home[j - 1];
            g_home[j - 1] = t;
        }
}

static int refresh_home(void) {
    int changed = 0;
    for (int i = 0; i < g_nhome; i++) {
        home_t *h = &g_home[i];
        int updated = tg_status_load(h->path, &h->file, &h->st);
        int live = updated >= 0 && tg_status_writer_alive(&h->st);
        changed |= live != h->live || (live && updated);
        h->live = live;
    }
    return changed;
}

static int home_icon(const home_t *h) {
    int icon = tg_ui_icon_named(h->live && *h->st.glyph ? h->st.glyph : h->glyph);
    return icon ? icon : TG_ICON_SETTINGS;
}

static void source_add(const char *label, const char *mod, const char *file) {
    if (g_nsources >= TG_HOME_SOURCES) return;
    source_t *s = &g_sources[g_nsources++];
    char rel[2 * TXT + 2];
    s->label = label;
    snprintf(rel, sizeof rel, "%s/%s", run_name(mod), file);
    tgc_join(s->path, sizeof s->path, TG_PATH_RUN, rel);
}

#define HOME_DEVICES (MAX_MODS * TG_HOME_PEERS)

typedef struct {
    const char *addr, *name, *what;
    int device, viewer;
} conn_t;

static conn_t g_conn[HOME_DEVICES];
static int g_nconn;

/* every live status's devices and viewers, one row per address */
static void home_conns(void) {
    g_nconn = 0;
    for (int i = 0; i < g_nhome; i++) {
        if (!g_home[i].live) continue;
        for (int k = 0; k < g_home[i].st.npeer; k++) {
            const tg_status_peer *p = &g_home[i].st.peer[k];
            conn_t *c = NULL;
            for (int j = 0; j < g_nconn && !c; j++) if (!strcmp(g_conn[j].addr, p->addr)) c = &g_conn[j];
            if (!c) {
                if (g_nconn >= HOME_DEVICES) continue;
                c = &g_conn[g_nconn++];
                memset(c, 0, sizeof *c);
                c->addr = p->addr;
            }
            if (p->viewer) {
                c->viewer = 1;
                c->what = p->name;
            } else {
                c->device = 1;
                if (*p->name) c->name = p->name;
            }
        }
    }
}

#ifndef TG_BUILD_VERSION
#define TG_BUILD_VERSION "dev"
#endif

static void version_text(char *out, size_t n) { snprintf(out, n, "v%s", TG_BUILD_VERSION); }

static void uptime_text(char *out, size_t n) {
    char p[TGC_PATH_MAX], b[64];
    out[0] = 0;
    if (tgc_read(tgc_path(p, sizeof p, "/proc/uptime"), b, sizeof b) < 0) return;
    long t = (long)atof(b), d = t / 86400, h = (t % 86400) / 3600, m = (t % 3600) / 60;
    if (d) snprintf(out, n, "Up %ldd %ldh", d, h);
    else if (h) snprintf(out, n, "Up %ldh %ldm", h, m);
    else snprintf(out, n, "Up %ldm", m);
}

static void storage_text(char *out, size_t n) {
    char p[TGC_PATH_MAX];
    struct statvfs v;
    out[0] = 0;
    if (statvfs(tgc_path(p, sizeof p, TG_PATH_DATA_ROOT), &v) < 0 || !v.f_blocks) return;
    unsigned long long used = v.f_blocks - v.f_bfree;
    snprintf(out, n, "Data %llu%% used", used * 100 / v.f_blocks);
}

static void load_apps(void) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, tgc_current_dir(), TG_FILE_MENU);
    static char buf[TG_LIMIT_MENU_ENTRIES * 1024];   /* core.menu reads lines of up to 1024 bytes */
    if (tgc_read(p, buf, sizeof buf) < 0) return;
    char *save = NULL;
    for (char *line = strtok_r(buf, "\n", &save); line && g_napps < MAX_APPS; line = strtok_r(NULL, "\n", &save)) {
        char *t[9];
        int n = split(line, '\t', t, 9);
        if (n < 7 || !strncmp(t[0], "core.", 5)) continue;
        const char *kind = n >= 8 ? t[7] : "app";
        if (!strcmp(kind, "hidden")) continue;
        app_t *a = &g_apps[g_napps];
        a->kind = !strcmp(kind, "toggle") && n >= 9 && *t[8] && !strstr(t[8], "..") ? APP_TOGGLE
                : !strcmp(kind, "action") ? APP_ACTION : APP_APP;
        a->id = t[0];
        a->label = t[2];
        a->subtitle = t[3];
        if (a->kind == APP_TOGGLE) a->state = t[8];
        a->want = -1;
        g_napps++;
    }
}

static int split(char *s, char sep, char **out, int max) {
    int n = 0;
    while (n < max) {
        out[n++] = s;
        char *t = strchr(s, sep);
        if (!t) break;
        *t = 0;
        s = t + 1;
    }
    return n;
}

static int integer(const char *s) {
    long v = strtol(s, NULL, 10);
    return v < INT_MIN ? INT_MIN : v > INT_MAX ? INT_MAX : (int)v;
}

static void add_field(modset_t *m, char **t, int n) {
    if (m->nf == MAX_FIELDS) return;
    field_t f = { .key = t[2], .def = t[3], .label = t[4], .unit = "" };
    if (!strcmp(t[0], "bool")) f.kind = TG_ITEM_TOGGLE;
    else if (!strcmp(t[0], "string")) f.kind = TG_ITEM_ROW;
    else if (!strcmp(t[0], "enum") && n >= 6) {
        char *opts[MAX_OPTS];
        f.nopt = split(t[5], '|', opts, MAX_OPTS);
        for (int i = 0; i < f.nopt; i++) f.opt[i] = opts[i];
        f.kind = f.nopt > 6 ? TG_ITEM_PICKER : TG_ITEM_CHOICE;
    } else if (!strcmp(t[0], "int") && n >= 6) {
        char *opts[4];
        int k = split(t[5], '|', opts, 4);
        if (k < 3) return;
        f.kind = TG_ITEM_SLIDER;
        f.min = integer(opts[0]); f.max = integer(opts[1]); f.step = integer(opts[2]);
        if (f.min >= f.max || f.step <= 0) return;
        if (k == 4) f.unit = opts[3];
    } else return;
    m->f[m->nf++] = f;
}

static field_t *find_field(modset_t *m, const char *key) {
    for (int i = 0; i < m->nf; i++) if (!strcmp(m->f[i].key, key)) return &m->f[i];
    return NULL;
}

static int holds(const char *value, const char *values) {
    size_t n = strlen(value);
    for (const char *p = values;; ) {
        const char *bar = strchr(p, '|');
        size_t len = bar ? (size_t)(bar - p) : strlen(p);
        if (len == n && !strncmp(p, value, n)) return 1;
        if (!bar) return 0;
        p = bar + 1;
    }
}

/* against the values as edited on the page: a change shows or hides the rows that depend on it at once */
static int shown(modset_t *m, const field_t *f) {
    for (int i = 0; i < f->nwhen; i++) {
        const field_t *r = find_field(m, f->when_key[i]);
        if (r && !holds(r->value, f->when_values[i])) return 0;
    }
    return 1;
}

/* the mod the next line belongs to: the one being read, else a new one */
static modset_t *mod_slot(modset_t *m) {
    if (m) return m;
    if (g_nmods == MAX_MODS) return NULL;
    memset(&g_mods[g_nmods], 0, sizeof g_mods[g_nmods]);
    return &g_mods[g_nmods];
}

static int load_schema(void) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, tgc_current_dir(), TG_FILE_SETTINGS);
    static char buf[65536];
    if (tgc_read(p, buf, sizeof buf) < 0) return -1;
    char *save = NULL;
    modset_t *m = NULL;
    home_t *home = NULL;
    const char *id = NULL, *name = NULL;
    for (char *line = strtok_r(buf, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        char *t[8];
        int n = split(line, '\t', t, 8);
        if (!strcmp(t[0], "mod") && n >= 3) {
            id = t[1]; name = t[2]; m = NULL; home = NULL;
            continue;
        }
        if (!id || n < 2 || strcmp(t[1], id)) continue;
        if (!strcmp(t[0], "home") && n >= 8 && g_nhome < MAX_MODS) {
            home = &g_home[g_nhome++];
            *home = (home_t){ .id = id, .order = integer(t[2]), .glyph = t[3], .label = t[5], .idle = t[6], .hint = t[7] };
            char rel[2 * TXT + 2];
            snprintf(rel, sizeof rel, "%s/%s", run_name(id), t[4]);
            tgc_join(home->path, sizeof home->path, TG_PATH_RUN, rel);
        } else if (!strcmp(t[0], "card") && home) home->card = 1;
        else if (!strcmp(t[0], "footer") && home && n >= 3) home->footer = t[2];
        else if (!strcmp(t[0], "page") && home && n >= 4) {
            home->page = 1;
            home->page_idle = *t[2] ? t[2] : home->idle;
            home->page_hint = *t[3] ? t[3] : home->hint;
            modset_t *dst = mod_slot(m);   /* the card alone makes a page, without settings or entries */
            if (dst && !m) { m = dst; m->id = id; m->name = name; g_nmods++; }
        }
        else if (!strcmp(t[0], "log") && home && n >= 4) source_add(t[2], id, t[3]);
        else if (!strcmp(t[0], "live") && m && n >= 3) {
            field_t *f = find_field(m, t[2]);
            if (f) f->live = 1;
        } else if (!strcmp(t[0], "secret") && m && n >= 3) {
            field_t *f = find_field(m, t[2]);
            if (f) f->secret = 1;
        } else if (!strcmp(t[0], "when") && m && n >= 5) {
            field_t *f = find_field(m, t[2]);
            if (f && f->nwhen < MAX_WHEN) { f->when_key[f->nwhen] = t[3]; f->when_values[f->nwhen++] = t[4]; }
        } else {
            modset_t *dst = mod_slot(m);
            if (!dst) continue;
            if (!strcmp(t[0], "open") && n >= 4) {
                if (dst->nopen == MAX_OPEN) continue;
                dst->open_id[dst->nopen] = t[2];
                dst->open_label[dst->nopen++] = t[3];
            } else if (n >= 5) add_field(dst, t, n);
            if (!m && (dst->nf || dst->nopen)) {
                m = dst; m->id = id; m->name = name;
                g_nmods++;
            }
        }
    }
    return 0;
}

static const home_t *home_of(const modset_t *m) {
    for (int i = 0; i < g_nhome; i++) if (!strcmp(g_home[i].id, m->id)) return &g_home[i];
    return NULL;
}

/* Each page's entries among this install's menu; a mod with nothing left to show leaves the list. */
static void link_apps(void) {
    int kept = 0;
    for (int i = 0; i < g_nmods; i++) {
        modset_t *m = &g_mods[i];
        m->napp = 0;
        for (int k = 0; k < m->nopen; k++)
            for (int a = 0; a < g_napps; a++)
                if (!strcmp(g_apps[a].id, m->open_id[k])) {
                    g_apps[a].label = m->open_label[k];
                    m->app[m->napp++] = a;
                    break;
                }
        const home_t *h = home_of(m);
        if (!m->napp && !m->nf && !(h && h->page)) continue;
        if (kept != i) g_mods[kept] = *m;
        kept++;
    }
    g_nmods = kept;
}

/* The list in name order, whatever order the mods were installed in */
static void sort_mods(void) {
    static modset_t t;
    for (int i = 1; i < g_nmods; i++)
        for (int j = i; j > 0 && strcasecmp(g_mods[j - 1].name, g_mods[j].name) > 0; j--) {
            t = g_mods[j];
            g_mods[j] = g_mods[j - 1];
            g_mods[j - 1] = t;
        }
}

static void load_values(modset_t *m) {
    for (int i = 0; i < m->nf; i++) {
        field_t *f = &m->f[i];
        if (tgc_cfg_get(m->id, f->key, f->value, sizeof f->value) < 0)
            snprintf(f->value, sizeof f->value, "%s", f->def);
        strcpy(f->orig, f->value);
    }
}

static int save_mod(modset_t *m, int *reload) {
    const char *k[MAX_FIELDS], *v[MAX_FIELDS];
    int n = 0;
    for (int i = 0; i < m->nf; i++)
        if (strcmp(m->f[i].value, m->f[i].orig)) {
            k[n] = m->f[i].key; v[n++] = m->f[i].value;
        }
    if (!n || tgc_cfg_set(m->id, n, k, v, reload, NULL, 0) < 0) return n ? -1 : 0;
    for (int i = 0; i < m->nf; i++) strcpy(m->f[i].orig, m->f[i].value);
    return 0;
}

static void change(field_t *f, int dir) {
    if (f->kind == TG_ITEM_ROW) return;
    if (f->kind == TG_ITEM_TOGGLE) {
        strcpy(f->value, f->value[0] == '1' ? "0" : "1");
    } else if (f->nopt) {
        int cur = 0;
        for (int i = 0; i < f->nopt; i++) if (!strcmp(f->opt[i], f->value)) cur = i;
        cur = (cur + dir + f->nopt) % f->nopt;
        snprintf(f->value, sizeof f->value, "%s", f->opt[cur]);
    } else if (f->kind == TG_ITEM_SLIDER) {
        int64_t v = (int64_t)integer(f->value) + (int64_t)dir * f->step;
        if (v < f->min) v = f->min;
        if (v > f->max) v = f->max;
        snprintf(f->value, sizeof f->value, "%d", (int)v);
    }
}

/* ACT_STOP_ONLY: Turn off stopped the mods but could not keep them off at power-on */
enum { ACT_NONE = -1, ACT_REBOOT, ACT_POWER_OFF, ACT_STOP, ACT_OFF, ACT_STOP_ONLY };

static int request(const char *dir, const char *file, const char *what) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, dir, file);
    if (tgc_write_str(p, what) < 0) {
        tgc_log('E', "settings", "cannot write %s: %s", p, strerror(errno));
        return 0;
    }
    tgc_log('I', "settings", "%s requested", file);
    return 1;
}

/* A launch request for core.menu (tg_request.h); publish 0: only prepared, path names it. */
static int request_launch(const char *id, int publish, char *path, size_t n) {
    char prefix[TGC_PATH_MAX], line[TXT + 2];
    tgc_join(prefix, sizeof prefix, TG_PATH_RUN, TG_FILE_LAUNCH);
    int len = snprintf(line, sizeof line, "%s\n", id), rc = -1;
    if (len < 0 || (size_t)len >= sizeof line) errno = ENAMETOOLONG;
    else rc = publish ? tg_request_put(prefix, "settings", line, (size_t)len, path, n)
                      : tg_request_prepare(prefix, "settings", line, (size_t)len, path, n);
    if (rc < 0) tgc_log('E', "settings", "cannot request %s: %s", id, strerror(errno));
    return rc == 0;
}

enum { TAB_HOME, TAB_MODS, TAB_LOGS, TAB_SYSTEM, NTABS };

typedef struct { tg_ui_item it[MAX_ROWS]; int n, first_line, pinned; } frame_t;   /* pinned: tg_ui_screen's */

static void add(frame_t *f, tg_ui_item it) {
    if (f->n < MAX_ROWS) f->it[f->n++] = it;
}

/* A string is set in the web app (the goggles have no keyboard): the page shows it, a password only as
 * whether it is set. */
static const char *string_value(const field_t *f) {
    if (!*f->value) return "not set";
    if (!f->secret) return f->value;
    return *f->def && !strcmp(f->value, f->def) ? "the default" : "set";
}

static const char *field_value(const field_t *f) {
    if (f->kind == TG_ITEM_TOGGLE) return f->value[0] == '1' ? "on" : "off";
    if (f->kind == TG_ITEM_ROW) return string_value(f);
    return *f->unit ? strf("%s%s%s", f->value, strcmp(f->unit, "%") ? " " : "", f->unit) : f->value;
}

static int mod_changes(const modset_t *m) {
    int n = 0;
    for (int i = 0; i < m->nf; i++) if (strcmp(m->f[i].value, m->f[i].orig)) n++;
    return n;
}

static const char *change_preview(const modset_t *m) {
    for (int i = 0; i < m->nf; i++) {
        const field_t *f = &m->f[i];
        if (!strcmp(f->value, f->orig)) continue;
        if (f->kind == TG_ITEM_TOGGLE)
            return strf("%s  %s › %s", f->label, f->orig[0] == '1' ? "ON" : "OFF", f->value[0] == '1' ? "ON" : "OFF");
        return strf("%s  %s › %s", f->label, f->orig, f->value);
    }
    return NULL;
}

static const char *mod_preview(modset_t *m) {
    const field_t *f[2];
    int n = 0;
    for (int i = 0; i < m->nf && n < 2; i++) if (m->f[i].kind != TG_ITEM_ROW && shown(m, &m->f[i])) f[n++] = &m->f[i];
    if (n < 2) return n ? strf("%s %s", f[0]->label, field_value(f[0])) : NULL;
    return strf("%s %s  ·  %s %s", f[0]->label, field_value(f[0]), f[1]->label, field_value(f[1]));
}

static const char *home_value(const home_t *h) {
    const char *value = h->live ? h->st.value : h->idle;
    const char *detail = h->live ? h->st.detail : h->hint;
    if (!*value) return detail;
    return *detail ? strf("%s  ·  %s", value, detail) : value;
}

/* A mod's reading shows once: as one of the cards on top, else as a STATUS row */
static void build_home(frame_t *f) {
    int cards = 0, carded[MAX_MODS] = { 0 };
    for (int i = 0; i < g_nhome && cards < TG_HOME_CARDS; i++) {
        const home_t *h = &g_home[i];
        if (!h->card) continue;
        cards++;
        carded[i] = 1;
        add(f, (tg_ui_item){ .label = h->label, .kind = TG_ITEM_HERO, .icon = home_icon(h),
                                       .value = h->live ? h->st.value : h->idle,
                                       .detail = h->live ? h->st.detail : h->hint,
                                       .dot = TONE_DOT[h->live ? h->st.tone : TG_TONE_GREY],
                                       .tag = h->live && *h->st.tag ? h->st.tag : NULL,
                                       .level = h->live ? h->st.level : 0 });
    }

    int rows = g_nhome - cards, shown = 0;
    if (rows || !g_nhome) add(f, (tg_ui_item){ .label = "STATUS", .kind = TG_ITEM_HEADER });
    for (int i = 0; i < g_nhome && shown < TG_HOME_MODS; i++) {
        const home_t *h = &g_home[i];
        if (carded[i]) continue;
        shown++;
        add(f, (tg_ui_item){ .label = h->label, .kind = TG_ITEM_LIVE, .icon = home_icon(h),
                                       .level = h->live ? h->st.level : 0, .value = home_value(h),
                                       .dot = h->live ? TONE_DOT[h->st.tone] : TG_UI_DOT_GREY });
    }
    if (rows > shown) {
        int more = rows - shown;
        add(f, (tg_ui_item){ .label = strf("%d more mod%s", more, more == 1 ? "" : "s"), .kind = TG_ITEM_NOTE });
    }
    if (!g_nhome)
        add(f, (tg_ui_item){ .label = "No mod reports a status", .kind = TG_ITEM_NOTE });

    home_conns();
    int devices = 0, watching = 0;
    for (int i = 0; i < g_nconn; i++) {
        devices += g_conn[i].device;
        watching += g_conn[i].viewer;
    }
    if (g_nconn) {
        add(f, (tg_ui_item){ .label = strf("DEVICES & VIEWERS  ·  %d device%s  ·  %d watching%s", devices,
                                                      devices == 1 ? "" : "s", watching,
                                                      g_nconn > TG_HOME_DEVICES ? strf("  ·  +%d more", g_nconn - TG_HOME_DEVICES) : ""),
                                       .kind = TG_ITEM_HEADER });
        for (int i = 0; i < g_nconn && i < TG_HOME_DEVICES; i++) {
            conn_t *c = &g_conn[i];
            add(f, (tg_ui_item){ .label = c->addr, .kind = TG_ITEM_ROW,
                                           .value = c->name ? c->name : c->viewer ? "a PC or phone" : "a device",
                                           .icon = c->viewer ? TG_ICON_CAST : TG_ICON_PERSON,
                                           .dot = c->viewer ? TG_UI_DOT_GREEN : TG_UI_DOT_BLUE,
                                           .tag = c->viewer ? (*c->what ? c->what : "watching") : NULL });
        }
    }
    add(f, (tg_ui_item){ .label = "RECENT ERRORS", .kind = TG_ITEM_HEADER });
    if (!g_nerr)
        add(f, (tg_ui_item){ .label = "No errors in the log", .kind = TG_ITEM_NOTE });
    f->first_line = f->n;
    for (int i = 0; i < g_nerr; i++) {
        const log_line *l = &g_errors[i];
        add(f, (tg_ui_item){ .kind = TG_ITEM_ALERT, .label = *l->comp ? strf("%s  ·  %s", l->comp, l->msg) : l->msg,
                             .value = *l->stamp ? strf("%.8s", l->stamp + 11) : g_sources[l->src].label });
    }
}

/* A switch's state, while a press waits for it too: the list row and the switch on the page agree */
static int app_shows_on(const app_t *a) { return a->want >= 0 ? a->want : a->on; }

/* The list: a row per mod that has a page. Its switch, if it has one, says on or off; entering is the only
 * way to change anything. */
static void build_mods(frame_t *f) {
    if (!g_nmods) add(f, (tg_ui_item){ .label = "No mods", .kind = TG_ITEM_NOTE });
    for (int i = 0; i < g_nmods; i++) {
        modset_t *m = &g_mods[i];
        const app_t *sw = NULL;
        for (int k = 0; k < m->napp && !sw; k++) if (g_apps[m->app[k]].kind == APP_TOGGLE) sw = &g_apps[m->app[k]];
        const char *detail = mod_preview(m);
        if (!detail && m->napp && *g_apps[m->app[0]].subtitle) detail = g_apps[m->app[0]].subtitle;
        add(f, (tg_ui_item){ .label = m->name, .detail = detail, .kind = TG_ITEM_SUBMENU,
                             .value = sw ? (app_shows_on(sw) ? "On" : "Off") : NULL });
    }
}

static const struct { int action, icon, danger; const char *label, *question, *consequence, *ok; } actions[] = {
    { ACT_REBOOT, TG_ICON_REBOOT, 1, "Reboot", "Reboot the goggles?", "The mods start again after the reboot.", "Reboot now" },
    { ACT_POWER_OFF, TG_ICON_SYSTEM, 1, "Power off", "Power off the goggles?", "The goggles turn off until you press the power button.", "Power off now" },
    { ACT_NONE, TG_ICON_NONE, 0, "TINKERGLASS", NULL, NULL, NULL },
    { ACT_STOP, TG_ICON_DISABLE, 0, "Stop until reboot", "Stop tinkerglass?", "The mods stop now and start again after the next reboot. Settings stay.", "Stop" },
    { ACT_OFF, TG_ICON_UNINSTALL, 1, "Turn off permanently", "Turn off tinkerglass?", "It stays off after reboots, until you turn it on from the PC.", "Turn off" },
};

/* What a page row is, for its keys */
enum { ROW_INFO, ROW_APP, ROW_FIELD, ROW_BAR };
typedef struct { int what, i; } page_row;
static page_row g_rows[MAX_ROWS];

static void page_add(frame_t *f, tg_ui_item it, int what, int i) {
    if (f->n < MAX_ROWS) g_rows[f->n] = (page_row){ what, i };
    add(f, it);
}

/* A mod's page: its menu entries first (its switch, or what starts its app), then its status card (with a
 * `page` block), the settings it has, those only the web app sets, read-only at the foot, and the Apply bar. */
static void build_page(frame_t *f, modset_t *m) {
    for (int k = 0; k < m->napp; k++) {
        const app_t *a = &g_apps[m->app[k]];
        const char *sub = *a->subtitle ? a->subtitle : NULL;
        if (a->kind == APP_TOGGLE)
            page_add(f, (tg_ui_item){ .label = a->label, .kind = TG_ITEM_TOGGLE, .value = app_shows_on(a) ? "1" : "0",
                                      .detail = a->want < 0 ? sub : a->after ? "After applying" : a->want ? "Starting…" : "Stopping…",
                                      .dot = a->want >= 0 ? TG_UI_DOT_AMBER : 0 }, ROW_APP, m->app[k]);
        else
            page_add(f, (tg_ui_item){ .label = a->label, .detail = sub,
                                      .kind = a->kind == APP_ACTION ? TG_ITEM_ACTION : TG_ITEM_SUBMENU }, ROW_APP, m->app[k]);
    }
    const home_t *h = home_of(m);
    if (h && h->page)
        page_add(f, (tg_ui_item){ .label = "Status", .kind = TG_ITEM_HERO, .icon = home_icon(h),
                                  .value = h->live ? h->st.value : h->page_idle, .detail = h->live ? h->st.detail : h->page_hint,
                                  .dot = TONE_DOT[h->live ? h->st.tone : TG_TONE_GREY],
                                  .tag = h->live && *h->st.tag ? h->st.tag : NULL, .level = h->live ? h->st.level : 0 },
                 ROW_INFO, 0);
    int staged = 0, strings = 0;
    for (int i = 0; i < m->nf; i++) {
        const field_t *fd = &m->f[i];
        if (fd->kind == TG_ITEM_ROW) { strings += shown(m, fd); continue; }
        staged |= !fd->live;
        if (!shown(m, fd)) continue;
        page_add(f, (tg_ui_item){ .label = fd->label, .kind = fd->kind,
                                  .tag = strcmp(fd->value, fd->orig) ? "edited" : fd->live ? "live" : NULL,
                                  .value = fd->kind == TG_ITEM_SLIDER ? field_value(fd) : fd->value,
                                  .pos = fd->kind == TG_ITEM_SLIDER ? integer(fd->value) : 0, .min = fd->min, .max = fd->max },
                 ROW_FIELD, i);
    }
    if (strings) {   /* held at the pane's foot, above the bar */
        page_add(f, (tg_ui_item){ .label = "SET IN THE WEB APP", .kind = TG_ITEM_HEADER }, ROW_INFO, 0);
        f->pinned = strings + 1;
    }
    for (int i = 0; i < m->nf; i++) {
        const field_t *fd = &m->f[i];
        if (fd->kind == TG_ITEM_ROW && shown(m, fd))
            page_add(f, (tg_ui_item){ .label = fd->label, .kind = TG_ITEM_ROW, .value = string_value(fd),
                                      .icon = TG_ICON_SETTINGS, .dot = *fd->value ? TG_UI_DOT_GREY : TG_UI_DOT_AMBER }, ROW_INFO, 0);
    }
    if (staged) {
        int n = mod_changes(m);
        page_add(f, (tg_ui_item){ .label = n ? "Apply changes" : "No unsaved changes", .value = n ? strf("%d", n) : NULL,
                                  .detail = change_preview(m), .kind = TG_ITEM_BAR }, ROW_BAR, 0);
    }
}

static const char *const LEVEL_NAMES[] = { "All levels", "Warnings + errors", "Errors" };
static log_line g_log[LOG_LINES];
static int g_nlog, g_src, g_lvl = 1, g_view_dirty = 1;
static char g_comp[MAX_COMPONENTS][40], g_filter[40];
static int g_ncomp;

static log_line parse_line(int src, const char *s) {
    source_t *source = &g_sources[src];
    log_line l = { .id = { source->file.st_ino, source->start + (s - source->tail) }, .src = src, .msg = s };
    if (strlen(s) > 27 && s[4] == '-' && s[7] == '-' && s[10] == 'T' && s[23] == 'Z' && s[24] == ' ' && s[26] == ' ') {
        memcpy(l.stamp, s, 24);
        l.level = s[25] == 'E' ? 2 : s[25] == 'W' ? 1 : 0;
        const char *comp = s + 27, *br = strchr(comp, '['), *end = br ? strchr(br, ']') : NULL;
        if (end) {
            size_t n = (size_t)(br - comp);
            memcpy(l.comp, comp, n < sizeof l.comp ? n : sizeof l.comp - 1);
            l.msg = end + 1 + strspn(end + 1, " ");
        }
    } else {
        l.level = strstr(s, "error") || strstr(s, "fail") || strstr(s, "refus") || strstr(s, "cannot") ? 2
                : strstr(s, "warn") || strstr(s, "weak") || strstr(s, "stale") || strstr(s, "retry") ? 1 : 0;
        size_t n = strspn(s, "0123456789");
        if (n && s[n] == ' ') l.msg = s + n + 1;
    }
    return l;
}

static void insert_error(log_line *list, int *count, log_line l) {
    int at = 0;
    while (at < *count) {
        int cmp = strcmp(l.stamp, list[at].stamp);
        if (cmp > 0 || (cmp == 0 && l.src == list[at].src && l.id.offset > list[at].id.offset)) break;
        at++;
    }
    if (at == TG_HOME_ERRORS) return;
    if (*count < TG_HOME_ERRORS) (*count)++;
    for (int i = *count - 1; i > at; i--) list[i] = list[i - 1];
    list[at] = l;
}

static int component_index(const char *name) {
    for (int i = 0; i < g_ncomp; i++) if (!strcmp(g_comp[i], name)) return i + 1;
    return 0;
}

static int refresh_source(int src) {
    source_t *s = &g_sources[src];
    struct stat st;
    if (stat(s->path, &st) == 0) {
        if (st.st_ino == s->file.st_ino && st.st_size == s->file.st_size &&
            st.st_mtim.tv_sec == s->file.st_mtim.tv_sec && st.st_mtim.tv_nsec == s->file.st_mtim.tv_nsec) return 0;
        s->len = read_tail(s);
        if (s->len < 0) { memset(&s->file, 0, sizeof s->file); s->len = 0; }
    } else {
        if (!s->file.st_ino) return 0;
        memset(&s->file, 0, sizeof s->file);
        s->len = 0;
    }
    s->errors = s->nrecent = 0;
    s->last.msg = NULL;
    if (src == 0) g_ncomp = 0;
    for (char *p = s->tail; p < s->tail + s->len; p += strlen(p) + 1) {
        if (!*p) continue;
        log_line l = parse_line(src, p);
        if (src == 0 && *l.comp && g_ncomp < MAX_COMPONENTS && !component_index(l.comp)) strcpy(g_comp[g_ncomp++], l.comp);
        if (l.level != 2) continue;
        s->errors++;
        s->last = l;
        if (*l.stamp) insert_error(s->recent, &s->nrecent, l);
    }
    if (src == 0 && !component_index(g_filter)) g_filter[0] = 0;
    if (src == g_src) g_view_dirty = 1;
    return 1;
}

static int refresh_logs(void) {
    int changed = 0;
    for (int i = 0; i < g_nsources; i++) changed |= refresh_source(i);
    if (!changed) return 0;
    g_error_total = g_nerr = 0;
    /* Times order dated errors. A source without them (a mod's own log) gets its latest error a
     * row of its own, after the dated ones but never pushed out by them; one row stays dated. */
    log_line undated[TG_HOME_SOURCES];
    int nundated = 0;
    for (int i = 0; i < g_nsources; i++) {
        const source_t *s = &g_sources[i];
        g_error_total += s->errors;
        for (int j = 0; j < s->nrecent; j++) insert_error(g_errors, &g_nerr, s->recent[j]);
        if (s->last.msg && !*s->last.stamp) undated[nundated++] = s->last;
    }
    int rows = TG_HOME_ERRORS - (g_nerr ? 1 : 0);
    if (nundated > rows) nundated = rows;
    if (g_nerr > TG_HOME_ERRORS - nundated) g_nerr = TG_HOME_ERRORS - nundated;
    for (int i = 0; i < nundated; i++) g_errors[g_nerr++] = undated[i];
    return 1;
}

static line_id g_jump;   /* the Home error Logs keeps in view until its filters change */

/* The newest LOG_LINES matching lines; with a jump target further back (an earlier clock), the
 * LOG_LINES ending at it. */
static void filter_lines(void) {
    static log_line ring[LOG_LINES];
    const source_t *s = &g_sources[g_src];
    const char *end = s->tail + s->len;
    int n = 0, found = 0;
    g_nlog = 0;
    while (end > s->tail && (g_nlog < LOG_LINES || (g_jump.ino && !found))) {
        while (end > s->tail && !end[-1]) end--;
        if (end == s->tail) break;
        const char *p = end;
        while (p > s->tail && p[-1]) p--;
        log_line l = parse_line(g_src, p);
        end = p;
        if (l.level < g_lvl || (*g_filter && strcmp(l.comp, g_filter))) continue;
        if (g_nlog < LOG_LINES) g_log[g_nlog++] = l;
        ring[n++ % LOG_LINES] = l;
        found |= l.id.ino == g_jump.ino && l.id.offset == g_jump.offset;
    }
    if (found && n > LOG_LINES)
        for (int i = 0; i < LOG_LINES; i++) g_log[i] = ring[(n + i) % LOG_LINES];
    g_view_dirty = 0;
}

/* Source 0 is the log every component writes to; the others are a mod's own files. */
static const char *source_name(int i) { return i ? g_sources[i].label : "All logs"; }

/* the filter pills above the lines: source, level and, on the shared log, the mod */
static int log_pills(void) { return g_src == 0 ? 3 : 2; }

static void build_logs(frame_t *f) {
    if (g_view_dirty) filter_lines();
    add(f, (tg_ui_item){ .label = source_name(g_src), .kind = TG_ITEM_FILTER });
    add(f, (tg_ui_item){ .label = LEVEL_NAMES[g_lvl], .kind = TG_ITEM_FILTER });
    if (g_src == 0) add(f, (tg_ui_item){ .label = *g_filter ? g_filter : "All mods", .kind = TG_ITEM_FILTER });
    f->first_line = f->n;
    if (!g_nlog) add(f, (tg_ui_item){ .label = "No lines", .kind = TG_ITEM_NOTE });
    for (int i = 0; i < g_nlog; i++) {
        const log_line *l = &g_log[i];
        add(f, (tg_ui_item){ .kind = TG_ITEM_LOG, .label = *l->comp && !*g_filter ? strf("%s: %s", l->comp, l->msg) : l->msg,
                             .value = *l->stamp ? strf("%.8s", l->stamp + 11) : NULL, .level = l->level });
    }
}

static void build_tabs(tg_ui_tab *tabs) {
    tabs[TAB_HOME] = (tg_ui_tab){ .label = "Home", .icon = TG_ICON_HOME };
    tabs[TAB_MODS] = (tg_ui_tab){ .label = "Mods", .icon = TG_ICON_APPS, .value = g_nmods ? strf("%d", g_nmods) : NULL };
    tabs[TAB_LOGS] = (tg_ui_tab){ .label = "Logs", .icon = TG_ICON_LOGS, .dot = g_error_total ? TG_UI_DOT_RED : 0,
                                  .value = g_error_total ? strf("%d", g_error_total) : NULL };
    tabs[TAB_SYSTEM] = (tg_ui_tab){ .label = "System", .icon = TG_ICON_SYSTEM };
}

#define MAX_AFTER 8

typedef struct {
    int tab, content, sel[NTABS], page, field, pill;   /* pill: the Logs filter the lines' Up returns to */
    int follow;                                        /* a page's field the focus stays on as rows come and go, or -1 */
    line_id anchor[NTABS];
    int reload, ready, action, failed, nafter;   /* ready: the reload and its apps are prepared */
    const char *note;
    char version[64], uptime[32], storage[32];   /* version: "v" + TG_BUILD_VERSION (suffix up to 40) */
    char launch[TG_REQUEST_PATH];          /* an app's request, published once the popup is gone */
    char after[MAX_AFTER * (TXT + 1)];     /* ids the reload at closing would stop: for the next UI */
    char after_req[TG_REQUEST_PATH];       /* their request to tgd, prepared */
} console_t;

/* A page's menu entries. A toggle or an action starts at once; an app closes the console and starts once the popup
 * is gone (it opens its own). With a reload pending at closing, which stops what this UI started,
 * each of them goes to the next UI instead (tgd hands them over once it runs). Switching a toggle
 * off is not deferred: handed on, its program would switch it on again, and the reload does not
 * stop everything a toggle may own (a script's interpreter, a daemon outside the install). */
static int app_key(console_t *c, app_t *a, int key) {
    if ((key != TG_UI_OK && !(key == TG_UI_RIGHT && a->kind == APP_TOGGLE)) || a->want >= 0) return 0;
    if (a->after) return a->kind == APP_APP;
    char now[TG_REQUEST_PATH];
    size_t used = strlen(c->after);
    int queue = c->reload && !(a->kind == APP_TOGGLE && a->on);
    int ok = queue ? c->nafter < MAX_AFTER && snprintf(c->after + used, sizeof c->after - used, "%s\n", a->id) < (int)(sizeof c->after - used)
           : request_launch(a->id, a->kind != APP_APP, a->kind == APP_APP ? c->launch : now, sizeof now);
    if (!ok) {
        c->after[used] = 0;
        c->note = "Not started";
        c->failed = 1;
        return 0;
    }
    c->nafter += queue;
    a->after = queue;
    if (a->kind == APP_TOGGLE) {
        a->want = !a->on;
        a->until = queue ? INT64_MAX : tgc_mono_ms() + WANT_MS;
    } else if (queue && a->kind == APP_ACTION) c->note = "Runs after applying";
    return a->kind == APP_APP;
}

static void remember_load(console_t *c) {
    char p[TGC_PATH_MAX], b[128];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_SETTINGS_REMEMBER);
    if (tgc_read(p, b, sizeof b) <= 0) return;
    /* the second number is the layout: 1 is Home, Mods, Logs, System (0 had Apps and Settings) */
    int tab, layout, sel[NTABS];
    if (sscanf(b, "%d %d %d %d %d %d", &tab, &layout, &sel[0], &sel[1], &sel[2], &sel[3]) != NTABS + 2 ||
        layout != 1 || tab < 0 || tab >= NTABS) return;
    c->tab = tab;
    memcpy(c->sel, sel, sizeof sel);
}

static void remember_save(const console_t *c) {
    char p[TGC_PATH_MAX], b[128];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_SETTINGS_REMEMBER);
    snprintf(b, sizeof b, "%d 1 %d %d %d %d\n", c->tab, c->sel[0], c->sel[1], c->sel[2], c->sel[3]);
    tgc_write_str(p, b);
}

static int save_live(modset_t *m, field_t *fd) {
    if (!strcmp(fd->value, fd->orig)) return 0;
    const char *key = fd->key, *value = fd->value;
    if (tgc_cfg_set(m->id, 1, &key, &value, NULL, NULL, 0) < 0) {
        tgc_log('E', "settings", "cannot save %s %s: %s", m->id, fd->key, strerror(errno));
        strcpy(fd->value, fd->orig);
        return -1;
    }
    strcpy(fd->orig, fd->value);
    return 0;
}

static int refresh_interval(void) {
    for (int i = 0; i < g_napps; i++) if (g_apps[i].want >= 0 && !g_apps[i].after) return PENDING_MS;
    return REFRESH_MS;
}

static uint64_t g_drawn;   /* the last frame's hash; 0: draw the next one (first, or after a key's modal) */

static int refresh(tg_ui *ui, console_t *c) {
    int changed = tg_ui_load_palette(ui);
    if (changed) g_drawn = 0;
    changed |= refresh_home();
    changed |= refresh_logs();
    for (int i = 0; i < g_napps; i++) {
        app_t *a = &g_apps[i];
        if (a->kind != APP_TOGGLE) continue;
        int on = toggle_on(a);
        changed |= on != a->on;
        a->on = on;
        if (a->want < 0) continue;
        if (on == a->want || tgc_mono_ms() >= a->until) { a->want = -1; changed = 1; }
    }
    char ver[sizeof c->version], up[sizeof c->uptime], data[sizeof c->storage];
    version_text(ver, sizeof ver);
    uptime_text(up, sizeof up);
    storage_text(data, sizeof data);
    changed |= strcmp(ver, c->version) != 0 || strcmp(up, c->uptime) != 0 || strcmp(data, c->storage) != 0;
    strcpy(c->version, ver); strcpy(c->uptime, up); strcpy(c->storage, data);
    return changed;
}

static int *selection(console_t *c) { return c->page >= 0 ? &c->field : &c->sel[c->tab]; }

static const log_line *lines_on_tab(int tab, int *n) {
    if (tab == TAB_HOME) { *n = g_nerr; return g_errors; }
    if (tab == TAB_LOGS) { *n = g_nlog; return g_log; }
    *n = 0;
    return NULL;
}

static void anchor_selection(console_t *c, const frame_t *f) {
    int n, i = c->sel[c->tab] - f->first_line;
    const log_line *lines = lines_on_tab(c->tab, &n);
    c->anchor[c->tab] = i >= 0 && i < n ? lines[i].id : (line_id){0};
}

static void restore_selection(console_t *c, const frame_t *f) {
    int *sel = selection(c);
    line_id id = c->anchor[c->tab];
    if (id.ino) {
        int n;
        const log_line *lines = lines_on_tab(c->tab, &n);
        for (int i = 0; i < n; i++) {
            if (id.ino != lines[i].id.ino || id.offset != lines[i].id.offset) continue;
            *sel = f->first_line + i;
            break;
        }
    }
    *sel = tg_ui_move(f->it, f->n, *sel, 0);
    anchor_selection(c, f);
}

/* FNV-1a over what a frame shows: its strings by content, since they are rebuilt every render */
static void hash_bytes(uint64_t *h, const void *p, size_t n) {
    for (size_t i = 0; i < n; i++) *h = (*h ^ ((const unsigned char *)p)[i]) * 0x100000001b3ull;
}
static void hash_str(uint64_t *h, const char *s) { hash_bytes(h, s ? s : "\xff", s ? strlen(s) + 1 : 1); }
static void hash_int(uint64_t *h, long long v) { hash_bytes(h, &v, sizeof v); }

static uint64_t screen_hash(const tg_ui_screen *s) {
    uint64_t h = 0xcbf29ce484222325ull;
    for (int i = 0; i < s->ntabs; i++) {
        hash_str(&h, s->tabs[i].label); hash_str(&h, s->tabs[i].value);
        hash_int(&h, s->tabs[i].icon); hash_int(&h, s->tabs[i].dot);
    }
    hash_int(&h, s->tab); hash_int(&h, s->focus); hash_int(&h, s->dim_rail);
    hash_str(&h, s->head.title); hash_str(&h, s->head.note); hash_int(&h, s->head.note_failed); hash_str(&h, s->head.status);
    for (int i = 0; i < s->nlive; i++) { hash_str(&h, s->live[i].label); hash_str(&h, s->live[i].value); hash_int(&h, s->live[i].dot); }
    hash_int(&h, s->nlive);
    for (int i = 0; i < s->n; i++) {
        const tg_ui_item *it = &s->items[i];
        hash_str(&h, it->label); hash_str(&h, it->detail); hash_str(&h, it->value); hash_str(&h, it->tag);
        long long v[] = { it->kind, it->pos, it->min, it->max, it->icon, it->level, it->dot, it->danger };
        hash_bytes(&h, v, sizeof v);
    }
    hash_int(&h, s->n); hash_int(&h, s->sel); hash_int(&h, s->pinned); hash_str(&h, s->hint);
    return h ? h : 1;
}

static void render(tg_ui *ui, console_t *c, frame_t *f) {
    g_strn = 0;
    f->n = f->first_line = f->pinned = 0;
    tg_ui_tab tabs[NTABS];
    build_tabs(tabs);
    tg_ui_line footer[TG_HOME_FOOTER];
    int nfooter = 0;
    for (int i = 0; i < g_nhome && nfooter < TG_HOME_FOOTER; i++) {
        const home_t *h = &g_home[i];
        if (h->footer) footer[nfooter++] = (tg_ui_line){ .label = h->footer, .value = h->live ? h->st.shortv : h->idle,
                                                         .dot = TONE_DOT[h->live ? h->st.tone : TG_TONE_GREY] };
    }
    tg_ui_head head = { .title = tabs[c->tab].label, .note = c->note, .note_failed = c->failed };
    const char *hint = "BACK  categories";
    if (c->page >= 0) {
        modset_t *m = &g_mods[c->page];
        build_page(f, m);
        for (int i = 0; i < f->n && c->follow >= 0; i++)
            if (g_rows[i].what == ROW_FIELD && g_rows[i].i == c->follow) c->field = i;
        c->follow = -1;
        head.title = m->name;
        hint = mod_changes(m) ? "BACK  apply & leave" : "BACK  mods";
    } else switch (c->tab) {
    case TAB_HOME:
        build_home(f);
        head.status = strf("%s%s%s%s%s", c->version, *c->uptime ? "  ·  " : "", c->uptime,
                           *c->storage ? "  ·  " : "", c->storage);
        break;
    case TAB_MODS: build_mods(f); break;
    case TAB_LOGS: build_logs(f); break;
    case TAB_SYSTEM:
        for (size_t i = 0; i < sizeof actions / sizeof actions[0]; i++)
            add(f, (tg_ui_item){ .label = actions[i].label,
                                 .kind = actions[i].action == ACT_NONE ? TG_ITEM_HEADER : TG_ITEM_ACTION,
                                 .icon = actions[i].icon, .danger = actions[i].action != ACT_NONE });
        break;
    }
    restore_selection(c, f);
    tg_ui_screen sc = { .tabs = tabs, .ntabs = NTABS, .tab = c->tab, .focus = c->content, .dim_rail = c->page >= 0,
                        .head = head, .live = footer, .nlive = nfooter, .items = f->it, .n = f->n, .sel = *selection(c), .pinned = f->pinned, .hint = hint };
    /* a log or status change often shows nowhere (an info line on Home): a full redraw costs ~0.1 s of CPU */
    uint64_t h = screen_hash(&sc);
    if (h == g_drawn) return;
    g_drawn = h;
    tg_ui_pane(ui, &sc);
    tg_ui_present(ui);
}

/* Back's save, for the ways of leaving a page: 0 when nothing is left unsaved */
static int apply_page(console_t *c, modset_t *m) {
    if (!mod_changes(m)) return 0;
    int reload = 0;
    if (save_mod(m, &reload) < 0) { c->note = "Not applied"; c->failed = 1; return -1; }
    c->reload |= reload;
    c->note = "Applied";
    return 0;
}

static int page_field_key(tg_ui *ui, console_t *c, modset_t *m, int i, int key) {
    field_t *fd = &m->f[i];
    int picker = key == TG_UI_OK && fd->kind == TG_ITEM_PICKER;
    if (picker) {
        int cur = 0;
        for (int k = 0; k < fd->nopt; k++) if (!strcmp(fd->opt[k], fd->value)) cur = k;
        int to = tg_ui_dropdown(ui, fd->label, fd->opt, fd->nopt, cur);
        if (to < 0) return to == -2;
        snprintf(fd->value, sizeof fd->value, "%s", fd->opt[to]);
    } else if (key == TG_UI_LEFT || key == TG_UI_RIGHT || key == TG_UI_OK) change(fd, key == TG_UI_LEFT ? -1 : 1);
    if (fd->live && save_live(m, fd) < 0) { c->note = "Not saved"; c->failed = 1; }
    c->follow = i;   /* rows above it may come or go */
    return 0;
}

static int page_key(tg_ui *ui, console_t *c, int key) {
    modset_t *m = &g_mods[c->page];
    page_row r = c->field >= 0 && c->field < MAX_ROWS ? g_rows[c->field] : (page_row){ ROW_INFO, 0 };
    if (key == TG_UI_BACK || (key == TG_UI_OK && r.what == ROW_BAR)) {
        if (apply_page(c, m) < 0) return 0;
        if (key == TG_UI_BACK) c->page = -1;
        return 0;
    }
    if (r.what == ROW_FIELD) return page_field_key(ui, c, m, r.i, key);
    if (r.what != ROW_APP) return 0;
    app_t *a = &g_apps[r.i];
    /* a switch takes Left and Right as a setting's switch does; an app or an action starts on OK or Right */
    if (key != TG_UI_OK && key != TG_UI_RIGHT && !(key == TG_UI_LEFT && a->kind == APP_TOGGLE)) return 0;
    if (apply_page(c, m) < 0) return 0;
    return app_key(c, a, TG_UI_OK);
}

static int logs_key(tg_ui *ui, int row) {
    if (row == 0) {
        const char *opts[TG_HOME_SOURCES];
        for (int i = 0; i < g_nsources; i++) opts[i] = source_name(i);
        int to = tg_ui_dropdown(ui, "Log", opts, g_nsources, g_src);
        if (to < 0) return to == -2;
        g_src = to;
        g_filter[0] = 0;
    } else if (row == 1) {
        int to = tg_ui_dropdown(ui, "Level", LEVEL_NAMES, 3, g_lvl);
        if (to < 0) return to == -2;
        g_lvl = to;
    } else if (g_src == 0 && row == 2) {
        const char *opts[MAX_COMPONENTS + 1] = { "All mods" };
        for (int i = 0; i < g_ncomp; i++) opts[i + 1] = g_comp[i];
        int cur = component_index(g_filter);
        int to = tg_ui_dropdown(ui, "Mod", opts, g_ncomp + 1, cur);
        if (to < 0) return to == -2;
        strcpy(g_filter, to ? opts[to] : "");
    } else return 0;
    g_view_dirty = 1;
    g_jump.ino = 0;
    return 0;
}

/* One line in full, with what the row shows of it in the title. */
static int log_detail(tg_ui *ui, const frame_t *f, int row) {
    int i = row - f->first_line;
    if (i < 0 || i >= g_nlog) return 0;
    const log_line *l = &g_log[i];
    char title[128];
    int n = snprintf(title, sizeof title, "%s", l->level == 2 ? "Error" : l->level == 1 ? "Warning" : "Info");
    if (*l->stamp) n += snprintf(title + n, sizeof title - (size_t)n, "  ·  %.10s %.8s", l->stamp, l->stamp + 11);
    if (*l->comp) snprintf(title + n, sizeof title - (size_t)n, "  ·  %s", l->comp);
    return tg_ui_detail(ui, title, l->msg, l->level) < 0;
}

/* The filter pills lie in a row: Left and Right walk it (Left on the first returns to the rail),
 * Down goes to the first line, Up wraps to the last line, and leaving the lines returns to the pill last used. */
static int pills_key(console_t *c, const frame_t *f, int key) {
    int *sel = &c->sel[TAB_LOGS], n = log_pills();
    if (key == TG_UI_LEFT && *sel == 0) { c->content = 0; return 1; }
    if (key == TG_UI_LEFT) *sel -= 1;
    else if (key == TG_UI_RIGHT && *sel + 1 < n) *sel += 1;
    else if (key == TG_UI_DOWN || key == TG_UI_UP) {
        int to = tg_ui_move(f->it, f->n, key == TG_UI_DOWN ? n - 1 : 0, key == TG_UI_DOWN ? 1 : -1);
        if (to >= n) { c->pill = *sel; *sel = to; }
    } else if (key != TG_UI_RIGHT) return 0;
    return 1;
}

static int system_key(tg_ui *ui, console_t *c, int i) {
    if (actions[i].action == ACT_NONE) return 0;
    int action = actions[i].action;
    int a = tg_ui_dialog(ui, actions[i].question, actions[i].consequence, actions[i].ok, "Cancel", actions[i].danger);
    if (a != 1) return a < 0;
    if (action == ACT_REBOOT || action == ACT_POWER_OFF) {
        int off = action == ACT_POWER_OFF;
        if (tgc_power_request(off) == 0) c->action = action;
        else tgc_log('E', "settings", "cannot request the %s: %s", off ? "power-off" : "reboot", strerror(errno));
        if (c->action == ACT_NONE) c->note = off ? "Not powered off" : "Not rebooted";
    } else {
        int off = action == ACT_OFF && request(TG_PATH_STATE, TG_FILE_DISABLED, "disabled\n");
        int stop = request(TG_PATH_RUN, TG_FILE_STOP_REQ, "stop\n");
        if (stop) c->action = action == ACT_OFF && !off ? ACT_STOP_ONLY : action;
        else c->note = off ? "Off at power-on, not stopped" : action == ACT_OFF ? "Not turned off" : "Not stopped";
    }
    c->failed = c->action == ACT_NONE;
    return c->action != ACT_NONE;
}

static int handle_key(tg_ui *ui, console_t *c, const frame_t *f, int key) {
    if (key == TG_UI_EXIT) return 1;
    if (!c->content) {
        int was = c->tab;
        if (key == TG_UI_UP) c->tab = (c->tab - 1 + NTABS) % NTABS;
        if (key == TG_UI_DOWN) c->tab = (c->tab + 1) % NTABS;
        if (c->tab != was && g_jump.ino) { g_jump.ino = 0; g_view_dirty = 1; }
        if ((key == TG_UI_RIGHT || key == TG_UI_OK) && tg_ui_move(f->it, f->n, 0, 0) >= 0) {
            c->content = 1;
        }
        return key == TG_UI_BACK;
    }
    int *sel = selection(c);
    int on_lines = c->tab == TAB_LOGS && c->page < 0;
    if (on_lines && *sel < log_pills() && pills_key(c, f, key)) {
        anchor_selection(c, f);
        return 0;
    }
    if (key == TG_UI_UP || key == TG_UI_DOWN) {
        int was = *sel;
        *sel = tg_ui_move(f->it, f->n, *sel, key == TG_UI_UP ? -1 : 1);
        if (on_lines && *sel < log_pills() && was >= log_pills()) *sel = c->pill < log_pills() ? c->pill : 0;
        anchor_selection(c, f);
        return 0;
    }
    if (c->page >= 0) return page_key(ui, c, key);
    if (key == TG_UI_LEFT || key == TG_UI_BACK) { c->content = 0; return 0; }
    if (*sel < 0 || (key != TG_UI_OK && key != TG_UI_RIGHT)) return 0;
    if (c->tab == TAB_LOGS && key != TG_UI_OK) return 0;
    if (c->tab == TAB_LOGS) return *sel < log_pills() ? logs_key(ui, *sel) : log_detail(ui, f, *sel);
    if (c->tab == TAB_MODS) {
        c->page = *sel;
        c->field = 0;
        c->follow = -1;
        load_values(&g_mods[*sel]);
        return 0;
    }
    if (key != TG_UI_OK) return 0;
    switch (c->tab) {
    case TAB_HOME: {
        const log_line *l = &g_errors[*sel - f->first_line];
        c->tab = TAB_LOGS;
        g_src = l->src; g_filter[0] = 0; g_view_dirty = 1;   /* the level stays: every level shows errors */
        c->anchor[TAB_LOGS] = g_jump = l->id;
        break;
    }
    case TAB_SYSTEM: return system_key(ui, c, *sel);
    }
    return 0;
}

static void reload_paths(char *flag, char *aside, size_t n) {
    tgc_join(flag, n, TG_PATH_RUN, TG_FILE_RELOAD_REQ);
    tg_request_aside(flag, ".", aside, n);
}

/* What closing hands on is written while the console is still open to say that it failed; it is
 * published once the popup is gone (publish_close). */
static int prepare_close(console_t *c) {
    if (!c->reload) return 1;
    char flag[TGC_PATH_MAX], aside[TGC_PATH_MAX], prefix[TGC_PATH_MAX];
    reload_paths(flag, aside, sizeof flag);
    tgc_join(prefix, sizeof prefix, TG_PATH_RUN, TG_FILE_LAUNCH_AFTER);
    if (tgc_write_str(aside, "settings\n") == 0 &&
        (!c->nafter || tg_request_prepare(prefix, "settings", c->after, strlen(c->after), c->after_req, sizeof c->after_req) == 0))
        return c->ready = 1;
    tgc_log('E', "settings", "cannot prepare the reload: %s", strerror(errno));
    unlink(aside);
    c->note = "Not applied";
    c->failed = 1;
    return 0;
}

/* the apps for the next UI before the reload that brings it up: tgd collects them with it */
static void publish_close(const console_t *c) {
    char flag[TGC_PATH_MAX], aside[TGC_PATH_MAX];
    reload_paths(flag, aside, sizeof flag);
    if (c->ready && *c->after_req && tg_request_publish(c->after_req) < 0)
        tgc_log('E', "settings", "cannot hand the apps to the next UI: %s", strerror(errno));
    if (c->ready && rename(aside, flag) < 0) {
        tgc_log('E', "settings", "cannot request the reload: %s", strerror(errno));
        unlink(aside);
        if (*c->after_req) unlink(c->after_req);   /* else a later, unrelated reload would start them */
    }
    if (*c->launch && tg_request_publish(c->launch) < 0) tgc_log('E', "settings", "cannot start the app: %s", strerror(errno));
}

int main(int argc, char **argv) {
    tgc_log('I', "settings", "start");
    g_sources[0].label = "tinkerglass";
    tgc_join(g_sources[0].path, sizeof g_sources[0].path, TG_PATH_LOG, TG_FILE_LOG);
    g_nsources = 1;
    if (load_schema() < 0) tgc_log('W', "settings", "no settings file in the installed version");
    for (int i = 0; i < g_nmods; i++) load_values(&g_mods[i]);
    load_apps();
    link_apps();
    sort_mods();
    sort_home();
    tg_ui *ui = tg_ui_open_popup("settings");
    if (!ui) return 1;
    console_t c = { .page = -1, .follow = -1, .action = ACT_NONE };
    tg_ui_key_sounds(ui);
    if (argc == 2 && !strcmp(argv[1], "--console-key")) tg_ui_key_sound(ui, TG_UI_OK);
    remember_load(&c);
    frame_t frame;
    int draw = 1;
    refresh(ui, &c);
    int64_t polled = tgc_mono_ms();
    for (;;) {
        if (draw) render(ui, &c, &frame);
        int interval = refresh_interval();
        int64_t elapsed = tgc_mono_ms() - polled;
        int timeout = c.note ? NOTE_MS : elapsed < interval ? interval - (int)elapsed : 0;
        int key = tg_ui_key(ui, timeout);
        draw = c.note != NULL;
        c.note = NULL; c.failed = 0;
        if (key != TG_UI_NONE) {
            if (handle_key(ui, &c, &frame, key) && (prepare_close(&c) || key == TG_UI_EXIT)) {
                break;
            }
            draw = 1;
            g_drawn = 0;   /* a dialog, dropdown or detail may have drawn over the canvas */
        }
        if (key == TG_UI_NONE || tgc_mono_ms() - polled >= interval) {
            draw |= refresh(ui, &c);
            polled = tgc_mono_ms();
        }
    }

    if (c.action == ACT_REBOOT) {
        tg_ui_message(ui, "Rebooting…", NULL);
        tg_ui_present(ui);
        usleep(1500000);
    } else if (c.action == ACT_POWER_OFF) {
        tg_ui_message(ui, "Powering off…", NULL);
        tg_ui_present(ui);
        usleep(1500000);
    } else if (c.action == ACT_STOP) {
        tg_ui_message(ui, "Stopping mods…", NULL);
        tg_ui_present(ui);
        usleep(800000);
    } else if (c.action == ACT_OFF) {
        tg_ui_message(ui, "Turning off…", NULL);
        tg_ui_present(ui);
        usleep(800000);
    } else if (c.action == ACT_STOP_ONLY) {
        tg_ui_message(ui, "Stopping mods…", "The switch that keeps tinkerglass off at power-on could not be set.");
        tg_ui_present(ui);
        usleep(2500000);
    } else if (c.reload) {
        tg_ui_message(ui, "Applying…", NULL);
        tg_ui_present(ui);
        usleep(600000);
    }
    remember_save(&c);
    tg_ui_close(ui);
    publish_close(&c);
    return 0;
}
