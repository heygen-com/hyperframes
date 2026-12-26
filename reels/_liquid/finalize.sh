#!/usr/bin/env bash
# usage: finalize.sh <reel dir name> <DUR>  -> muxes out/raw_4k60.mp4 + out/audio_master.mp4 into out/<name>.mp4, runs precheck.cjs and check_loop.cjs, writes out/final_report.txt (ends with FINALDONE)
set -uo pipefail
cd "$(dirname "$0")/.."; N="$1"; D="$2"
{
ffmpeg -y -v error -i "$N/out/raw_4k60.mp4" -i "$N/out/audio_master.mp4" -map 0:v -map 1:a -c:v libx264 -preset slow -crf 26 -pix_fmt yuv420p -c:a copy -t "$D" -movflags +faststart "$N/out/$N.mp4"
ls -l "$N/out/$N.mp4" | awk '{print "bytes", $5}'
NODE_PATH=/opt/node22/lib/node_modules node _liquid/precheck.cjs "$N" "$N/out/$N.mp4" 2>&1 | cut -c1-420
NODE_PATH=/opt/node22/lib/node_modules node _liquid/swapcheck.cjs "$N" 2>&1 | tail -4 | cut -c1-240
NODE_PATH=/opt/node22/lib/node_modules node _liquid/clearance.cjs "$N" 0.05 2>&1 | tail -8 | cut -c1-240
NODE_PATH=/opt/node22/lib/node_modules node _liquid/check_loop.cjs "$N" 2>&1 | tail -5 | cut -c1-240
echo FINALDONE
} > "$N/out/final_report.txt" 2>&1
