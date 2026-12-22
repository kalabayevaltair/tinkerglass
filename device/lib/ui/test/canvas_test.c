// SPDX-License-Identifier: AGPL-3.0-or-later
/* tg_ui_open_canvas on the host: prints what it found, one line, for canvas.test.ts. */
#include <stdio.h>
#include <string.h>

#include "tg_ui.h"

static size_t drawn(const uint32_t *px) {
    size_t n = 0;
    for (size_t i = 0; i < (size_t)TG_UI_W * TG_UI_H; i++) n += px[i] != 0;
    return n;
}

int main(void) {
    tg_ui *ui = tg_ui_open_canvas("canvas-test");
    if (!ui) { puts("open failed"); return 1; }
    const uint32_t orig_accent = tg_ui_color(ui, TG_PAL_ACCENT);
    const int orig_corner = tg_ui_corner(ui, 40);
    const int orig_styled = tg_ui_style(ui) != NULL;
    tg_palette pal = { .color = { [TG_PAL_ACCENT] = 0xff112233u, [TG_PAL_TEXT] = 0xff445566u } };
    tg_style sty = { .square = 50 };
    tg_ui_set_palette(ui, &pal);
    tg_ui_set_style(ui, &sty);
    printf("palette=%06x/%06x corner=%d/%d styled=%d/%d invalid=%u\n", orig_accent & 0xffffffu, tg_ui_color(ui, TG_PAL_ACCENT) & 0xffffffu,
           orig_corner, tg_ui_corner(ui, 40), orig_styled, tg_ui_style(ui) != NULL, tg_ui_color(ui, -1));
    tg_ui_set_palette(ui, NULL);
    tg_ui_set_style(ui, NULL);
    size_t blank = drawn(tg_ui_pixels(ui));
    int w = tg_ui_text(ui, TG_FONT_MONO, 10, 10, "LINK 90 %", 0xffffffffu);
    tg_ui_rect(ui, 10, 100, 40, 20, 4, 0x80ff0000u);
    const uint32_t half = tg_ui_pixels(ui)[110 * TG_UI_W + 30];
    printf("blank=%zu text_w=%d drawn=%d half_alpha=%u present=%d key=%d\n", blank, w > 0, drawn(tg_ui_pixels(ui)) > 0,
           half >> 24, tg_ui_present(ui), tg_ui_key(ui, -1) == TG_UI_EXIT);
    tg_ui_close(ui);
    return 0;
}
