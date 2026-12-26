#!/usr/bin/env bash
# v3: mix voice + ducked bed -> 4K 60 fps render -> mux (crf 30: long, mostly flat 4K) -> flicker + loudness report in out/finish.log
set -uo pipefail
cd "$(dirname "$0")"; N=nodal-vs-mesh-v7; mkdir -p out
{
python3 scripts/mix.py | tail -2
rm -f out/raw_4k60.mp4
NODE_PATH=/opt/node22/lib/node_modules npx --no-install hyperframes@0.10.40 render dist --resolution portrait-4k --fps 60 --crf 20 --workers 4 -o out/raw_4k60.mp4 > out/render.log 2>&1
ls -l out/raw_4k60.mp4
python3 ../_liquid/flicker.py out/raw_4k60.mp4
echo RAWDONE
} > out/finish.log 2>&1
