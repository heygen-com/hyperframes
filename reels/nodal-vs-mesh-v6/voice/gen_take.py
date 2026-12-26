"""One continuous take of the whole script (natural prosody across sentences), Gemini TTS, voice Charon."""
import os, json, base64, urllib.request, wave, time, sys
k = os.environ["GEMINI_API_KEY"]; MODEL = "gemini-2.5-flash-preview-tts"; VOICE = "Charon"
STYLE = ("Read this aloud like a real engineering tutor talking to one student across the desk: warm, relaxed, genuinely conversational, "
         "natural rhythm, a short natural breath between sentences, steady pace, not rushed, not an announcer, no dramatic emphasis. Text: ")
LINES = ["One circuit. Mesh needs three equations. Nodal needs one.",
         "Mesh: each loop takes its own resistors, minus the shared ones, equals its source.",
         "Three loops, three equations, solved together: V is six volts.",
         "Nodal: every current leaving the top node adds to zero.",
         "One equation. V is six volts.",
         "Count before you solve. Here, one beats three."]
out = sys.argv[1]
body = {"contents": [{"parts": [{"text": STYLE + " ".join(LINES)}]}],
        "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": VOICE}}}}}
for a in range(6):
    try:
        r = urllib.request.Request(f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent", json.dumps(body).encode(), {"Content-Type": "application/json", "x-goog-api-key": k})
        d = json.load(urllib.request.urlopen(r, timeout=240)); pcm = base64.b64decode(d["candidates"][0]["content"]["parts"][0]["inlineData"]["data"]); break
    except Exception as e:
        msg = e.read().decode()[:300] if hasattr(e, "read") else str(e); print("retry", msg.replace("\n", " ")[:200]); time.sleep(30)
else: sys.exit("fail")
w = wave.open(out, "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000); w.writeframes(pcm); w.close()
print(out, len(pcm) / 48000, "s")
json.dump({"model": MODEL, "voice": VOICE, "style": STYLE, "lines": LINES, "mode": "one continuous take"}, open("voice_settings.json", "w"), indent=1)
