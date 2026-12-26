// usage: node swapcheck.cjs <reel dir> [step=0.0167]  -> every frame: two DIFFERENT texts whose boxes intersect while both are > 5 % visible (a stacked crossfade) = FAIL
const {chromium}=require("playwright");const path=require("path");const fs=require("fs");
(async()=>{
const dir=path.resolve(process.argv[2]);const step=+(process.argv[3]||1/60);
const sched=JSON.parse(fs.readFileSync(dir+"/assets/sched.json"));const DUR=sched.dur;
const b=await chromium.launch();const p=await b.newPage({viewport:{width:1080,height:1920}});
await p.goto("file://"+dir+"/dist/index.html");await p.evaluate(()=>document.fonts.ready);await p.waitForTimeout(700);
const bad=[];
for(let t=0;t<DUR+1e-6;t+=step){
 await p.evaluate(t=>{window.__timelines.main.seek(t,false);window.dispatchEvent(new CustomEvent("hf-seek",{detail:{time:t}}))},t);
 const tb=await p.evaluate(()=>(window.__TB||[]).map(r=>({...r})));
 for(let i=0;i<tb.length;i++)for(let j=i+1;j<tb.length;j++){const A=tb[i],B=tb[j];if(A.s===B.s||(A.a??1)<0.05||(B.a??1)<0.05||A.ex||B.ex||A.nc||B.nc)continue;if(/MAE\.Academy/.test(A.s+B.s))continue;
  const xo=Math.min(A.x1,B.x1)-Math.max(A.x0,B.x0),yo=Math.min(A.y1,B.y1)-Math.max(A.y0,B.y0);if(xo<=2||yo<=2)continue;
  bad.push({t:+t.toFixed(3),k:A.s.slice(0,18)+"  x  "+B.s.slice(0,18),a:+(A.a??1).toFixed(2),b:+(B.a??1).toFixed(2)})}}
await b.close();
const by={};for(const o of bad){(by[o.k]=by[o.k]||[]).push(o)}
for(const k in by){const a=by[k];console.log(`  "${k}" ${a.length} frame(s) t=${a[0].t}..${a[a.length-1].t}`)}
console.log(`11 Swap ${bad.length?"FAIL":"PASS"}   ${Object.keys(by).length} overlapping text pair(s) over ${(DUR/step)|0} frames (1/60 s step; boxes intersect while both > 5 % visible)`);
process.exit(bad.length?1:0)})();
