#!/bin/bash
# Unit tests for ddc.js with plain gjs and a fake ddcutil; no GNOME Shell,
# monitors or I2C access needed: test/run-unit.sh
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
cp "$HERE/fake-ddcutil-unit" "$T/bin/ddcutil"
PATH="$T/bin:$PATH" UNIT_TMP="$T" gjs -m "$HERE/ddc-unit.js"
