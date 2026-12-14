#!/bin/bash
# Builds the zip to upload to extensions.gnome.org (or install with
# `gnome-extensions install --force`): metadata.json and the code at its
# root, nothing else. Writes dist/dimmer-switch@als93.github.io.shell-extension.zip
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
UUID=dimmer-switch@als93.github.io
mkdir -p "$HERE/dist"
OUT=$HERE/dist/$UUID.shell-extension.zip
rm -f "$OUT"
python3 -I - "$HERE/$UUID" "$OUT" <<'PY'
import sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for name in ('metadata.json', 'extension.js', 'ddc.js'):
        z.write(f'{src}/{name}', name)
PY
echo "$OUT"
