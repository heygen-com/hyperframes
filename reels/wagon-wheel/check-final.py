#!/usr/bin/env python3
"""Verification of the exported 4K master of the loop.
    python3 check-final.py out/wagon-wheel_4k60_FINAL.mp4

 - the streams: H.264 2160x3840 at 60 fps, exactly 1440 frames, the audio as long as the picture
 - the picture closes: the step from the last frame to the first is no bigger than the other photo-instant steps (the export adds a little
   temporal noise to every frame, so the comparison is between pairs of the same file)
 - the sound: check-audio.py on the mastered track (loudness, true peak, no thump, no click at the seam)
"""
import json, os, subprocess, sys
import numpy as np

path = sys.argv[1]
fails = []
def must(ok, msg):
    print(("ok    " if ok else "FAIL  ") + msg)
    if not ok:
        fails.append(msg)

DUR = float(json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", "sched.json")))["dur"])
NF = int(round(DUR * 60))
probe = json.loads(subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-show_entries", "stream=codec_name,width,height,r_frame_rate,nb_read_frames,duration,codec_type", "-of", "json", path], capture_output=True, text=True, check=True).stdout)
v = [s for s in probe["streams"] if s["codec_type"] == "video"][0]
a = [s for s in probe["streams"] if s["codec_type"] == "audio"][0]
must(v["codec_name"] == "h264" and v["width"] == 2160 and v["height"] == 3840, f"video {v['codec_name']} {v['width']}x{v['height']}")
must(v["r_frame_rate"] == "60/1", f"frame rate {v['r_frame_rate']}")
must(int(v["nb_read_frames"]) == NF, f"{v['nb_read_frames']} frames ({NF} = {DUR:g} s at 60 fps)")
dv, da = float(v["duration"]), float(a["duration"])
print(f"      video {dv:.3f} s, audio {da:.3f} s")
must(abs(dv - DUR) < 0.02, f"the picture is {DUR:.2f} s")
must(abs(da - dv) < 0.12, "the audio is as long as the picture (within an AAC frame or two)")

# ---- the picture at the seam: every pair of neighbouring frames in the first and the last 80 frames, at a quarter of the width.
# Photo instants (k + 1/2) / 6 s are frames 5, 15, 25 ...; the loop point (1439 -> 0) is an ordinary step. The first frame of an H.264 stream is a
# key frame, which is coded a little differently from its neighbour, so the pair that closes the loop may sit slightly above the ordinary ones.
def dump(sel):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vf", f"select={sel},scale=540:960", "-vsync", "0", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1, 960, 540, 3).astype(np.float32)
A, B = dump("lt(n\\,80)"), dump(f"gte(n\\,{NF-80})")
frames = list(A) + list(B)
idx = list(range(80)) + list(range(NF - 80, NF))
ordinary, photo = [], []
for a in range(len(frames) - 1):
    i, j = idx[a], idx[a + 1]
    if j != i + 1:
        continue
    d = float(np.mean(np.abs(frames[a] - frames[a + 1])))
    is_photo = np.floor(j / 60 * 6 - 0.5 + 1e-6) != np.floor(i / 60 * 6 - 0.5 + 1e-6)
    (photo if is_photo else ordinary).append(d)
loop = float(np.mean(np.abs(frames[idx.index(NF - 1)] - frames[0])))
ordinary.sort()
print(f"      ordinary pairs ({len(ordinary)}): median {ordinary[len(ordinary)//2]:.3f}, 90th percentile {ordinary[int(len(ordinary)*0.9)]:.3f}, max {ordinary[-1]:.3f}")
print(f"      photo-instant pairs ({len(photo)}): min {min(photo):.3f}, max {max(photo):.3f}")
print(f"      loop {NF-1}->0: {loop:.3f}")
must(loop < 1.2 * ordinary[-1] + 0.1, "the step that closes the loop is an ordinary step (no bigger than the ordinary steps near it, allowing for the key frame)")
must(loop < 0.6 * min(photo), "the loop step is far smaller than a photo-instant step (it is not a cut)")
must(min(photo) > ordinary[-1], "(sanity) every photo-instant pair is a bigger step than every ordinary pair, as designed")

# ---- the sound of the master
r = subprocess.run([sys.executable, __file__.replace("check-final.py", "check-audio.py"), path, "--final"])
must(r.returncode == 0, "check-audio.py on the mastered track")
print("FINAL CHECK " + ("FAILED: " + "; ".join(fails) if fails else "PASSED"))
sys.exit(1 if fails else 0)
