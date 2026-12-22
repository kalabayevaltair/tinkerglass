# osd_fonts

Choose the typefaces of the OSD. Two parts, each with its own settings, that work independently:

- **The flight controller's overlay** (`font`, `icons`): what a Betaflight or INAV flight shows
  (`410 MA/h/KM`, `fly mn`, `ALT 32 M`, `LQ`, `km/h`, the battery and the signal bars).
- **The goggles' own readouts** (`goggles_font`): the voltage, battery, timer and bitrate the
  goggles draw themselves.

Both are drawn by different paths of the UI, so the mod has one hook for each (`osd_fonts.c`,
`goggles_font.c`). The rest of the UI is not touched, and nothing is written to disk.

## The flight controller's overlay

That overlay is not text the goggles rasterise: it is a character grid drawn from four bitmap font
atlases, `MxDisplayPort{BF,INAV}{HD,Auto}Font`. Each is a 16-column sheet of cells whose index is
`code = row*16 + col`; which one is used depends on the goggles' *Canvas layout* (30×16 default,
53×20 HD) and *FC type* (BF / INAV) settings. This mod serves its own sheets in their place.

**The typeface and the symbols are two settings.** A sheet holds the ASCII cells (0x20–0x5F) and
the symbol cells (units, batteries, arrows, artificial horizon); the mod takes the first from the
text layer and everything else from the icons layer, and composes them when the goggles ask for an
atlas. That is why the two choices do not multiply into files.

| `font=` | Text from | Licence |
|---|---|---|
| `auto` (default) | the canvas's own set: Betaflight's art on the BF canvas, INAV's on the INAV canvas | GPL-3.0 |
| `inav` | INAV's digital OSD set, 36×54 native (1:1 on HD, 1.222× on Auto) | GPL-3.0 |
| `betaflight`, `clarity`, `default`, `bold`, `digital`, `large`, `vision` | Betaflight's MAX7456 fonts, 12×18 at an integer 3× | GPL-3.0 |
| `atkinson` | Atkinson Hyperlegible, rasterised at DJI's cap | SIL OFL 1.1 |
| `uploaded` | your own font, converted in the app | user's |
| `dji` | DJI's own typeface, read from the running UI (nothing of it is stored) | — |

| `icons=` | Symbols from |
|---|---|
| `auto` (default) | the canvas's own set |
| `betaflight` / `inav` | that set's symbols, on both canvases (mapped by meaning) |
| `dji` | DJI's own art, read from the running UI — nothing of it is redistributed |
| `dji` + `font=dji` | nothing served: the OSD stays exactly stock |

`font=auto icons=auto` is what a flight wants and the default. Betaflight's 12×18 art is one bit
per pixel, so it can only be scaled by an integer factor: its cap comes out at 24 px against
DJI's 28 (HD), crisp and a little smaller. INAV's art is antialiased and shipped at exactly the HD
cell size, so it is placed 1:1 — the first packs upscaled the 24×36 art and looked soft.

The goggles' own UI and its icons are not touched; its four `DuFontOSD*` text faces are the
second part, below.

On the goggles, with an aircraft sending a Betaflight OSD (`tg dev snap`, the air unit idle so
the video is black):

| | |
|---|---|
| ![DJI's own atlas](screenshots/stock.png) | ![font=auto icons=auto](screenshots/auto.png) |
| DJI's (`font=dji icons=dji`) | `auto` (default): Betaflight's own art on the BF canvas |
| ![font=inav](screenshots/inav.png) | ![font=atkinson icons=inav](screenshots/atkinson-inav-symbols.png) |
| `font=inav`: INAV's text, Betaflight's symbols | `font=atkinson icons=inav` |

### Changing it

`font` and `icons` are **live**: a new choice costs no UI restart and shows on the next frame. The
mod asks the DisplayPort view to re-read its atlas and hands it a new one, so the engine decodes it
afresh instead of reusing the surfaces it made from the old. Only while there is no view — no
flight controller has sent an OSD since the UI started, or its OSD session has ended — does the
change land with the next OSD session instead.

In the app, the card's first section has the two dropdowns and a converter: pick any `.ttf`/`.otf`, it is
rasterised into a text layer here (the goggles cannot rasterise a font) and uploaded as
`uploaded`.

### Building an atlas

The art comes from the two configurators (both GPL-3.0). Fetch them once, at the commits the
files in `assets/` are built from:

```sh
for r in iNavFlight/inav-configurator:95504dcea167685e2f9adb08f5f17d6ff1a7462f \
         betaflight/betaflight-configurator:6217355e08dec272de5c2fae43bae7427ca78377; do
  dir=$(basename ${r%:*})
  git clone --filter=blob:none --sparse https://github.com/${r%:*}
  git -C $dir sparse-checkout set resources/osd
  git -C $dir checkout ${r#*:}
done
```

```sh
INAV=inav-configurator/resources/osd/digital/default
BF=betaflight-configurator/resources/osd/1

python3 mods/osd_fonts/gen_dpf.py --inav $INAV --layer text  --out mods/osd_fonts/assets/text-inav.dpf
python3 mods/osd_fonts/gen_dpf.py --inav $INAV --layer icons --out mods/osd_fonts/assets/icons-inav.dpf
python3 mods/osd_fonts/gen_dpf.py --bf $BF/betaflight.mcm --layer icons --out mods/osd_fonts/assets/icons-betaflight.dpf
for f in betaflight clarity default bold digital large vision; do
  python3 mods/osd_fonts/gen_dpf.py --bf $BF/$f.mcm --layer text --out mods/osd_fonts/assets/text-$f.dpf
done
python3 mods/osd_fonts/gen_dpf.py --inav $INAV --layer text \
    --ttf device/lib/ui/font/AtkinsonHyperlegible-Regular.ttf \
    --out mods/osd_fonts/assets/text-atkinson.dpf

python3 mods/osd_fonts/test_dpf.py mods/osd_fonts/assets/*.dpf    # parses like the mod, decodes every sheet
```

`--layer text` writes a **sparse** layer: only the four rows that hold codes 0x20–0x5F, and only
the two BF sheets (the ASCII cells are the same on both canvases, the loader falls back by cell
size). That is 10–30× less pixel data than a full sheet — the whole `.dpf` set is ~520 KB.
`--layer icons` writes the symbol cells of all four sheets. Without `--layer` you get a complete
pack (what the app's converter does not produce; it makes a text layer).

`gen_dpf.py --preview out.png` also writes the BF HD sheet as PNG, which is the quickest way
to see what a pack will look like.

```sh
tg dev build --only=osd_fonts
tg dev push osd_fonts                    # reload the UI (no reboot)
```

Verified on the goggles with an aircraft sending a Betaflight OSD: the text and symbol layers
compose into full atlases (576×540 HD, 704×660 Auto), `font` and `icons` switch live, back to DJI's
included, and DJI's own UI stays as it is. The INAV canvas has not been tried on hardware yet.
Without an aircraft the goggles never ask for an atlas — the mod then logs `ready: …` and nothing
else — and when they do ask, they load **both** canvases (BFAuto and BFHD) even with a single
canvas selected.

The composition is also host-tested (`test/pack.test.ts` runs `dpf.h`, the code the mod uses,
against every bundled layer and against damaged files); a text layer whose cells do not match the
atlas, or any pack that does not parse, leaves DJI's atlas in place.

## The goggles' own readouts

The four stock OSD text faces (`DuFontOSDFontSize22/26/32/38`) are bitmap resources compiled into
the UI library. The renderer asks its font engine for each glyph through exported functions, so
`goggles_font.c` answers three of them and passes everything else through:

| Hook | Ours | Otherwise |
|---|---|---|
| `EwFntGetGlyphMetrics` | our glyph's ink, **DJI's advance** | passthrough |
| `EwFntIsGlyphAvailable` | yes for the codepoints we ship | passthrough |
| `EwFntLoadGlyph` | copy 8-bit coverage into the renderer's surface | passthrough |

Two rules make it safe:

- **Layout is DJI's.** The advance (and the horizontal placement of the ink inside it) comes from
  the stock face, only the shapes are ours. Serving our own advances made text wider than the
  space the OSD reserved, and Embedded Wizard then started shrinking and redrawing the label.
- **Anything we do not have stays DJI's.** Missing codepoints, DJI's OSD icons (separate bitmap
  objects, not glyphs) and every other UI font fall through untouched, so nothing turns into
  tofu. `goggles_font=dji` serves nothing at all and is byte-identical to stock.

![goggles_font=dji, atkinson, inav on the goggles](screenshots/goggles-dji-atkinson-inav.png)

*`goggles_font=dji`, `atkinson`, `inav` on the goggles (`tg dev snap`): the readouts change, their
spacing, DJI's icons and the popup's UI font do not.*

| `goggles_font=` | Source | Licence |
|---|---|---|
| `dji` (default) | DJI's own faces, nothing served | — |
| `inav` | INAV's 24×36 character set (`resources/osd/digital/default/24x36`) | GPL-3.0 |
| `atkinson` | Atkinson Hyperlegible | SIL OFL 1.1 |
| `uploaded` | `data/osd_fonts/osd_fonts.ofa`, written by the app | yours |

The INAV/Betaflight character sets are **uppercase only** — 0x20–0x5F is text and 0x60–0xFF is
symbols — so lowercase codepoints are served with the uppercase glyph, and nothing above 0x5F is
taken from the pack. Their cap height (22 px) is native for the OSD 32 px and 38 px faces and is
scaled for 22 and 26.

`goggles_font` is **not live**: the atlas is read when the UI starts, so a change reloads the UI
(about a second). In the app, the card's second section converts any `.ttf`/`.otf` in the browser
(`web/ofa.ts`, the same sizing as `gen_ofa.py --ttf`) or takes a ready `.ofa`, uploads it and
chooses `uploaded`.

### The .ofa atlas

One file holds all four faces:

```
u32 magic "OFA1", u16 version 1, u16 faces (4)          faces are 22, 26, 32, 38 in that order
faces × { u16 ascent, u16 descent, u16 glyphs, u16 0, u32 rec_off, u32 blob_off }
per face: glyphs × 16 B, sorted by code { u16 code, i16 ox, i16 oy, u8 w, u8 h, u8 advance, u8 0, u8 0, u8 0, u32 off }
8-bit coverage per glyph at blob_off + off, w × h, row-major
```

The mod uses a file only if every record and every glyph lies inside it and the codes are sorted
([ofa.h](ofa.h), host-tested in `test/ofa.test.ts` with the bundled atlases, the app's converter
output and damaged files); anything else leaves DJI's faces in place.

The bundled atlases are built offline (needs Pillow) from a TrueType file or INAV's PNG set, with
the inav-configurator checkout from above:

```sh
python3 mods/osd_fonts/gen_ofa.py --inav inav-configurator/resources/osd/digital/default/24x36
python3 mods/osd_fonts/gen_ofa.py --ttf device/lib/ui/font/AtkinsonHyperlegible-Regular.ttf \
    --out mods/osd_fonts/assets/goggles-atkinson.ofa
```

```sh
tg config osd_fonts goggles_font=inav|atkinson|dji     # reloads the UI
```

Validated on the goggles (fw 01.00.1600) with the bundled atlases, before this part and the
overlay's shared one library: the OSD readouts draw in the chosen typeface with DJI's spacing,
DJI's icons and every other UI font unchanged, and `dji` serves nothing. Upload from the app is
host-tested; it and both parts active in one UI are not yet validated on the goggles.

Sources, commits and licences of the bundled art: [FONTS.md](FONTS.md). The bundle installs
that file and the licence texts next to the assets.

SPDX-License-Identifier: AGPL-3.0-or-later
