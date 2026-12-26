#!/usr/bin/env bash
# 4K 60 fps render of the three.js reel -> out/raw_4k60.mp4, flicker report in out/finish.log (ends with RAWDONE)
set -uo pipefail
cd "$(dirname "$0")"; mkdir -p out
{
rm -f out/raw_4k60.mp4
NODE_PATH=/opt/node22/lib/node_modules npx --no-install hyperframes@0.10.40 render dist --resolution portrait-4k --fps 60 --crf 20 --workers 3 -o out/raw_4k60.mp4 > out/render.log 2>&1
ls -l out/raw_4k60.mp4
python3 ../_liquid/flicker.py out/raw_4k60.mp4
echo RAWDONE
} > out/finish.log 2>&1
