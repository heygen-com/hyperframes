import os,json,base64,urllib.request,wave,time,sys
k=os.environ['GEMINI_API_KEY']; MODEL="gemini-2.5-flash-preview-tts"; VOICE="Charon"
STYLE="Speak as a warm, confident engineering tutor: brisk, natural, conversational pace, human, relaxed, no long pauses, not an announcer. Say exactly this text: "
LINES=[
"One circuit. Mesh needs three equations. Nodal needs one.",
"Mesh: each loop takes its own resistors, minus the shared ones, equals its source.",
"Three loops, three equations, solved together: V is six volts.",
"Nodal: every current leaving the top node adds to zero.",
"One equation. V is six volts.",
"Count before you solve. Here, one beats three."]
for i,t in enumerate(LINES,1):
    out=f"line{i}.wav"
    if os.path.exists(out): continue
    body={"contents":[{"parts":[{"text":STYLE+t}]}],"generationConfig":{"responseModalities":["AUDIO"],"speechConfig":{"voiceConfig":{"prebuiltVoiceConfig":{"voiceName":VOICE}}}}}
    for a in range(8):
        try:
            r=urllib.request.Request(f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent",json.dumps(body).encode(),{"Content-Type":"application/json","x-goog-api-key":k})
            d=json.load(urllib.request.urlopen(r,timeout=180)); pcm=base64.b64decode(d['candidates'][0]['content']['parts'][0]['inlineData']['data']); break
        except Exception as e: print(i,"retry",e); time.sleep(25)
    else: sys.exit("fail")
    w=wave.open(out,'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000); w.writeframes(pcm); w.close()
    print(i,len(pcm)/48000,"s")
json.dump({"model":MODEL,"voice":VOICE,"style":STYLE,"lines":LINES},open("voice_settings.json","w"),indent=1)
