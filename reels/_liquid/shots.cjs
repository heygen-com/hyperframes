// usage: node shots.cjs <reel dir> <out dir> t1 t2 ...   (full-size PNGs of dist/index.html at those times)
const {chromium}=require("playwright");const path=require("path");const fs=require("fs");
(async()=>{const [dir,out,...ts]=process.argv.slice(2);fs.mkdirSync(out,{recursive:true});
const b=await chromium.launch();const p=await b.newPage({viewport:{width:1080,height:1920}});
const errs=[];p.on("pageerror",e=>errs.push(String(e)));
await p.goto("file://"+path.resolve(dir)+"/dist/index.html");await p.evaluate(()=>document.fonts.ready);await p.waitForTimeout(600);
for(const s of ts){const t=parseFloat(s);await p.evaluate(t=>{window.__timelines.main.seek(t,false);window.dispatchEvent(new CustomEvent("hf-seek",{detail:{time:t}}))},t);
await p.screenshot({path:`${out}/t${t.toFixed(3)}.png`});}
if(errs.length)console.log("ERR",errs);await b.close()})();
