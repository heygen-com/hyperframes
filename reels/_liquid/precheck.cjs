// usage: node precheck.cjs <reel dir> [final.mp4] [--http]
// Automates the measurable lines of reels/CHECKLIST.md: 1 layout, 2 text size, 3 hook, 4 voice gaps, 5 final hold, 6 audio, 7 seam, 9 spec.
const {chromium}=require("playwright");const path=require("path");const fs=require("fs");const {execSync,spawn}=require("child_process");
(async()=>{
const args=process.argv.slice(2);const http=args.includes("--http");const pos=args.filter(a=>!a.startsWith("--"));
const dir=path.resolve(pos[0]);const mp4=pos[1]?path.resolve(pos[1]):null;
const sched=JSON.parse(fs.readFileSync(dir+"/assets/sched.json"));const DUR=sched.dur,LEAD=sched.LEAD||0.1;
let srv=null,url="file://"+dir+"/dist/index.html";
if(http){const port=8700+Math.floor(Math.random()*90);srv=spawn("/opt/node22/lib/node_modules/http-server/bin/http-server",[dir+"/dist","-p",String(port),"-s"],{stdio:"ignore"});await new Promise(r=>setTimeout(r,1200));url=`http://localhost:${port}/index.html`}
const b=await chromium.launch();const p=await b.newPage({viewport:{width:1080,height:1920}});
const errs=[];p.on("pageerror",e=>errs.push(String(e)));
await p.goto(url);await p.evaluate(()=>document.fonts.ready);await p.waitForTimeout(http?2500:700);
const seek=t=>p.evaluate(t=>{window.__timelines.main.seek(t,false);window.dispatchEvent(new CustomEvent("hf-seek",{detail:{time:t}}))},t);
const shot=async t=>{await seek(t);const buf=await p.screenshot({type:"png"});return await p.evaluate(async b64=>{const img=new Image();img.src="data:image/png;base64,"+b64;await img.decode();const c=document.createElement("canvas");c.width=152;c.height=270;const x=c.getContext("2d");x.drawImage(img,0,0,152,270);const d=x.getImageData(0,0,152,270).data;const g=new Float32Array(152*270);for(let i=0;i<g.length;i++)g[i]=0.299*d[i*4]+0.587*d[i*4+1]+0.114*d[i*4+2];return Array.from(g)},buf.toString("base64"))};
const diff=(a,c)=>{let s=0;for(let i=0;i<a.length;i++)s+=Math.abs(a[i]-c[i]);return s/a.length};
const R=[];const line=(n,name,ok,msg)=>{R.push([n,name,ok,msg]);console.log(`${String(n).padStart(2)} ${name.padEnd(11)} ${ok===null?"MANUAL":ok?"PASS  ":"FAIL  "} ${msg}`)};
// 1 + 2: text boxes every 0.25 s
let worstGap=1e9,worstGapAt="",minSize=1e9,minSizeTxt="",worstMargin=1e9,maxY=0,hits={};
for(let t=0;t<DUR;t+=0.25){await seek(t);const tb=await p.evaluate(()=>(window.__TB||[]).map(r=>({...r})));
 for(const r of tb){if(r.ex){const h=r.y1-r.y0,c=(r.y0+r.y1)/2,nh=h/1.8*1.15;r.y0=c-nh/2;r.y1=c+nh/2}}   // expr() boxes are recorded 1.8x the font size tall (room for fractions)
 for(const r of tb){const m=Math.min(r.x0,1080-r.x1);if(m<worstMargin)worstMargin=m;if(r.y1>maxY)maxY=r.y1;const h=r.y1-r.y0;if(h<minSize&&r.s&&r.s.trim().length>0&&!/^[+−]$/.test(r.s.trim())&&!/MAE\.Academy/.test(r.s)){minSize=h;minSizeTxt=`"${r.s.slice(0,24)}" at t=${t}`}}
 for(let i=0;i<tb.length;i++)for(let j=i+1;j<tb.length;j++){const A=tb[i],B=tb[j];const xo=Math.min(A.x1,B.x1)-Math.max(A.x0,B.x0);if(xo<=2)continue;const gap=Math.max(A.y0,B.y0)-Math.min(A.y1,B.y1);const inside=(P,Q)=>P.x0>=Q.x0-8&&P.x1<=Q.x1+8&&P.y0>=Q.y0-10&&P.y1<=Q.y1+10;if(inside(A,B)||inside(B,A))continue;if(Math.abs((A.x0+A.x1)/2-(B.x0+B.x1)/2)<6&&gap>=0)continue;   // numerator and denominator of one fraction (the bar sits between them)
if(gap<24&&A.s!==B.s&&!/MAE\.Academy/.test(A.s+B.s)){const key=A.s.slice(0,14)+"|"+B.s.slice(0,14);(hits[key]=hits[key]||[]).push([t,gap])}}}
let nO=0,tr=0;for(const k in hits){const a=hits[k];let run=1,mx=1;for(let i=1;i<a.length;i++){run=Math.abs(a[i][0]-a[i-1][0]-0.25)<1e-6?run+1:1;mx=Math.max(mx,run)}if(mx>=2){nO++;const g=Math.min(...a.map(x=>x[1]));if(g<worstGap){worstGap=g;worstGapAt=`t=${a[0][0]}-${a[a.length-1][0]} "${k.replace("|","\" / \"")}"`}}else tr++}
line(1,"Layout",nO===0&&worstMargin>=30&&maxY<=1497,`${nO} text pair(s) closer than 24 px for >= 0.5 s${nO?` (worst ${worstGap.toFixed(0)} px, ${worstGapAt})`:""}; ${tr} transient (< 0.5 s, crossfades: check the stills); smallest side margin ${worstMargin.toFixed(0)} px; lowest text y ${maxY.toFixed(0)}`);
// 11: frame-level swap check (every 0.05 s): two DIFFERENT texts whose boxes intersect while both are > 5 % visible = stacked crossfade
let swapBad=[];for(let t=0;t<DUR;t+=0.05){await seek(t);const tb=await p.evaluate(()=>(window.__TB||[]).map(r=>({...r})));
 for(let i=0;i<tb.length;i++)for(let j=i+1;j<tb.length;j++){const A=tb[i],B=tb[j];if(A.s===B.s||(A.a??1)<0.05||(B.a??1)<0.05)continue;if(/MAE\.Academy/.test(A.s+B.s))continue;
  const xo=Math.min(A.x1,B.x1)-Math.max(A.x0,B.x0),yo=Math.min(A.y1,B.y1)-Math.max(A.y0,B.y0);if(xo<=4||yo<=4)continue;
  const inside=(P,Q)=>P.x0>=Q.x0-8&&P.x1<=Q.x1+8&&P.y0>=Q.y0-10&&P.y1<=Q.y1+10;if(inside(A,B)||inside(B,A))continue;if(A.ex||B.ex)continue;
  swapBad.push(`t=${t.toFixed(2)} "${A.s.slice(0,16)}" x "${B.s.slice(0,16)}"`)}}
line(11,"Swap",swapBad.length===0,swapBad.length?`${swapBad.length} frame(s) with overlapping different texts, first: ${swapBad.slice(0,3).join("; ")}`:"no two different texts overlap in any frame (0.05 s step)");
line(2,"Text >=44",minSize>=44,`min nominal ${minSize.toFixed(0)} px (${minSizeTxt})`);
// 3: motion
const ts=[];for(let t=0;t<=DUR+1e-9;t+=0.125)ts.push(+t.toFixed(3));const fr=[];for(const t of ts)fr.push(await shot(Math.min(t,DUR-0.001)));
const d=[];for(let i=0;i+1<fr.length;i++)d.push(diff(fr[i],fr[i+1]));
const wins=[];for(let i=0;i+4<d.length;i++)wins.push(d.slice(i,i+4).reduce((a,x)=>a+x,0)/4);const mi=wins.indexOf(Math.min(...wins));
line(3,"Hook/motion",d.slice(0,4).every(x=>x>1.0)&&wins[mi]>=0.25,`first 0.5 s ${d.slice(0,4).map(x=>x.toFixed(2)).join(" ")}; stillest 0.5 s ${wins[mi].toFixed(2)} at t=${ts[mi]}`);
// 4: voice gaps
let segs=[];try{segs=JSON.parse(fs.readFileSync(dir+"/voice/segs.json")).segs}catch(e){}
const sp=segs.map(s=>[s[1]+LEAD,s[2]+LEAD]).sort((a,c)=>a[0]-c[0]);let longest=0,lat=0,uncovered=[];
for(let i=0;i+1<sp.length;i++){const g=sp[i+1][0]-sp[i][1];if(g>longest){longest=g;lat=sp[i][1]}if(g>0.6){const a=Math.round(sp[i][1]/0.125),c=Math.round(sp[i+1][0]/0.125);const m=d.slice(a,c).reduce((x,y)=>x+y,0)/Math.max(1,c-a);if(m<=1.0||g>1.5)uncovered.push(`${sp[i][1].toFixed(1)}-${sp[i+1][0].toFixed(1)} s (motion ${m.toFixed(2)})`)}}
line(4,"Voice gaps",segs.length?uncovered.length===0:null,segs.length?(uncovered.length?`gaps > 0.6 s: ${uncovered.join("; ")} (a gap with motion > 1.0 is covered; the VO-to-visual sync (0.1 s) is checked by hand)`:`longest gap ${longest.toFixed(2)} s at t=${lat.toFixed(1)}; sync (0.1 s) checked by hand`):"no voice/segs.json");
// 5: final hold
const lastEnd=sp.length?sp[sp.length-1][1]:0;const tail=d.slice(Math.round((DUR-1.5)/0.125)).reduce((x,y)=>x+y,0)/Math.max(1,d.length-Math.round((DUR-1.5)/0.125));
line(5,"Final hold",null,`last VO ends ${lastEnd.toFixed(2)} s, DUR ${DUR} s (${(DUR-lastEnd).toFixed(1)} s after the last word, the loop fade included); mean motion in the last 1.5 s ${tail.toFixed(2)}; judge by hand that the result stays readable and the dead screen is <= ~1.5 s`);
// 7: seam
const s0=await (async()=>{await seek(0);return await p.screenshot({type:"png"})})();const s1=await (async()=>{await seek(DUR);return await p.screenshot({type:"png"})})();
line(7,"Loop seam",Buffer.compare(s0,s1)===0,"t=0 and t=DUR screenshots "+(Buffer.compare(s0,s1)===0?"identical":"DIFFER")+(errs.length?"; page errors "+errs.length:""));
// 6, 9: from the mp4
if(mp4){const out=execSync(`ffmpeg -i "${mp4}" -af ebur128=peak=true -f null - 2>&1 | grep -E "^\\s+(I|Peak):"`,{encoding:"utf8"});const I=+/I:\s+(-?[\d.]+)/.exec(out)[1],TP=+/Peak:\s+(-?[\d.]+)/.exec(out)[1];
 const tailv=execSync(`ffmpeg -ss ${DUR-0.3} -t 0.3 -i "${mp4}" -af volumedetect -f null - 2>&1 | grep max_volume || true`,{encoding:"utf8"}).trim();
 line(6,"Audio",Math.abs(I+14)<=0.5&&TP<=-1,`${I} LUFS, TP ${TP} dBFS; last 0.3 s ${tailv||"n/a"} (tail fade: check it is well below the body level)`);
 const pr=execSync(`ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate:format=size,duration -of csv=p=0 "${mp4}"`,{encoding:"utf8"}).trim().split(/\s+/).join(" | ");const mb=fs.statSync(mp4).size/1e6;
 let fl="n/a";try{const f=fs.readFileSync(dir+"/out/finish.log","utf8");const m=/isolated single-frame glitches (\d+)/.exec(f);if(m)fl=m[1]}catch(e){}
 line(9,"Spec",/2160,3840,60\/1/.test(pr)&&mb<20&&fl==="0",`${pr}; ${mb.toFixed(1)} MB; flicker glitches ${fl}`)}
else{line(6,"Audio",null,"pass the final mp4 as the 2nd argument");line(9,"Spec",null,"pass the final mp4 as the 2nd argument")}
line(8,"Maths",null,"by hand: re-derive independently; counts on screen/VO/caption agree");line(10,"Caption",null,"by hand: caption.txt vs the stills; quiz answer correct");
const bad=R.filter(r=>r[2]===false);console.log(bad.length?"PRECHECK FAILED: lines "+bad.map(r=>r[0]).join(","):"PRECHECK: all automatic lines pass (manual lines 4-sync, 5, 8, 10 still to confirm)");
await b.close();if(srv)srv.kill();process.exit(bad.length?1:0)})();
