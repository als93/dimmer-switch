# Dimmer Switch

Per-monitor brightness for GNOME, in the Quick Settings menu you already use.

- **One slider for everything.** The Brightness slider in Quick Settings moves all
  monitors together, keeping how bright each one is relative to the others.
- **One slider per monitor.** Open the **›** next to it to set each monitor on its own,
  labelled with the monitor's name, like Monitorian on Windows.
- **Real backlight control where possible.** External monitors that answer DDC/CI
  are controlled over it with [ddcutil](https://www.ddcutil.com/), so the monitor's
  backlight actually changes.
- **Software dimming everywhere else.** Monitors that don't answer DDC/CI, or sit
  behind a dock or adapter that blocks it, are dimmed with a dark overlay instead,
  so every monitor gets a working slider.
- **Switches by itself.** Monitors without DDC/CI are checked again whenever Quick
  Settings opens. A monitor that starts answering (DDC/CI switched on in its menu,
  a different cable) moves to hardware control without logging out. Changes made
  with a monitor's own buttons show up on its slider too.
- **Native GNOME behaviour.** External monitors get GNOME's per-monitor brightness
  popup, the brightness keys, idle dimming, and their brightness remembered across
  logins.

## How it works

GNOME 51's brightness manager already drives the Quick Settings slider, its
per-monitor menu, the brightness popup and keys, but only for monitors mutter
has a backlight for, which in practice is a laptop's built-in panel. Dimmer
Switch gives it a backlight for every external monitor too: one backed by
DDC/CI, or by a software overlay when DDC/CI isn't available.

## Requirements

- GNOME Shell 51
- For hardware control: `ddcutil` 2.1 or later installed and access to `/dev/i2c-*`
  (the `i2c-dev` module loaded, and a udev rule giving your user access;
  most distributions' ddcutil packages set this up). Without ddcutil, every
  external monitor uses software dimming.

## Install

```bash
git clone https://github.com/als93/dimmer-switch.git
cd dimmer-switch
./install.sh
```

Then log out and back in (GNOME on Wayland only loads new extensions at login).

`install.sh` also switches off *Brightness control using ddcutil* and *Soft
Brightness Plus* if they're enabled, as they compete for the same slider and
I2C buses.

## Checking DDC/CI

```bash
ddcutil detect --brief
```

A monitor listed as `Display N` answers DDC/CI. One listed as `Invalid display`
doesn't, and gets software dimming. Common reasons:

- DDC/CI is switched off in the monitor's on-screen menu.
- The monitor is connected through a USB-C dock, hub or adapter whose video
  converter only passes the EDID through.
- Some laptop HDMI ports do the same. A direct USB-C to DisplayPort cable is
  the most reliable way to get DDC/CI.

To see which method each monitor uses:

```bash
journalctl --user -b --no-pager -o cat -g 'Dimmer Switch'
```

## Limitations

- GNOME Shell 51 only. It hooks into parts of GNOME Shell that aren't a public
  extension API, so new GNOME versions may need an update.
- Software dimming doesn't dim the mouse pointer and shows up in screenshots
  and screen sharing.
- A mirrored monitor is only software-dimmed when every monitor mirroring it
  is too, since one overlay covers them all.
- While a monitor is software-dimmed, fullscreen windows on it are composited
  rather than shown directly, which costs a little performance in games.

## Packaging

`./pack.sh` builds `dist/dimmer-switch@als93.github.io.shell-extension.zip`, the
file to upload to extensions.gnome.org.

## Tests

- `test/run-headless.sh WORKDIR` runs the extension in a throwaway headless
  GNOME Shell with two virtual monitors and a fake ddcutil, and checks DDC/CI
  control, software dimming, the Quick Settings menu, switching to DDC/CI when a
  monitor starts answering, and enable/disable. It doesn't touch your session,
  settings or monitors.
- `test/run-unit.sh` unit-tests the ddcutil code (detect parsing, matching
  monitors to I2C buses, write coalescing) with plain gjs and a fake ddcutil.
- `gjs -m test/ddc-test.js` checks the ddcutil code against your real monitors
  (read-only).

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
