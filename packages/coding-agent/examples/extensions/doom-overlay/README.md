# DOOM Overlay Demo

Play DOOM as an overlay in ling-harness. Demonstrates that the overlay system can handle real-time game rendering at 35 FPS.

## Build

The WebAssembly build is **not** checked in: it is compiled from
[doomgeneric](https://github.com/ozkl/doomgeneric), which is GPL-2.0, and this repository is MIT.
Build it locally before using the extension:

```bash
./doom/build.sh          # requires Emscripten (emcc); installs it via brew if missing
```

The script clones doomgeneric and writes `doom/build/doom.js` + `doom/build/doom.wasm`. Both are
gitignored. Building downloads and compiles third-party code — review the sources it fetches, and
note that any binary you build and redistribute carries the GPL with it.

## Usage

```bash
lingcode --extension ./examples/extensions/doom-overlay
```

Then run:
```
/doom-overlay
```

The shareware WAD file (~4MB) is auto-downloaded on first run.

## Controls

| Action | Keys |
|--------|------|
| Move | WASD or Arrow Keys |
| Run | Shift + WASD |
| Fire | F or Ctrl |
| Use/Open | Space |
| Weapons | 1-7 |
| Map | Tab |
| Menu | Escape |
| Pause/Quit | Q |

## How It Works

DOOM runs as WebAssembly compiled from [doomgeneric](https://github.com/ozkl/doomgeneric). Each frame is rendered using half-block characters (▀) with 24-bit color, where the top pixel is the foreground color and the bottom pixel is the background color.

The overlay uses:
- `width: "90%"` - 90% of terminal width
- `maxHeight: "80%"` - Maximum 80% of terminal height
- `anchor: "center"` - Centered in terminal

Height is calculated from width to maintain DOOM's 3.2:1 aspect ratio (accounting for half-block rendering).

## Credits

- [id Software](https://github.com/id-Software/DOOM) for the original DOOM. DOOM is distributed under
  the GNU General Public License, as is the doomgeneric port below — that is why this demo builds
  its WASM locally instead of shipping it.
- [doomgeneric](https://github.com/ozkl/doomgeneric) for the portable DOOM implementation (GPL-2.0)
- [pi-doom](https://github.com/badlogic/pi-doom) for the upstream extension this is based on
