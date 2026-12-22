/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* For each "key<TAB>value" line on stdin: "<rc><TAB><stored form>" from tgc_cfg_normalize with the
 * field of mod argv[1] in the installed settings file ($TG_ROOT), or "-" for a key it does not have. */
#include <stdio.h>
#include <string.h>

#include "tgc.h"

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    char line[512];
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        char *value = strchr(line, '\t');
        if (!value) return 2;
        *value++ = 0;
        tgc_cfg_field f;
        if (!tgc_cfg_field_get(argv[1], line, &f)) {
            puts("-");
            continue;
        }
        char out[TGC_CFG_VALUE];
        int rc = tgc_cfg_normalize(&f, value, out, sizeof out);
        printf("%d\t%s\n", rc, out);
    }
    return 0;
}
