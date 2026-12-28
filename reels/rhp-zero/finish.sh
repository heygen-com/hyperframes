#!/usr/bin/env bash
# 1080x1920 30 fps render -> mux with soft SFX, H.264 ~10 Mbps, AAC 48 kHz -> out/rhp-zero.mp4 ; log in out/finish.log (ends with ALLDONE)
set -uo pipefail
cd "$(dirname "$0")"; N=rhp-zero; mkdir -p out
{
rm -f out/raw.mp4
NODE_PATH=/opt/node22/lib/node_modules npx --no-install hyperframes@0.10.40 render dist --resolution portrait --fps 30 --crf 14 --workers 4 -o out/raw.mp4 > out/render.log 2>&1
ffmpeg -y -v error -i out/raw.mp4 -i out/audio_master.mp4 -map 0:v -map 1:a -c:v libx264 -preset slow -b:v 10M -minrate 10M -maxrate 10M -bufsize 20M -x264-params nal-hrd=cbr:force-cfr=1 -pix_fmt yuv420p -r 30 -c:a aac -b:a 160k -ar 48000 -t 13 -movflags +faststart out/$N.mp4
ls -l out/$N.mp4
ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate,bit_rate,sample_rate -of csv=p=0 out/$N.mp4
echo ALLDONE
} > out/finish.log 2>&1
