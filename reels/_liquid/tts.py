"""Gemini TTS (flash, voice Charon), one request -> one 24 kHz mono wav.  usage: tts.py out.wav calm|hook "text" """
import os, json, base64, urllib.request, wave, time, sys
k = os.environ["GEMINI_API_KEY"]; MODEL = "gemini-2.5-flash-preview-tts"; VOICE = "Charon"
STYLES = {
 "calm": ("Read this aloud like a real engineering tutor talking to one student across the desk: warm, relaxed, genuinely conversational, "
          "natural rhythm, a short natural breath between sentences, steady pace, not rushed, not an announcer, no dramatic emphasis. Text: "),
 "hook": ("Say this like a confident engineering creator opening a short video to a friend: punchy, energetic, clear, a slight smile in the voice, "
          "natural human delivery, quick pace, not shouting, not a movie-trailer announcer. Text: "),
}
out, style, text = sys.argv[1], sys.argv[2], sys.argv[3]
body = {"contents": [{"parts": [{"text": STYLES[style] + text}]}],
        "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": VOICE}}}}}
for a in range(8):
    try:
        r = urllib.request.Request(f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent", json.dumps(body).encode(), {"Content-Type": "application/json", "x-goog-api-key": k})
        d = json.load(urllib.request.urlopen(r, timeout=240)); pcm = base64.b64decode(d["candidates"][0]["content"]["parts"][0]["inlineData"]["data"]); break
    except Exception as e:
        msg = e.read().decode()[:300] if hasattr(e, "read") else str(e); print("retry", msg.replace("\n", " ")[:200], flush=True); time.sleep(30)
else: sys.exit("fail")
w = wave.open(out, "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000); w.writeframes(pcm); w.close()
meta = out[:-4] + ".json"; json.dump({"model": MODEL, "voice": VOICE, "style": STYLES[style], "text": text}, open(meta, "w"), indent=1)
print(out, round(len(pcm) / 48000, 3), "s")
