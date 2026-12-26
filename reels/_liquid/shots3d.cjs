// usage: node shots3d.cjs <reel dir> <out dir> t1 t2 ...   (full-size PNGs of a three.js reel's dist/ served over http)
const {chromium}=require("playwright");const {spawn}=require("child_process");const fs=require("fs");const path=require("path");
(async()=>{const [dir,out,...ts]=process.argv.slice(2);fs.mkdirSync(out,{recursive:true});
const port=8800+Math.floor(Math.random()*90);const srv=spawn("/opt/node22/lib/node_modules/http-server/bin/http-server",[path.resolve(dir)+"/dist","-p",String(port),"-s"],{stdio:"ignore"});await new Promise(r=>setTimeout(r,1200));
const b=await chromium.launch({args:["--use-gl=angle","--use-angle=swiftshader","--enable-unsafe-swiftshader","--ignore-gpu-blocklist"]});const p=await b.newPage({viewport:{width:1080,height:1920},deviceScaleFactor:parseFloat(process.env.DSF||"1")});
const errs=[];p.on("pageerror",e=>errs.push(String(e)));p.on("console",m=>{if(m.type()==="error")errs.push(m.text())});
await p.goto(`http://localhost:${port}/index.html`);await p.evaluate(()=>document.fonts.ready);await p.waitForTimeout(2500);
for(const s of ts){const t=parseFloat(s);await p.evaluate(t=>{window.__timelines.main.seek(t,false);window.dispatchEvent(new CustomEvent("hf-seek",{detail:{time:t}}))},t);await p.waitForTimeout(300);
await p.screenshot({path:`${out}/t${t.toFixed(3)}.png`});}
if(errs.length)console.log("ERR",errs.slice(0,6));await b.close();srv.kill()})();
