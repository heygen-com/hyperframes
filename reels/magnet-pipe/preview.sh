#!/usr/bin/env bash
# low-res preview: 1080x1920, 30 fps, crf 28 -> out/preview_raw.mp4, then 540x960 out/preview.mp4
set -uo pipefail
cd "$(dirname "$0")"; mkdir -p out
{
rm -f out/preview_raw.mp4 out/preview.mp4
NODE_PATH=/opt/node22/lib/node_modules npx --no-install hyperframes@0.10.40 render dist --resolution portrait --fps 30 --crf 28 --workers 4 -o out/preview_raw.mp4 > out/preview_render.log 2>&1
ffmpeg -y -v error -i out/preview_raw.mp4 -vf scale=540:960 -c:v libx264 -crf 28 -preset slow -pix_fmt yuv420p -c:a copy out/preview.mp4
ls -l out/preview.mp4
echo PREVIEWDONE
} > out/preview.log 2>&1
