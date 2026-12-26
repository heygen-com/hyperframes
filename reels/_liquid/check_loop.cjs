// usage: node check_loop.cjs <reel dir>   generic checks on dist/index.html: loop seam (t=0 vs t=18), motion in the first 0.5 s (>1.0 at 8 fps, 152x270 gray), stillest 0.5 s, text boxes inside the frame
const {chromium}=require("playwright");const path=require("path");const fs=require("fs");
(async()=>{const dir=path.resolve(process.argv[2]);const DUR=JSON.parse(fs.readFileSync(dir+"/assets/sched.json")).dur;
const b=await chromium.launch();const p=await b.newPage({viewport:{width:1080,height:1920}});
const errs=[];p.on("pageerror",e=>errs.push(String(e)));
await p.goto("file://"+dir+"/dist/index.html");await p.evaluate(()=>document.fonts.ready);await p.waitForTimeout(700);
const seek=t=>p.evaluate(t=>{window.__timelines.main.seek(t,false);window.dispatchEvent(new CustomEvent("hf-seek",{detail:{time:t}}))},t);
// gray 152x270 frames, computed in the page from a screenshot
const shot=async t=>{await seek(t);const buf=await p.screenshot({type:"png"});return await p.evaluate(async b64=>{const img=new Image();img.src="data:image/png;base64,"+b64;await img.decode();const c=document.createElement("canvas");c.width=152;c.height=270;const x=c.getContext("2d");x.drawImage(img,0,0,152,270);const d=x.getImageData(0,0,152,270).data;const g=new Float32Array(152*270);for(let i=0;i<g.length;i++)g[i]=0.299*d[4*i]+0.587*d[4*i+1]+0.114*d[4*i+2];return Array.from(g)},buf.toString("base64"))};
const diff=(a,b)=>{let s=0;for(let i=0;i<a.length;i++)s+=Math.abs(a[i]-b[i]);return s/a.length};
let fails=[];
// seam: full-size pixel comparison
const s0=await (async()=>{await seek(0);return (await p.screenshot({type:"png"}))})();const s1=await (async()=>{await seek(DUR);return (await p.screenshot({type:"png"}))})();
const same=Buffer.compare(s0,s1)===0;console.log("loop seam (t=0 vs t=DUR) identical screenshots:",same);if(!same)fails.push("seam");
// motion
const ts=[];for(let t=0;t<=DUR+1e-9;t+=0.125)ts.push(+t.toFixed(3));
const fr=[];for(const t of ts)fr.push(await shot(Math.min(t,DUR-0.001)));
const d=[];for(let i=0;i+1<fr.length;i++)d.push(diff(fr[i],fr[i+1]));
console.log("first 0.5 s @8fps:",d.slice(0,4).map(x=>x.toFixed(2)).join(" "));if(d.slice(0,4).some(x=>x<=1.0))fails.push("hook motion <= 1.0 in 0-0.5 s");
const wins=[];for(let i=0;i+4<d.length;i++)wins.push(d.slice(i,i+4).reduce((a,x)=>a+x,0)/4);
const mi=wins.indexOf(Math.min(...wins));console.log("stillest 0.5 s starts at",ts[mi],"with mean change",wins[mi].toFixed(2));if(wins[mi]<0.25)fails.push("a still half second");
// text boxes inside the frame (settled instants every 0.5 s)
let worst=1e9,bad=0;for(let t=0.5;t<DUR;t+=0.5){await seek(t);const tb=await p.evaluate(()=>window.__TB||[]);for(const r of tb){const m=Math.min(r.x0,r.y0,1080-r.x1,1920-r.y1);if(m<worst)worst=m;if(m<30&&t>1)bad++;}}
console.log("text boxes: smallest margin",worst.toFixed(1),"px; outside 30 px margin:",bad);if(bad)fails.push("labels outside margin");
if(errs.length){console.log("page errors",errs);fails.push("page errors")}
console.log(fails.length?"CHECK FAILED: "+fails.join("; "):"CHECK PASSED");await b.close();process.exit(fails.length?1:0)})();
