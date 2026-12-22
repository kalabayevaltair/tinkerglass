/* Host driver for core.menu: its menu-file lines and its launch requests (tg_request.h), one
 * worker turn at a time, with a writer that leaves a request while the worker reads another.
 * argv: <request prefix> <app>; the app is the run of every line added. stdin, one per line:
 *   line <menu line, "|" for a tab>   add an entry from the menu file: "added", "bad" or "full"
 *   more <id>     whether the entry goes into the More menu: "more 1" or "more 0"
 *   put <line>    a writer's request
 *   from <writer> <line>   that writer's request (the console is "settings", its key core.display's "display")
 *   race <line>   a writer's request, left while the next take reads one
 *   shrink <w> <h> <maxw> <maxh> <RRGGBBAA>...   scales that icon: "<w> <h> <RRGGBBAA>..."
 *   take          one turn of the worker; "taken"
 *   stale         what the UI's start does: drop all there is, unread; "taken"
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static ssize_t racing_read(int fd, void *buf, size_t n);
#define read racing_read
#include "../menu.c"
#undef read

static char g_race[512], g_app[300];

static void put_from(const char *writer, const char *line) {
    char text[512], path[TG_REQUEST_PATH];   /* what the worker reads of one request */
    int len = snprintf(text, sizeof text, "%s\n", line);
    if (len < 0 || len >= (int)sizeof text || tg_request_put(g_launch, writer, text, (size_t)len, path, sizeof path) < 0)
        printf("put failed\n");
}

static void put(const char *line) { put_from("test", line); }

static ssize_t racing_read(int fd, void *buf, size_t n) {
    ssize_t r = read(fd, buf, n);
    if (*g_race) {
        put(g_race);
        g_race[0] = 0;
    }
    return r;
}

static void fake_log(char level, const char *comp, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "%c %s ", level, comp);
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
}

static int fake_path(int kind, const char *mod, char *out, int n) {
    (void)kind; (void)mod;
    return snprintf(out, (size_t)n, "/tmp");
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    static const tg_host host = { .sdk = TG_SDK_VERSION, .mod_id = "core.menu", .log = fake_log, .path = fake_path };
    H = &host;
    snprintf(g_launch, sizeof g_launch, "%s", argv[1]);
    snprintf(g_app, sizeof g_app, "%s", argv[2]);
    build_app_env();
    static char line[128 * 1024];   /* a 104x104 icon is one line */
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        if (!strncmp(line, "line ", 5)) {
            for (char *c = line; *c; c++) if (*c == '|') *c = '\t';
            int r = add_menu_line(line + 5);
            /* the file's run is install-relative; the test's app is anywhere */
            if (r > 0) snprintf(g_slots[g_nslots - 1].run, sizeof g_slots[0].run, "%s", g_app);
            printf("%s\n", r > 0 ? "added" : r == 0 ? "bad" : "full");
        } else if (!strncmp(line, "more ", 5)) {
            int on = -1;
            for (int i = 0; i < g_nslots; i++) if (!strcmp(g_slots[i].id, line + 5)) on = in_more_menu(&g_slots[i]);
            printf("more %d\n", on);
        } else if (!strncmp(line, "shrink ", 7)) {
            char *save = NULL, *t = strtok_r(line + 7, " ", &save);
            int n[4] = { 0 };
            for (int i = 0; i < 4 && t; i++, t = strtok_r(NULL, " ", &save)) n[i] = atoi(t);
            for (int i = 0; t; i++, t = strtok_r(NULL, " ", &save)) {
                unsigned long v = strtoul(t, NULL, 16);
                for (int c = 0; c < 4; c++) g_icon_buf[i * 4 + c] = (unsigned char)(v >> (24 - 8 * c));
            }
            shrink_icon(g_icon_buf, &n[0], &n[1], n[2], n[3]);
            printf("%d %d", n[0], n[1]);
            for (int i = 0; i < n[0] * n[1]; i++)
                printf(" %02x%02x%02x%02x", g_icon_buf[i * 4], g_icon_buf[i * 4 + 1], g_icon_buf[i * 4 + 2], g_icon_buf[i * 4 + 3]);
            printf("\n");
        } else if (!strncmp(line, "put ", 4)) put(line + 4);
        else if (!strncmp(line, "from ", 5) && strchr(line + 5, ' ')) {
            char *writer = line + 5, *rest = strchr(writer, ' ');
            *rest++ = 0;
            put_from(writer, rest);
        } else if (!strncmp(line, "race ", 5)) snprintf(g_race, sizeof g_race, "%s", line + 5);
        else if (!strcmp(line, "take") || !strcmp(line, "stale")) {
            if (!strcmp(line, "take")) take_requests();
            else tg_request_drop(g_launch);
            printf("taken\n");
        }
        fflush(stdout);
    }
    return 0;
}
