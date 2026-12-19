<div align="center">

# 🪟 Klectr Stage Manager

**Zero-config, stage-based window management for GNOME Shell 51.**
*Live GPU-rounded 3D thumbnails · Two-way drag-and-drop · Expressive spring physics*

<p>
  <img src="https://img.shields.io/badge/GNOME_Shell-51-4A86CF?style=flat-square&logo=gnome&logoColor=white" alt="GNOME Shell 51" />
  <img src="https://img.shields.io/badge/Display-Wayland-FFBC00?style=flat-square" alt="Wayland" />
  <img src="https://img.shields.io/badge/TypeScript-Strict_ESM-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Config-Zero--Config-2EA043?style=flat-square" alt="Zero Config" />
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-GPL--3.0--or--later-blue?style=flat-square" alt="License GPL-3.0-or-later" />
  </a>
</p>

<p>
  <a href="#-preview">Preview</a> •
  <a href="#-features">Features</a> •
  <a href="#-interactions--controls">Controls</a> •
  <a href="#-installation">Installation</a> •
  <a href="#%EF%B8%8F-development">Development</a> •
  <a href="#-architecture">Architecture</a>
</p>

</div>

---

## 📸 Preview

<div align="center">
  <img src="./docs/screenshot.jpg" alt="Klectr Stage Manager running on GNOME Shell 51" width="92%" />
  <br />
  <sub><em>Active app framed center-right with live 3D tilted, GPU-rounded stage cards docked cleanly on the left.</em></sub>
</div>

---

## ✨ Features

| Capability | Details |
| :--- | :--- |
| 🖼️ **Live 3D Thumbnail Strip** | Displays up to 5 recent window groups on the left edge using live `Clutter.Clone` previews with automatic CSD drop-shadow cropping and stacked multi-window previews. |
| 🎨 **GPU SDF Rounded Corners & Rim** | Custom `Clutter.ShaderEffect` fragment shader renders anti-aliased rounded corners and an aligned inner glass rim from the exact same SDF—pixel-sharp at any HiDPI scale or tilt angle. |
| 🧲 **Two-Way Drag & Drop** | Drag a docked card right to expand it smoothly to 1:1 window size in place; drag any live window left to shrink it in front of the dock while cards dynamically part around your cursor. |
| 🔀 **Zero-Flicker Strip Reordering** | Drag cards vertically inside the strip with symmetric midpoint swapping, rounded card previews, and synchronous same-frame drop landing. |
| 🌊 **Expressive Spring Physics** | Native Clutter cubic-bezier spring curves with mass-scaled overshoot, staggered strip fan-in, separate non-overshooting opacity curves, and automatic GNOME Reduced Motion support. |
| 🧭 **Smart Framing & Overview Sync** | Automatically frames opened windows clear of the left strip, auto-hides on overlap/maximize/fullscreen with hot-zone reveal, and docks the previous stage when launching or switching apps from Overview. |
| ⚡ **Zero Configuration** | No bloated settings dialogs or sliders—just clean, carefully tuned defaults and a single native **Stage Manager** Quick Settings toggle that restores all windows when turned off. |

---

## 🎮 Interactions & Controls

| Action | Gesture / Input | Result |
| :--- | :--- | :--- |
| **Switch Stage** | Click a card in the left strip | Docks the active stage and springs the selected app group to center-right |
| **Add App to Active Stage** | Drag a card onto the stage, click **`+`**, or `Shift + Click` | Expands and merges the app into the currently visible stage |
| **Park Window to Dock** | Drag a live window toward the left edge | Shrinks window smoothly over the strip while cards part; release to park in that slot |
| **Reorder Docked Apps** | Drag a card vertically inside the left strip | Sibling cards spring out of the way and lock into the new order on drop |
| **Reveal Auto-Hidden Strip** | Move pointer to the left screen edge | Strip glides in with a staggered spring fan-in |
| **Toggle Stage Manager** | Quick Settings → **Stage Manager** | Enables/disables staging and cleanly restores all managed windows |

---

## 📦 Installation

### From GNOME Extensions *(Recommended)*
Install **Klectr Stage Manager** directly from [extensions.gnome.org](https://extensions.gnome.org/) once approved, or build and install locally from source:

### From Source (GNOME Shell 51)
Prerequisites: [Bun](https://bun.sh/) (or Node + TypeScript `tsc`) and GNOME Shell `51`.

```bash
git clone https://github.com/tristonarmstrong/gnome-stage-manager.git
cd gnome-stage-manager
bun install
bun run install:ext
```

Log out and log back in once on Wayland so GNOME Shell discovers `stage-manager@klectr.dev`, then enable it:

```bash
gnome-extensions enable stage-manager@klectr.dev
```

---

## 🛠️ Development

Written in **strict TypeScript** against `@girs/gnome-shell@51` and compiled directly to clean, readable, zero-dependency GJS ES Modules—no bundlers, no minification, no GNOME Shell monkey-patching.

| Command | Description |
| :--- | :--- |
| `bun run typecheck` | Run strict TypeScript checks (`tsc --noEmit`) |
| `bun run build` | Compile `src/*.ts` and copy `metadata.json`, `stylesheet.css`, and `LICENSE` into `stage-manager@klectr.dev/` |
| `bun run pack` | Build and package `stage-manager@klectr.dev.shell-extension.zip` via `gnome-extensions pack` |
| `bun run install:ext` | Build and symlink `stage-manager@klectr.dev` into `~/.local/share/gnome-shell/extensions/` |

<details>
<summary><b>🧪 Safe Testing in a Nested Wayland Session</b></summary>

Requires `dbus-daemon` and `mutter-devkit`:

```bash
bun run install:ext
dbus-run-session -- gnome-shell --devkit --wayland
```

Inside the nested GNOME Shell window, open a terminal and run:

```bash
gnome-extensions enable stage-manager@klectr.dev
```

</details>

---

## 📐 Architecture

```text
├── assets/
│   ├── metadata.json          # Extension manifest (UUID: stage-manager@klectr.dev)
│   └── stylesheet.css         # Minimal St styling for strip, badges, shadows & pills
├── docs/
│   └── screenshot.jpg         # Preview screenshot
├── src/
│   ├── extension.ts           # Extension lifecycle & native Quick Settings toggle
│   ├── stageModel.ts          # Window grouping, strip ordering, stage framing, Overview & drag-to-park
│   ├── stripView.ts           # Left 3D thumbnail strip, incremental reconciliation, two-way DND & reordering
│   ├── motion.ts              # Native Clutter cubic-bezier spring presets + Reduced Motion support
│   ├── roundedClipEffect.ts   # GPU SDF fragment shader for rounded corners + aligned rim border
│   └── ambient.d.ts           # GNOME Shell 51 / Clutter snake_case ease() type augmentations
└── LICENSE                    # GNU GPL v3.0 or later
```

---

## 🧠 Design Philosophy

1. **Zero-Config by Default** — Every animation curve, card dimension, and drag threshold is tuned to feel natural out of the box rather than pushing complexity onto a preferences dialog.
2. **Clean Lifecycle & Safety** — Nothing runs outside `enable()`, every signal/timer/chrome actor is torn down in `disable()`, and all managed windows are restored cleanly when disabled.
3. **Native Compositor Performance** — Window previews are live GPU `Clutter.Clone` actors with native C-evaluated cubic-bezier springs and a single-pass SDF corner shader.

---

## 📄 License

Distributed under the **GNU General Public License v3.0 or later**. See [LICENSE](./LICENSE) for details.

<div align="center">
  <sub>Built with TypeScript &amp; Clutter for GNOME Shell 51 · UUID <code>stage-manager@klectr.dev</code></sub>
</div>
