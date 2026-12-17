/* SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "tgc.h"
#include "index.h"

const char *idx_label_context(const char *key) {
    if (!strcmp(key, "exec")) return TG_LABEL_EXEC;
    if (!strcmp(key, "lib")) return TG_LABEL_LIB;
    if (!strcmp(key, "file")) return TG_LABEL_FILE;
    if (!strcmp(key, "config")) return TG_LABEL_CONFIG;
    return NULL;
}

void idx_free(idx_t *x) {
    free(x->files);
    x->files = NULL;
}

const idx_file *idx_find(const idx_t *x, const char *relpath) {
    for (int i = 0; i < x->nfiles; i++)
        if (!strcmp(x->files[i].path, relpath)) return &x->files[i];
    return NULL;
}

void idx_dirname(const idx_t *x, char *out, int n) {
    snprintf(out, (size_t)n, "v%s-%s", x->version, x->id);
}

static int is_hex(const char *s, size_t len) {
    if (strlen(s) != len) return 0;
    for (; *s; s++)
        if (!((*s >= '0' && *s <= '9') || (*s >= 'a' && *s <= 'f'))) return 0;
    return 1;
}

#define FAIL(...) do { snprintf(err, (size_t)errlen, __VA_ARGS__); goto bad; } while (0)

static int idx_load_ex(idx_t *x, const char *path, int check_sdk, char *err, int errlen) {
    memset(x, 0, sizeof *x);
    x->files = calloc(IDX_MAX_FILES, sizeof(idx_file));
    if (!x->files) { snprintf(err, (size_t)errlen, "out of memory"); return -1; }
    FILE *f = fopen(path, "re");
    if (!f) { snprintf(err, (size_t)errlen, "cannot open index"); idx_free(x); return -1; }

    char line[1024];
    int lineno = 0, have_header = 0;
    while (fgets(line, sizeof line, f)) {
        lineno++;
        size_t len = strlen(line);
        if (len == sizeof line - 1 && line[len - 1] != '\n') FAIL("line %d too long", lineno);
        if (len && line[len - 1] == '\n') line[--len] = 0;
        if (!len) continue;
        char *tok[8], *save = NULL, *s;
        int nt = 0;
        for (s = strtok_r(line, " ", &save); s && nt < 8; s = strtok_r(NULL, " ", &save)) tok[nt++] = s;
        if (s) FAIL("line %d: too many fields", lineno);
        if (!nt) continue;                      /* spaces only */

        if (!have_header) {
            if (nt != 2 || strcmp(tok[0], "tinkerglass-index") || atoi(tok[1]) != TG_INDEX_FORMAT)
                FAIL("not an index of format %d", TG_INDEX_FORMAT);
            have_header = 1;
            continue;
        }
        const char *t = tok[0];
        if (!strcmp(t, "version") && nt == 2) {
            if (!tgc_valid_token(tok[1], IDX_TOKEN - 1) || x->version[0]) FAIL("line %d: bad version", lineno);
            snprintf(x->version, sizeof x->version, "%s", tok[1]);
        } else if (!strcmp(t, "id") && nt == 2) {
            if (!is_hex(tok[1], 8) || x->id[0]) FAIL("line %d: bad id", lineno);
            snprintf(x->id, sizeof x->id, "%s", tok[1]);
        } else if (!strcmp(t, "sdk") && nt == 2) {
            if (x->sdk[0] || !tgc_valid_token(tok[1], IDX_TOKEN - 1)) FAIL("line %d: bad SDK version", lineno);
            snprintf(x->sdk, sizeof x->sdk, "%s", tok[1]);
        } else if (!strcmp(t, "file") && nt == 6) {
            if (x->nfiles >= IDX_MAX_FILES) FAIL("too many files");
            if (!tgc_valid_relpath(tok[1])) FAIL("line %d: bad path", lineno);
            if (idx_find(x, tok[1])) FAIL("line %d: duplicate path", lineno);
            char *end;
            unsigned long mode = strtoul(tok[2], &end, 8);
            if (*end || (mode & ~0755UL)) FAIL("line %d: bad mode", lineno);
            if (!idx_label_context(tok[3])) FAIL("line %d: bad label", lineno);
            if (!is_hex(tok[4], 64)) FAIL("line %d: bad sha256", lineno);
            long long size = strtoll(tok[5], &end, 10);
            if (*end || size < 0) FAIL("line %d: bad size", lineno);
            idx_file *fe = &x->files[x->nfiles++];
            snprintf(fe->path, sizeof fe->path, "%s", tok[1]);
            fe->mode = (unsigned)mode;
            snprintf(fe->label, sizeof fe->label, "%s", tok[3]);
            snprintf(fe->sha, sizeof fe->sha, "%s", tok[4]);
            fe->size = size;
        } else if (!strcmp(t, "preload") && nt == 2) {
            if (x->npreload >= IDX_MAX_PRELOAD) FAIL("too many preloads");
            snprintf(x->preload[x->npreload++], sizeof x->preload[0], "%s", tok[1]);
        } else if (!strcmp(t, "mod") && nt == 4) {
            if (x->nmods >= IDX_MAX_MODS) FAIL("too many mods");
            if (!tgc_valid_token(tok[1], IDX_TOKEN - 1) || !tgc_valid_token(tok[2], IDX_TOKEN - 1) ||
                !tgc_valid_token(tok[3], 15))
                FAIL("line %d: bad mod", lineno);
            idx_mod *m = &x->mods[x->nmods++];
            snprintf(m->id, sizeof m->id, "%s", tok[1]);
            snprintf(m->version, sizeof m->version, "%s", tok[2]);
            snprintf(m->kind, sizeof m->kind, "%s", tok[3]);
        } else if (!strcmp(t, "dir") && nt == 2) {
            if (x->ndirs >= IDX_MAX_MODS || !tgc_valid_token(tok[1], IDX_TOKEN - 1) || tok[1][0] == '.')
                FAIL("line %d: bad dir", lineno);
            snprintf(x->dirs[x->ndirs++], sizeof x->dirs[0], "%s", tok[1]);
        } else if ((!strcmp(t, "boot_rc") || !strcmp(t, "rc")) && nt == 2) {
            if (x->rc[0]) FAIL("line %d: duplicate boot_rc", lineno);
            snprintf(x->rc, sizeof x->rc, "%s", tok[1]);
        } else {
            FAIL("line %d: unknown record '%s'", lineno, t);
        }
    }
    fclose(f);
    f = NULL;
    if (!have_header) FAIL("empty index");
    if (!x->version[0] || !x->id[0]) FAIL("missing version or id");
    if (!x->sdk[0]) FAIL("missing SDK version");
    if (check_sdk && strcmp(x->sdk, TG_SDK_VERSION) != 0) FAIL("index SDK %s, runtime SDK %s", x->sdk, TG_SDK_VERSION);
    if (x->npreload < 1 || strcmp(x->preload[0], TG_FILE_LOADER)) FAIL("first preload must be the loader");
    for (int i = 0; i < x->npreload; i++)
        if (!idx_find(x, x->preload[i])) FAIL("preload %s not in files", x->preload[i]);
    if (!idx_find(x, TG_FILE_TGD)) FAIL("index lacks %s", TG_FILE_TGD);
    if (x->rc[0] && !idx_find(x, x->rc)) FAIL("boot_rc %s not in files", x->rc);
    return 0;
bad:
    if (f) fclose(f);
    idx_free(x);
    return -1;
}

int idx_load(idx_t *x, const char *path, char *err, int errlen) {
    return idx_load_ex(x, path, 1, err, errlen);
}

int idx_load_any_sdk(idx_t *x, const char *path, char *err, int errlen) {
    return idx_load_ex(x, path, 0, err, errlen);
}
