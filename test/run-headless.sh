#!/bin/bash
# Runs Dimmer Switch and its test harness in a throwaway headless GNOME
# Shell with two virtual monitors, its own D-Bus session and XDG dirs, and a
# fake ddcutil. Neither the real session, its settings nor the monitors are
# touched. Run on the host: test/run-headless.sh WORKDIR
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
T=${1:?usage: run-headless.sh WORKDIR}

# only ever delete a directory this script made
if [ -e "$T" ] && [ ! -e "$T/.dimmer-switch-test" ] && [ -n "$(ls -A "$T")" ]; then
    echo "refusing to use $T: not empty and not made by run-headless.sh" >&2
    exit 2
fi
rm -rf "$T"
mkdir -p "$T"/{config,data/gnome-shell/extensions,cache,state,out,fake,bin}
touch "$T/.dimmer-switch-test"
# short path: Wayland socket paths are limited to 108 bytes
RUNTIME=$(mktemp -d /tmp/dimmer-rt.XXXXXX)
trap 'rm -rf "$RUNTIME"' EXIT
cp -r "$HERE/../dimmer-switch@als93.github.io" "$HERE/dimmer-switch-harness@test" "$T/data/gnome-shell/extensions/"
cp "$HERE/fake-ddcutil" "$T/bin/ddcutil"
chmod +x "$T/bin/ddcutil"

# system binaries only: a Homebrew gsettings would write to a keyfile instead
# of the dconf database gnome-shell reads
env -u DISPLAY -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS \
    XDG_CONFIG_HOME="$T/config" XDG_DATA_HOME="$T/data" XDG_CACHE_HOME="$T/cache" \
    XDG_STATE_HOME="$T/state" XDG_RUNTIME_DIR="$RUNTIME" \
    MB_TEST_OUT="$T/out" FAKE_DDC_DIR="$T/fake" PATH="$T/bin:/usr/bin:/usr/sbin" \
    dbus-run-session -- bash -c '
        gsettings set org.gnome.shell disable-user-extensions false
        gsettings set org.gnome.shell enabled-extensions "[\"dimmer-switch@als93.github.io\", \"dimmer-switch-harness@test\"]"
        gnome-shell --headless --no-x11 --virtual-monitor 1280x720 --virtual-monitor 1024x768 \
            >"$MB_TEST_OUT/shell.log" 2>&1 &
        shell=$!
        for _ in $(seq 180); do
            [ -e "$MB_TEST_OUT/done" ] && break
            kill -0 $shell 2>/dev/null || break
            sleep 0.5
        done
        kill $shell 2>/dev/null
        wait $shell 2>/dev/null || true
    '

if [ -e "$T/out/report.json" ]; then
    python3 -c '
import json, sys
results = json.load(open(sys.argv[1]))
for r in results:
    detail = "  [" + r["detail"] + "]" if r["detail"] else ""
    print(("PASS " if r["pass"] else "FAIL ") + r["name"] + detail)
failed = sum(not r["pass"] for r in results)
print(f"\n{len(results) - failed}/{len(results)} passed")
sys.exit(1 if failed or not results else 0)
' "$T/out/report.json" && status=0 || status=1
else
    echo "no report; shell log tail:"
    tail -40 "$T/out/shell.log"
    status=1
fi
echo "--- shell log: errors and extension messages"
grep -E 'JS ERROR|JS WARNING|Dimmer Switch|dimmer-switch|Error|error' "$T/out/shell.log" | grep -v 'drm_connector' | head -40 || true
exit $status
