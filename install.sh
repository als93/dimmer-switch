#!/bin/bash
# Installs Dimmer Switch for the current user and switches off the
# extensions it replaces (they fight over the same brightness slider and I2C
# buses). GNOME Shell on Wayland only loads a newly installed extension after
# logging out and back in.
set -eu
# system binaries first: Homebrew's gsettings writes to a keyfile instead of
# the dconf database GNOME Shell reads
export PATH=/usr/bin:/usr/sbin:$PATH
UUID=dimmer-switch@als93.github.io
SRC=$(cd "$(dirname "$0")" && pwd)/$UUID
DEST=$HOME/.local/share/gnome-shell/extensions/$UUID

rm -rf "$DEST"
mkdir -p "$DEST"
cp "$SRC"/metadata.json "$SRC"/extension.js "$SRC"/ddc.js "$DEST"/
echo "installed to $DEST"

for old in display-brightness-ddcutil@themightydeity.github.com soft-brightness-plus@joelkitching.com; do
    if gnome-extensions list --enabled | grep -qx "$old"; then
        gnome-extensions disable "$old"
        echo "disabled $old (re-enable with: gnome-extensions enable $old)"
    fi
done

# disabled-extensions wins over enabled-extensions, and holds the UUID if it
# was ever switched off in the Extensions app
disabled=$(gsettings get org.gnome.shell disabled-extensions)
case $disabled in
    *"'$UUID'"*)
        disabled=${disabled//"'$UUID', "/}
        disabled=${disabled//", '$UUID'"/}
        disabled=${disabled//"'$UUID'"/}
        gsettings set org.gnome.shell disabled-extensions "${disabled#@as }"
        ;;
esac

# `gnome-extensions enable` only knows extensions the running shell has
# loaded, so add it to the enabled list directly; it starts at next login.
enabled=$(gsettings get org.gnome.shell enabled-extensions)
case $enabled in
    *"'$UUID'"*) ;;
    "@as []" | "[]") gsettings set org.gnome.shell enabled-extensions "['$UUID']" ;;
    *) gsettings set org.gnome.shell enabled-extensions "${enabled%]}, '$UUID']" ;;
esac
echo "enabled $UUID: log out and back in to load it"
