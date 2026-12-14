<p align="center">
  <img src="assets/icon.svg" width="96" alt="Dimmer Switch icon">
</p>

<h1 align="center">Dimmer Switch</h1>

<p align="center">
  <b>Brightness control for every monitor, right in GNOME's Quick Settings.</b><br>
  A GNOME Shell extension, like Monitorian on Windows: real backlight control over DDC/CI, with software dimming as a fallback.
</p>

<p align="center">
  <img alt="License: GPL v3" src="https://img.shields.io/badge/license-GPLv3-blue">
  <img alt="GNOME Shell 51" src="https://img.shields.io/badge/GNOME%20Shell-51-4a86cf">
  <img alt="ddcutil 2.1+" src="https://img.shields.io/badge/ddcutil-2.1%2B-orange">
  <img alt="No data collection" src="https://img.shields.io/badge/data%20collection-none-success">
</p>

---

## What it does

GNOME's brightness slider only controls a laptop's built-in screen. External monitors get nothing, so you end up reaching for the buttons on each monitor and fighting its on-screen menu.

Dimmer Switch gives every external monitor a brightness control in the Quick Settings menu you already use:

1. Monitors that support **DDC/CI** are controlled through [ddcutil](https://www.ddcutil.com/), so their real backlight changes.
2. Monitors that don't are dimmed with a **dark overlay** instead, so every monitor still gets a working slider.
3. The **Brightness** slider moves all monitors together. Open the **›** next to it for one slider per monitor.

It plugs into GNOME's own brightness system, so external monitors also get the brightness keys, the brightness popup, idle dimming, and their brightness remembered across logins.

<!--
## Screenshots

<h3 align="center">Quick Settings | One slider for all monitors</h3>
<p align="center">
  <img src="docs/screenshots/quick-settings.png" width="400" alt="Quick Settings with the Brightness slider">
</p>

<h3 align="center">Per-monitor menu expanded</h3>
<p align="center">
  <img src="docs/screenshots/per-monitor-menu.png" width="400" alt="Brightness menu with one slider per monitor">
</p>
-->

## Features

- One **Brightness** slider for all monitors, keeping how bright each one is relative to the others
- A **slider per monitor**, labelled with the monitor's name
- **Hardware control over DDC/CI** where the monitor supports it
- **Software dimming** everywhere else, including monitors behind docks and adapters that block DDC/CI
- **Switches by itself:** a monitor that starts answering DDC/CI (switched on in its menu, a different cable) moves to hardware control when you next open Quick Settings, without logging out
- Waits for monitors that **wake from sleep** before falling back to software dimming, so they don't come back too dark
- Changes made with a **monitor's own buttons** show up on its slider
- **Brightness keys, idle dimming and remembered brightness** for external monitors, through GNOME's own brightness manager
- Stays active on the **lock screen**, so dimmed monitors don't flash to full brightness

## Install

### GNOME Extensions website

Coming soon to extensions.gnome.org.

### From source

```bash
git clone https://github.com/als93/dimmer-switch.git
cd dimmer-switch
./install.sh
```

Then log out and back in. GNOME on Wayland only loads new extensions at login.

`install.sh` also switches off *Brightness control using ddcutil* and *Soft Brightness Plus* if they're enabled, as they compete for the same slider and I2C buses.

### Requirements

- GNOME Shell 51
- For hardware control: `ddcutil` 2.1 or later, and access to `/dev/i2c-*` (the `i2c-dev` module loaded, and a udev rule giving your user access; most distributions' ddcutil packages set this up)

Without ddcutil, every external monitor uses software dimming.

## Usage

1. Open **Quick Settings** (top-right corner).
2. Drag the **Brightness** slider to dim or brighten every monitor at once.
3. Click the **›** next to it to set each monitor on its own.

The brightness keys move all monitors together, just like the main slider.

> **Monitor stuck on software dimming?** Switch DDC/CI on in the monitor's on-screen menu, then open Quick Settings. Within a few seconds the slider moves to hardware control.

## Checking DDC/CI

```bash
ddcutil detect --brief
```

A monitor listed as `Display N` answers DDC/CI. One listed as `Invalid display` doesn't, and gets software dimming. Common reasons:

- DDC/CI is switched off in the monitor's on-screen menu.
- The monitor is connected through a USB-C dock, hub or adapter that only passes the picture through.
- Some laptop HDMI ports do the same. A direct USB-C or DisplayPort cable is the most reliable way to get DDC/CI.

To see which method each monitor uses:

```bash
journalctl --user -b --no-pager -o cat -g 'Dimmer Switch'
```

## Privacy and permissions

Dimmer Switch collects **no data**, makes **no network requests**, and has no analytics. It has no settings of its own; brightness is remembered by GNOME, locally.

| What it uses | Why |
|---|---|
| `ddcutil` | Read and set monitor brightness over DDC/CI (VCP feature `0x10`) |
| `/dev/i2c-*` (through ddcutil) | The bus DDC/CI runs on; access is granted by your distribution's ddcutil setup, not by the extension |
| `unlock-dialog` session mode | Keep monitors dimmed on the lock screen |

It never runs anything with elevated privileges.

## Known limitations

- **GNOME Shell 51 only.** It hooks into parts of GNOME Shell that aren't a public extension API, so new GNOME versions may need an update.
- Software dimming doesn't dim the **mouse pointer**, and shows up in **screenshots and screen sharing**.
- A **mirrored** monitor is only software-dimmed when every monitor mirroring it is too, since one overlay covers them all.
- While a monitor is software-dimmed, **fullscreen windows** are composited rather than shown directly, which costs a little performance in games.
- Changes made with a monitor's own buttons are picked up when Quick Settings opens, at most every 10 seconds.

## How it works

GNOME 51's brightness manager already drives the Quick Settings slider, its per-monitor menu, the brightness popup and keys, but only for monitors that mutter has a backlight for, which in practice is a laptop's built-in screen. Dimmer Switch gives it a backlight for every external monitor too: one backed by DDC/CI through ddcutil, or by a black overlay when DDC/CI isn't available.

`ddc.js` runs ddcutil: one queue per I2C bus so monitors don't wait on each other, `detect` on its own, a timeout on every call, and slider drags merged so they never build up a backlog. `extension.js` matches GNOME's monitors to ddcutil's displays, creates the backlights and overlays, and rescans on hotplug.

## Project structure

```
dimmer-switch@als93.github.io/
  metadata.json    Extension metadata
  extension.js     Backlights for external monitors, overlays, hotplug
  ddc.js           ddcutil: detect, read and write brightness (no GNOME Shell imports)
install.sh         Install for the current user from source
pack.sh            Build the zip for extensions.gnome.org
test/              Unit tests and a headless GNOME Shell test
assets/            Artwork for the README
```

No build step and no dependencies beyond ddcutil.

## Development

```bash
# unit tests for ddc.js, with plain gjs and a fake ddcutil
test/run-unit.sh

# the whole extension in a throwaway headless GNOME Shell
# with two virtual monitors and a fake ddcutil
test/run-headless.sh /tmp/dimmer-test

# read-only check of the ddcutil code against your real monitors
gjs -m test/ddc-test.js

# build the zip for extensions.gnome.org
./pack.sh
```

The headless test doesn't touch your session, settings or monitors.

Before publishing a new version, bump `version-name` in `metadata.json`, run the tests, then `./pack.sh` and upload `dist/dimmer-switch@als93.github.io.shell-extension.zip`.

## Roadmap

- GNOME Shell 52 support
- A smoother software-dimming curve that better matches hardware brightness
- Contrast control over DDC/CI
- Dimming the mouse pointer along with the overlay

## Contributing

Bug reports and pull requests are welcome. When reporting a problem, include your GNOME version, the output of `ddcutil detect --brief`, and the `Dimmer Switch` lines from the journal (see [Checking DDC/CI](#checking-ddcci)).

## License

Dimmer Switch is free software, released under the [GNU General Public License v3.0 or later](LICENSE). You may use, modify and redistribute it, but derivative works that you distribute must also be released under the GPL with their source code available.
