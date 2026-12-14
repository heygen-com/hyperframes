#!/usr/bin/env bash
# usage: finish.sh <reel dir> <name>   master audio -> 4K 60 fps render -> mux (crf 24) -> flicker + loudness report, log in out/finish.log
set -uo pipefail
cd "$1"; N="$2"; mkdir -p out
{
python3 ../_liquid/master_audio.py . | tail -1
python3 ../_liquid/check_audio.py out/audio_master.mp4 --final 2>&1 | grep -E "FAIL|PASSED|loudness:"
rm -f out/raw_4k60.mp4
npx --no-install hyperframes@0.10.40 render dist --resolution portrait-4k --fps 60 --crf 20 --workers 4 -o out/raw_4k60.mp4 > out/render.log 2>&1
ls -l out/raw_4k60.mp4
python3 ../_liquid/flicker.py out/raw_4k60.mp4
ffmpeg -y -v error -i out/raw_4k60.mp4 -i out/audio_master.mp4 -map 0:v:0 -map 1:a:0 -c:v libx264 -crf 24 -preset slow -pix_fmt yuv420p -c:a copy -movflags +faststart "out/$N.mp4"
ls -l "out/$N.mp4"; md5sum "out/$N.mp4"
ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate,duration -of csv=p=0 "out/$N.mp4"
ffmpeg -nostats -i "out/$N.mp4" -af ebur128=peak=true -f null - 2>&1 | tail -12 | grep -E "I:|LRA:|Peak:"
python3 ../_liquid/flicker.py "out/$N.mp4"
ffmpeg -y -v error -i "out/$N.mp4" -vf "scale=1080:1920:flags=lanczos" -c:v libx264 -crf 22 -pix_fmt yuv420p -c:a copy -movflags +faststart "out/${N}_1080p_preview.mp4"
echo FINISHED
} > out/finish.log 2>&1
