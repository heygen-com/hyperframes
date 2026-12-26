// usage: node clearance.cjs <reel dir> [step=0.1]  -> every frame: the clear distance from each visible text box to non-text ink (wires, symbols, markers, curves)
// card A (text centre y 500-930): >= 24 px; other cards: >= 8 px (tick labels sit close to their axes by design). Text is suppressed (window.__NOTEXT) for the ink pass.
const {chromium}=require("playwright");const path=require("path");const fs=require("fs");
(async()=>{
const dir=path.resolve(process.argv[2]);const step=+(process.argv[3]||0.1);
const sched=JSON.parse(fs.readFileSync(dir+"/assets/sched.json"));const DUR=sched.dur;
const b=await chromium.launch();const p=await b.newPage({viewport:{width:1080,height:1920}});
await p.goto("file://"+dir+"/dist/index.html");await p.evaluate(()=>document.fonts.ready);await p.waitForTimeout(700);
const seek=t=>p.evaluate(t=>{window.__timelines.main.seek(t,false);window.dispatchEvent(new CustomEvent("hf-seek",{detail:{time:t}}))},t);
const bad=[];let worstA=1e9,frames=0;
for(let t=0;t<DUR+1e-6;t+=step){
 await p.evaluate(()=>{window.__NOTEXT=false});await seek(t);
 const tb=await p.evaluate(()=>(window.__TB||[]).map(r=>({...r})));
 const boxes=tb.filter(r=>(r.a??1)>=0.3&&r.s&&r.s.trim()&&!/MAE\.Academy/.test(r.s)&&!r.ex&&!r.nc&&(r.y0+r.y1)/2>=500&&(r.y0+r.y1)/2<=1480).map(r=>{const cy=(r.y0+r.y1)/2,h=(r.y1-r.y0)*0.75;return {...r,y0:cy-h/2,y1:cy+h/2}});
 if(!boxes.length)continue;frames++;
 await p.evaluate(()=>{window.__NOTEXT=true});await seek(t);
 const buf=await p.screenshot({type:"png"});
 const res=await p.evaluate(async([b64,boxes])=>{const img=new Image();img.src="data:image/png;base64,"+b64;await img.decode();const c=document.createElement("canvas");c.width=1080;c.height=1920;const x=c.getContext("2d");x.drawImage(img,0,0,1080,1920);
  const ink=(d,i)=>{const r=d[i],g=d[i+1],bl=d[i+2];const mx=Math.max(r,g,bl),mn=Math.min(r,g,bl);return (0.3*r+0.59*g+0.11*bl)<185||(mx-mn)>85};
  const out=[];for(const r of boxes){const cy=(r.y0+r.y1)/2;const M=cy<930?24:8;
   const X0=Math.max(0,Math.floor(r.x0-M-60)),X1=Math.min(1080,Math.ceil(r.x1+M+60)),Y0=Math.max(0,Math.floor(r.y0-M-60)),Y1=Math.min(1920,Math.ceil(r.y1+M+60));
   const d=x.getImageData(X0,Y0,X1-X0,Y1-Y0).data,W=X1-X0;let best=1e9,n=0,bx=0,by_=0;
   for(let yy=0;yy<Y1-Y0;yy++)for(let xx=0;xx<W;xx++){const px=X0+xx+0.5,py=Y0+yy+0.5;if(px<42||px>1038||!((py>=530&&py<=895)||(py>=945&&py<=1430)))continue;if(!ink(d,(yy*W+xx)*4))continue;const dx=Math.max(r.x0-px,0,px-r.x1),dy=Math.max(r.y0-py,0,py-r.y1);const dist=Math.hypot(dx,dy);if(dist<M){n++;if(dist<best){best=dist;bx=Math.round(px);by_=Math.round(py)}}}
   if(n>=4)out.push({s:r.s,M,best:Math.round(best),n,ix:bx,iy:by_,x:Math.round((r.x0+r.x1)/2),y:Math.round(cy)})}
  return out},[buf.toString("base64"),boxes]);
 for(const o of res){bad.push({t:+t.toFixed(2),...o});if(o.M===24&&o.best<worstA)worstA=o.best}
}
await b.close();
// summarise: per text, the time ranges violated
const by={};for(const o of bad){const k=o.s+"@"+o.M;(by[k]=by[k]||[]).push(o)}
for(const k in by){const a=by[k];console.log(`  "${k}" ${a.length} frame(s) t=${a[0].t}..${a[a.length-1].t} worst clear ${Math.min(...a.map(x=>x.best))}px (need ${a[0].M})  at (${a[0].x},${a[0].y}) nearest ink (${a[0].ix},${a[0].iy})`)}
console.log(`12 Clearance ${bad.length===0?"PASS":"FAIL"}   ${frames} frames, ${Object.keys(by).length} text(s) closer than the limit to non-text ink`);
process.exit(bad.length?1:0)})();
