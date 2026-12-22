# Platform compatibility

Use the detected platform ID when selecting a bundle or declaring a mod's
supported firmware. The [firmware contract](../contract/firmware.json) determines
what this build supports. The O4 column describes [proposed support](https://github.com/oxyp1e/tinkerglass/blob/54580352ef7a42bbf03ff796253b9d0e5a184f7e/contract/firmware.json) for the
**air unit**. Pairing goggles with an O4 aircraft does not change their platform.

| Feature | Goggles 3 (`zv902`) | Goggles N3 (`zv300`) | O4 Air Unit (`za530`, proposed) |
|---|---|---|---|
| Firmware | `01.00.1600` supported | `01.00.0900` supported | `01.00.0400` proposed, absent from this build |
| Mod interface | Goggles menu and web app | Goggles menu and web app | Headless services, no goggles menu |
| Wi-Fi and Bluetooth | Both present | Neither available to mods on the tested unit | Unverified |
| Display | 1920 × 1080 per eye, up to 100 Hz | Single 1920 × 1080 LCD, up to 60 Hz | No local display |
| Video output | Shared UI uses a 2048-byte NV12 stride at 1920 pixels | VOP 0, 256-byte row alignment, 2048-byte NV12 stride at 1920 pixels | No goggles video plane |
| Sound | Piezo buzzer | Piezo buzzer, no speaker or headphone output observed | Unverified |
| Head tracking | MCU attitude stream through the hub | M7 MCU present, standalone head tracking unverified | No headset |
| SELinux during a session | Permissive | Enforcing | Separate domain policy proposed |
| Persistent install | Versioned directories under `/vendor/tinkerglass` | Flat vendor files and `/data/tinkerglass/current` | Installation proposed |
| Try until restart | Available | Unavailable | RAM sessions proposed |
| Start at power-on | Optional | Optional, off after installation | Unavailable |
| tinkerglass USB mode | Available | Unavailable | Unverified |

## Porting a mod

- Check the mod's dependencies as well as its firmware range. A network mod
  that needs a Wi-Fi hotspot cannot use the N3's USB network interface as a
  drop-in replacement.
- For display buffers, calculate stride in **bytes**. On the N3 a 384-pixel
  ARGB8888 row occupies 1536 bytes and is already aligned. A 336-pixel row
  occupies 1344 bytes and needs padding to 1536 bytes.
- Keep install and session decisions in the [host backend](../host/core/src/backend.ts).
  Use its capabilities to decide whether to offer a temporary install or USB mode.

## References

The [architecture guide](architecture.md) describes the two goggles layouts.
See [hardware validation](safety.md) for the limits of testing, the
[UI implementation](../device/lib/ui/ui.c) for stride, DJI's
[Goggles 3](https://www.dji.com/goggles-3/specs) and
[Goggles N3](https://www.dji.com/goggles-n3/specs) specifications for display
details, and the [OpenN3Display v0.4.2 hardware notes](https://github.com/nitinbngowda/OpenN3Display/blob/v0.4.2/docs/HARDWARE_AND_HEADTRACKING.md)
for observations on one N3.
