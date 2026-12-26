import os,json,base64,urllib.request,wave,time,sys
k=os.environ['GEMINI_API_KEY']; MODEL="gemini-2.5-flash-preview-tts"; VOICE="Charon"
STYLE="Speak as a warm, confident engineering tutor explaining at a whiteboard: natural conversational pace, human, relaxed, not an announcer. Say exactly this text: "
LINES=[
"Same circuit, two methods. One needs three equations. The other needs one.",
"Mesh first. Three windows, so three loop currents.",
"Loop one: its own resistors, two plus six, give eight i-one. The six ohm is shared with loop two, so minus six i-two. The twelve volt source drives it: equals twelve.",
"Loop two: six plus four, ten i-two. Minus six i-one, minus four i-three for the shared ones. The two volt source pushes against it: minus two.",
"Loop three: four plus six, ten i-three, minus four i-two. Now that same source helps: plus two.",
"Solve all three together: i-one is three amps, i-two two, i-three one. V is six times i-one minus i-two: six volts.",
"Now nodal. One unknown, the top node voltage. Every branch current leaves that node, and they all add to zero.",
"V minus twelve over two, plus V over six, plus V minus two over four, plus V over six, equals zero. Times twelve: thirteen V equals seventy-eight. V is six volts.",
"Same answer. So count first: nodes minus one, or one per window. Here, one beats three."]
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
