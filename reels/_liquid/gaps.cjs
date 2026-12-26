// usage (layout only): node gaps.cjs <reel dir> [final.mp4] [--http]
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
let nO=0,tr=0;for(const k in hits){const a=hits[k];let run=1,mx=1;for(let i=1;i<a.length;i++){run=Math.abs(a[i][0]-a[i-1][0]-0.25)<1e-6?run+1:1;mx=Math.max(mx,run)}if(mx>=2){nO++;console.log('   pair',k,'gap',Math.min(...a.map(x=>x[1])).toFixed(0),'t',a[0][0],'-',a[a.length-1][0]);const g=Math.min(...a.map(x=>x[1]));if(g<worstGap){worstGap=g;worstGapAt=`t=${a[0][0]}-${a[a.length-1][0]} "${k.replace("|","\" / \"")}"`}}else tr++}
line(1,"Layout",nO===0&&worstMargin>=30&&maxY<=1497,`${nO} text pair(s) closer than 24 px for >= 0.5 s${nO?` (worst ${worstGap.toFixed(0)} px, ${worstGapAt})`:""}; ${tr} transient (< 0.5 s, crossfades: check the stills); smallest side margin ${worstMargin.toFixed(0)} px; lowest text y ${maxY.toFixed(0)}`);
await b.close();process.exit(R[0][2]?0:1)})();
