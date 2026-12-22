/*
 * tg_ui — a small toolkit for full-screen apps on the goggles. A mod uses it by
 * adding "use": ["ui"] to a program in mod.json.
 *
 * While open, the app owns the screen and the buttons:
 *   - pixels: the app draws into a 1920x1080 BGRA canvas; tg_ui_present()
 *     converts it to NV12 and pushes it to the video plane, with the stock GUI
 *     hidden through core.display's lease (the GUI comes back when the app
 *     closes or dies);
 *   - buttons: the app reads the goggles' keys; the hidden GUI doesn't get
 *     them (grabbed where allowed, else filtered by core.display);
 *     tg_ui_key() returns them by name (the joystick's mirrored codes are
 *     handled through the contract's key map);
 *   - screenshots: `tg dev snap` gets the canvas while the app is in front.
 *
 * It runs outside dji_glasses: a crash ends the app, not the stock UI. Colors
 * are 0xAARRGGBB. Host builds (-DTG_HOST) render into files instead (tests).
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_UI_H_INCLUDED
#define TG_UI_H_INCLUDED

#include <stdint.h>
#include "icons.h"
#include "tg_palette.h"

#define TG_UI_W 1920
#define TG_UI_H 1080

enum tg_ui_key {
    TG_UI_NONE = 0,
    TG_UI_UP, TG_UI_DOWN, TG_UI_LEFT, TG_UI_RIGHT,
    TG_UI_OK,         /* joystick press */
    TG_UI_BACK,       /* back button click */
    TG_UI_EXIT,       /* back held 1.5 s, or a stop signal: leave the app */
};

enum tg_ui_font { TG_FONT_BODY, TG_FONT_STRONG, TG_FONT_SMALL, TG_FONT_TITLE, TG_FONT_MONO, TG_FONT_COUNT };

typedef struct tg_ui tg_ui;

/* Take the screen and the buttons. `app` names the log component. NULL (and a
 * log line) if the display, the lease or the fonts are unavailable. */
tg_ui *tg_ui_open(const char *app);
/* A popup instead: an opaque card with rounded corners over most of the screen, shown by the UI
 * itself (core.display), which stays visible and live around it;
 * the buttons are the app's as with tg_ui_open. Draw with the same calls (the
 * canvas starts transparent; tg_ui_pane and tg_ui_message draw the card). Falls back to
 * tg_ui_open's full screen when core.display can't show popups. */
tg_ui *tg_ui_open_popup(const char *app);
/* A popup of any size at (x, y), e.g. a bar at the screen's foot. Nothing is drawn for it: the
 * canvas outside the rectangle is never shown, inside it starts transparent. No full-screen
 * fallback: NULL when core.display can't show it (or the rectangle is off the screen). */
tg_ui *tg_ui_open_popup_at(const char *app, int x, int y, int w, int h);
/* Draw only: the fonts and a transparent canvas, no screen, no buttons, no lease, no stop signal
 * handlers. For pictures the app publishes itself, e.g. the overlay card's frames (tg_popup.h,
 * files.overlay): tg_ui_present shows nothing and returns -1, tg_ui_key returns TG_UI_EXIT at once.
 * Pixels are straight alpha: publish them with tg_popup_write_card(..., premultiplied = 0).
 * NULL if the fonts are unavailable. */
tg_ui *tg_ui_open_canvas(const char *app);
/* Give everything back; the stock GUI shows again. */
void tg_ui_close(tg_ui *ui);
/* Palette must outlive ui; NULL restores the toolkit's original colors. */
void tg_ui_set_palette(tg_ui *ui, const tg_palette *palette);
/* Style must outlive ui; NULL restores the toolkit's own shapes. */
void tg_ui_set_style(tg_ui *ui, const tg_style *style);
/* Sync ui's palette, and style if the file has one, from the shared palette file
 * (<run>/ui/palette). A file without a style, or no file, restores the toolkit's shapes only
 * where they came from a file: a style from tg_ui_set_style stays. Invalid files keep the
 * last good ones. Returns 1 if the active palette or style changed, 0 otherwise. */
int tg_ui_load_palette(tg_ui *ui);
/* Read the palette and style in effect, for apps that draw their own screens: a role's color
 * (the theme's, or the toolkit's own), the corner radius the style asks for (the style's
 * square percentage shrinks it, 100 gives 0), and the style itself (NULL: the toolkit's own look). */
uint32_t tg_ui_color(const tg_ui *ui, int role);
int tg_ui_corner(const tg_ui *ui, int radius);
const tg_style *tg_ui_style(const tg_ui *ui);

uint32_t *tg_ui_pixels(tg_ui *ui);                /* canvas, TG_UI_W x TG_UI_H */
int tg_ui_present(tg_ui *ui);                     /* 0 ok */
/* Next key, waiting up to timeout_ms (-1 = forever). TG_UI_NONE on timeout. */
int tg_ui_key(tg_ui *ui, int timeout_ms);
/* Enable key sounds through the stock UI, including any installed sounds mod. */
void tg_ui_key_sounds(tg_ui *ui);
/* Play the opening key sound when the key was handled before opening the UI. */
void tg_ui_key_sound(tg_ui *ui, int key);

/* ---- drawing ---------------------------------------------------------- */
void tg_ui_gradient(tg_ui *ui, uint32_t top, uint32_t bottom);
void tg_ui_rect(tg_ui *ui, int x, int y, int w, int h, int radius, uint32_t argb);
void tg_ui_outline(tg_ui *ui, int x, int y, int w, int h, int radius, int width, uint32_t argb);
/* Text (UTF-8; unknown characters draw as '?'); y is the top of the line.
 * Returns the advance width. */
int tg_ui_text(tg_ui *ui, int font, int x, int y, const char *s, uint32_t argb);
int tg_ui_text_width(tg_ui *ui, int font, const char *s);
int tg_ui_line_height(tg_ui *ui, int font);

/* ---- the two-pane screen ------------------------------------------------ */
enum tg_ui_item_kind {
    TG_ITEM_SUBMENU,
    TG_ITEM_TOGGLE,
    TG_ITEM_CHOICE,
    TG_ITEM_SLIDER,
    TG_ITEM_ACTION,
    TG_ITEM_HEADER,
    TG_ITEM_PICKER,
    TG_ITEM_HERO,         /* a compact live card: consecutive heroes share the row */
    TG_ITEM_LIVE,         /* one line of a status list: icon, label, reading; not selectable */
    TG_ITEM_ROW,          /* a slim reading: icon, label, value, tag; not selectable */
    TG_ITEM_ALERT,        /* a slim selectable line: level chip, text, time, an open chevron */
    TG_ITEM_NOTE,         /* a slim non-selectable line of text */
    TG_ITEM_FILTER,       /* a pill in the pane's filter strip; label is the current choice */
    TG_ITEM_BAR,          /* the apply bar, pinned under the pane's content */
    TG_ITEM_LOG,          /* label is the text, value the time, level the severity */
};
typedef struct {
    const char *label;
    const char *detail;   /* second line or NULL */
    const char *value;
    int kind;
    int pos, min, max;    /* slider only: the bar shows pos within min..max */
    int icon, level;      /* status glyph and signal strength; log severity on a log row */
    uint32_t dot;
    int danger;
    const char *tag;      /* a small chip beside the label ("live", "1 watching") or NULL */
} tg_ui_item;

#define TG_UI_DOT_GREY  0xff6b7b7eu
#define TG_UI_DOT_GREEN 0xff3ec46du
#define TG_UI_DOT_AMBER 0xffffb020u
#define TG_UI_DOT_RED   0xffe5484du
#define TG_UI_DOT_BLUE  0xff3b8cf6u

int tg_ui_move(const tg_ui_item *items, int n, int sel, int dir);
/* A centred message on the standard background (e.g. "Applying…"). */
void tg_ui_message(tg_ui *ui, const char *title, const char *text);

typedef struct {
    const char *label;
    int icon;
    uint32_t dot;         /* a status dot before the label, 0 for none */
    const char *value;    /* small text at the tile's right (a count, "up") or NULL */
} tg_ui_tab;

typedef struct {
    const char *label;
    const char *value;
    uint32_t dot;
} tg_ui_line;

typedef struct {
    const char *title;
    const char *note;     /* transient result, e.g. "Applied" */
    int note_failed;      /* draws the note red (e.g. "Not applied") */
    const char *status;   /* Home uptime and storage */
} tg_ui_head;

typedef struct {
    const tg_ui_tab *tabs;
    int ntabs, tab;
    int focus;            /* 0 the rail takes the keys, 1 the content */
    int dim_rail;         /* a page over the rail: it is shown but not reachable */
    tg_ui_head head;
    const tg_ui_line *live;  /* up to two live lines at the rail's foot */
    int nlive;
    const tg_ui_item *items;
    int n, sel;
    int pinned;           /* the last `pinned` items (before a trailing bar): read-only rows held at the pane's foot,
                           * above the bar, while the rows above them scroll; they scroll too if they need over half */
    const char *hint;     /* after the key hint, e.g. "BACK  close" */
} tg_ui_screen;

/* Draw a screen: a rail of categories and the live content of the focused one. Clears the
 * canvas and draws the card. */
void tg_ui_pane(tg_ui *ui, const tg_ui_screen *s);
/* A list under the selected row of the last tg_ui_pane; returns the chosen index, -1 on Back, -2 on exit. */
int tg_ui_dropdown(tg_ui *ui, const char *title, const char *const *options, int n, int current);
/* A modal with all of `text`, wrapped, under `title`; Up and Down scroll, OK or Back closes it. `level` colours the
 * title like a log row (0 plain, 1 warning, 2 error). '\n' breaks a line, an empty one a paragraph. 1 when OK closed
 * it, 0 when Back or Left did, -1 on exit. */
int tg_ui_detail(tg_ui *ui, const char *title, const char *text, int level);
/* A modal over the last screen: 1 for `ok`, 0 for `alt` (or Back), -1 on exit. `text` is at most three lines,
 * wrapped; '\n' breaks a line too, but the height is fixed, so keep it to a paragraph. */
int tg_ui_dialog(tg_ui *ui, const char *title, const char *text, const char *ok, const char *alt, int danger);

#endif
