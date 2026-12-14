#!/usr/bin/env node
import {readFileSync,writeFileSync,cpSync,existsSync,mkdirSync,readdirSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {resolve,dirname,join} from 'node:path'
import {nativeProject} from './native.mjs'
import {presets} from './brands.mjs'
import {world} from './world.mjs'
import {animate} from './motion.mjs'
import {placeHosted,hostedIn} from './hosted.mjs'
const here=dirname(fileURLToPath(import.meta.url)),base=resolve(here,'..')
const [src,out,flag,selected,...extra]=process.argv.slice(2)
const version='3.0.0'
if(src==='--version'){console.log('agent-wrapped '+version+' · Claude orange film');process.exit(0)}
if(flag!==undefined && (flag!=='--surface'||!selected||extra.length))throw Error('Optional flag: --surface claude|codex|chatgpt|agent')
if(!src||!out)throw Error('Usage: node scripts/build.mjs story.json NEW_PROJECT_DIRECTORY')
if(existsSync(out)&&readdirSync(out).length)throw Error('Use a fresh directory to preserve existing edits.')
const d=JSON.parse(readFileSync(src,'utf8'))
const validate=(ok,message)=>{if(!ok)throw Error(message)}
function clean(s,n,key){
 validate(typeof s==='string'&&s.trim()&&[...s.trim()].length<=n&&!/[\u0000-\u001F\u007F]/.test(s),key+' needs 1–'+n+' printable characters')
 return s.trim()
}
const count=(x,lo=1,hi=9999999)=>Number.isSafeInteger(x)&&x>=lo&&x<=hi
const canonical=s=>typeof s==='string' && /^claude(?:[ _-]?code)?$/i.test(s.trim())?'claude':s
if(selected && d.surface && canonical(selected)!==canonical(d.surface))throw Error('Source and requested surface differ. Use the matching history.')
const brand=canonical(selected||d.surface||'agent')
validate(Object.hasOwn(presets,brand),'Unsupported theme')
const theme=presets[brand]
const hasMood=!!d.sunny||!!d.spicy, hasToken=d.tokens!==undefined
if(hasMood){
 for(const key of ['sunny','spicy']){
   const o=d[key]; validate(o,'Give both sides of the joke')
   for(const [k,n] of Object.entries({day:22,quote:46,tag:58}))o[k]=clean(o[k],n,key+k)
 }
 clean(d.evidence?.moods,900,'Evidence for both excerpts')
}
if(hasToken){
 validate(count(d.tokens,1,Number.MAX_SAFE_INTEGER),'Check the daily token count')
 d.tokenDate=clean(d.tokenDate,23,'Token date')
 d.tokenJoke=clean(d.tokenJoke,75,'Token joke')
 d.tokenScope=clean(d.tokenScope,54,'Usage coverage')
 clean(d.evidence?.tokens,900,'Token source')
}
const measured=d.prompts!==undefined,hasHour=d.hours!==undefined,hasDay=d.busiestDate!==undefined
const hasRanks=d.repeated?.length>0,hasFav=d.favorite!==undefined
const props=['heart','hello','clock','director','goblin']
for(const [k,n] of Object.entries({name:19,period:14,scope:51,memorySetup:66,memoryPayoff:76,persona:23,why:75}))d[k]=clean(d[k],n,k)
for(const [k,n] of Object.entries({timezone:24,memoryDate:23,favorite:30,favoriteAside:66,theme:21}))if(d[k]!=null)d[k]=clean(d[k],n,k)
validate(typeof d.demo==='boolean'||d.demo===undefined,'Invalid demo flag')
validate(props.includes(d.memoryProp||'hello')&&props.includes(d.styleProp||'director'),'Invalid charm')
if(measured)validate(count(d.prompts)&&count(d.chats,1,d.prompts),'Check chats and prompt counts')
if(hasHour)validate(measured&&d.timezone&&Array.isArray(d.hours)&&d.hours.length===24&&d.hours.every(x=>count(x,0))&&d.hours.reduce((a,b)=>a+b,0)===d.prompts,'24 hourly totals must sum to prompts. Name the time zone.')
if(hasDay)validate(measured&&count(d.activeDays,1,366)&&count(d.onBusiestDate,1,d.prompts)&&/^\d{4}-\d\d-\d\d$/.test(d.busiestDate)&&new Date(d.busiestDate).toISOString().startsWith(d.busiestDate),'Check date and activity counts')
if(hasRanks){
 validate(measured&&Array.isArray(d.repeated)&&d.repeated.length<=(brand==='claude'?5:3),'Include up to 5 ranked prompts for Claude or 3 elsewhere')
 d.repeated.forEach((a,i)=>{a.text=clean(a.text,24,'phrase');validate(count(a.count,2,d.prompts)&&(!i||d.repeated[i-1].count>=a.count),'Check repeated prompt order/count')})
}
if(hasFav)validate(d.favoriteAside,'Explain this selection')
if(!measured)validate(d.theme,'Give the memory-only story a short theme')
for(const key of ['memory','why',...(measured?['stats']:[]),...(hasFav?['favorite']:[])])clean(d.evidence?.[key],900,'Private evidence for '+key)
const fmt=x=>x.toLocaleString('en-US'),esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;')
const vars=new Map()
function bind(k,v=d[k]){
  vars.set(k,{id:k,type:'string',label:k.replace(/([A-Z])/g,' $1'),default:v})
  return 'data-var-text="'+k+'">'+esc(v)
}
const owner=d.name==='You'?'Your':d.name+(/s$/i.test(d.name)?'’':'’s')
// Claude has its own scene timeline and renderer. Keep it out of the chat builder.
if(brand==='claude'){
 const {claudeFilm}=await import('./claude.mjs')
 await claudeFilm({d,owner,esc,fmt,clean,validate,count,base,out:resolve(out),version})
 process.exit(0)
}
const fields=[
 ['#fff6e6','#3ce6ac'],['#fff6e6','#6aeefc'],['#fff6e6','#3ce6ac'],['#033337','#003038'],['#fff6e6','#f3a6ff'],['#fff6e6','#6aeefc'],['#361a45','#5d3378'],['#fff6e6','#3ce6ac'],['#fff6e6','#6aeefc']
]
fields.push(fields[2],fields[4],fields[1])
const parts=[]
const add=(id,idx,frames,body)=>parts.push({id,idx,frames,body})
add('cover',0,94,`
<div class="block hero"><div class="owner accent" data-fit="825,92" ${bind('owner',owner)}</div>
<div class="display wordmark mast1" data-fit="850,190">${theme.name}</div><div class="display wordmark mast2" data-fit="850,190">Wrapped</div>
<div class="year accent" data-fit="812,85" ${bind('period')}</div></div>`)
if(hasMood)for(const [key,n] of [['sunny',9],['spicy',10]]){
  const o=d[key]
  add(key,n,n===9?115:133,`<div class="block moods">
  <div class="note moodlabel">${brand==='agent'?(n===9?'A high point':'A low point'):(n===9?'Best mood?':'Worst mood?')}</div>
  <div class="display moodday accent" data-fit="850,169" ${bind(key+'Day',o.day)}</div>
  <div class="display moodquote bal" data-fit="842,252" ${bind(key+'Quote','“'+o.quote+'”')}</div>
  <div class="note moodstamp bal" data-fit="811,144" ${bind(key+'Tag',o.tag)}</div>
  </div>`)
}
if(measured)add('total',1,126,`<div class="block total">
<div class="intro note">You sent</div>
<div class="big accent count" data-fit="845,340">${fmt(d.prompts)}</div>
<div class="display noun">${d.prompts===1?'prompt':'prompts'}</div>
<div class="note secondary">across ${fmt(d.chats)} ${d.chats===1?'chat':'chats'}.</div>
<div class="source bal" data-fit="854,90" ${bind('scope')}</div></div>`)
let range=''
if(hasHour){
 const max=Math.max(...d.hours),h=d.hours.indexOf(max)
 const suffix=n=>n%24>=12?'PM':'AM',hour=n=>n%12||12
 range=hour(h)+(suffix(h)!==suffix(h+1)?' '+suffix(h):'')+'–'+hour(h+1)+' '+suffix(h+1)
 add('hour',2,146,`
 <div class="block dial"><div class="note">${d.hours.filter(n=>n===max).length>1?'One of your peak hours':'Your peak hour'}</div>
 <div class="big accent" data-fit="854,222">${range}</div>
 <div class="small local" data-fit="840,66">${fmt(max)} ${max===1?'prompt':'prompts'} · ${esc(d.timezone)}</div></div>
 <div class="graph"><div class="bars">${d.hours.map((v,i)=>`<i title="${i}h · ${v}" class="bar${v===max?' hi':''}" style="height:${(100*v/max).toFixed(3)}%"></i>`).join('')}</div>
 <div class="axis"><span>12 AM</span><span>6 AM</span><span>Noon</span><span>6 PM</span><span>12 AM</span></div></div>`)
}
if(hasDay){
 const date=new Date(d.busiestDate+'T00:00:00Z')
 const label=k=>date.toLocaleString('en-US',{[k]:'long',timeZone:'UTC'})
 add('day',3,138,`<div class="block day">
 <div class="display dayTitle" data-fit="848,110">Your busiest day</div>
 <div class="posts">${'<i></i>'.repeat(7)}</div><div class="paper"><div class="month">${label('month')}</div>
 <div class="big dateNum">${date.getUTCDate()}</div><div class="dow">${label('weekday')}</div></div>
 <div class="display dayMain" data-fit="849,110">${fmt(d.onBusiestDate)} ${d.onBusiestDate===1?'prompt':'prompts'}</div>
 <div class="note daySub" data-fit="852,120">${d.activeDays===1?'Your only active day.':'You chatted on '+fmt(d.activeDays)+' different days.'}</div></div>`)
}
if(hasToken){
 const magnitude=d.tokens>=1e9?1e9:d.tokens>=1e6?1e6:d.tokens>=1e3?1e3:1
 const compact=(d.tokens/magnitude).toLocaleString('en-US',{maximumFractionDigits:2})+({1:'',1000:'K',1000000:'M',1000000000:'B'})[magnitude]
 add('tokens',11,150,`<div class="block tokens">
 <div class="note tokentitle">Biggest token day</div>
 <div class="display accent tokenTotal" data-fit="850,253">${compact}</div>
 <div class="peakdate" data-fit="850,83" ${bind('tokenDate')}</div>
 <div class="note tokenJoke bal" data-fit="840,200" ${bind('tokenJoke')}</div>
 <div class="small tokenScope bal" data-fit="840,88" ${bind('tokenScope')}</div></div>`)
}
if(hasRanks)add('phrases',4,142,`<div class="block rank"><div class="display rankTitle bal" data-fit="850,236">Your most repeated<br>short prompts</div>
 ${d.repeated.map(({text,count},i)=>`<div class="line"><span class="index accent">${i+1}</span><span class="term${text===d.favorite?' feature':''}" data-fit="600,114" ${bind('phrase'+i,text)}</span><span class="plays accent">${fmt(count)}×</span></div>`).join('')}</div>`)
if(hasFav)add('favorite',5,134,`
<div class="block favorite"><div class="note">Your favorite request</div>
<div class="big accent" data-fit="630,220" ${bind('quotation',d.favorite)}</div>
<div class="note aside bal" data-fit="780,180" ${bind('favoriteAside')}</div></div>`)
add('memory',6,230,`<div class="block memoryHeader"><div class="small accent" data-fit="850,60" ${bind('memoryDate',d.memoryDate||d.period)}</div><div class="display" data-fit="850,108">My favorite memory</div></div>

<div class="block memory before"><div class="display remember bal" data-fit="854,321" ${bind('memorySetup')}</div></div>
<div class="block memory after"><div class="display remember bal" data-fit="854,321" ${bind('memoryPayoff')}</div></div>`)
add('style',7,162,`
<div class="block style"><div class="note">Your agent style</div>
<div class="display title accent" data-fit="850,144" ${bind('persona')}</div>
<div class="note explain bal" data-fit="806,220" ${bind('why')}</div></div>`)
const cells=measured?[['Prompts',fmt(d.prompts)],['Chats',fmt(d.chats)]]:[['Theme',d.theme],['Memory',d.memoryDate||d.period]]
if(hasHour)cells.push(['Peak hour',range])
if(hasFav)cells.push(['Signature prompt','“'+d.favorite+'”'])
if(hasDay&&cells.length===3)cells.push(['Active days',fmt(d.activeDays)])
add('card',8,161,`
<div class="recap"><div class="small" data-fit="842,57" ${bind('byline',owner+' agent style')}</div>
<div class="display super accent" data-fit="850,144" ${bind('persona')}</div>
<div class="matrix">${cells.map(([k,v])=>`<div class="item"><div class="key">${esc(k)}</div><div class="val" data-fit="405,87">${esc(v)}</div></div>`).join('')}</div>
<div class="display sign"><span>${theme.name} Wrapped</span><span class="accent" data-fit="339,65" ${bind('period')}</span></div>
${measured?'':'<div class="small" style="margin-top:30px" '+bind('scope')+'</div>'}</div>`)
let styles=readFileSync(join(here,'style.css'),'utf8')
const dest=resolve(out)
mkdirSync(join(dest,'compositions'),{recursive:true})
cpSync(join(base,'assets'),join(dest,'assets'),{recursive:true,filter:p=>p!==join(base,'assets','claude')&&p!==join(base,'assets','hosted.json')})
await placeHosted(base,hostedIn(base,'assets').filter(p=>brand==='codex'||p!=='assets/codex.png').map(p=>[p,join(dest,p)]))
const write=(name,s)=>writeFileSync(join(dest,name),s+'\n')
if(brand!=='agent'){
 nativeProject({brand,d,theme,parts,range,esc,fmt,write,here,measured,hasDay,hasFav,hasHour})
 process.exit(0)
}
const attr='data-width="1080" data-height="1920"'
let frames=0
const plan=[]
const hosts=parts.map(({id,idx,frames:length,body})=>{
 const start=(frames/30).toFixed(6)
 const modeProp=idx===9?'heart':idx===10?'clock':idx===11?'director':idx===2?'clock':(idx===5||idx===7)?(d.styleProp||'director'):idx===6?'heart':'hello'
 plan.push({mode:idx,prop:modeProp,s:frames/30})
 if(idx===6)plan.push({mode:6,prop:d.memoryProp||'hello',s:frames/30+3.28})
 frames+=length
 const duration=(Number((frames/30).toFixed(6))-Number(start)).toFixed(6)
 const [ink,accent]=fields[idx]
 write('compositions/'+id+'.html',`<template>
<style>
${styles}
</style>
<div id="root" data-composition-id="${id}" ${attr} style="--ink:${ink};--accent:${accent}">
<div id="${id}-art" class="art">${body}</div>
${d.demo?'<div class="demo">FICTIONAL DEMO</div>':''}
</div>
<script>
{
 ${animate.toString()}
 const node=document.querySelector('#${id}-art');
 const tl=animate(node,"${id}",${duration},${Boolean(hasFav&&d.repeated?.some(r=>r.text===d.favorite))},${hasDay},'${theme.pop}');
 window.__timelines["${id}"]=tl;
}
</script>
</template>`)
 return `<div class="clip" id="${id}" data-composition-id="${id}" data-composition-src="compositions/${id}.html" data-start="${start}" data-duration="${duration}" data-track-index="1" data-track-kind="graphics" ${attr}></div>`
})
const duration=(frames/30).toFixed(6)
const assets=[...new Set(plan.map(x=>x.prop))]
write('compositions/flow.html',`<template>
<style>
#root{position:absolute;inset:0;overflow:hidden}
#silk{position:absolute;inset:0;width:1080px;height:1920px;display:block}
.guide{position:absolute;left:0;top:0;transform-origin:0 0;width:624px;height:624px;filter:drop-shadow(0 12px 14px #020b2528)}
.prop{position:absolute;inset:0;background-size:800% 500%;background-repeat:no-repeat}
</style>
<div id="root" data-composition-id="flow" ${attr}>
<canvas id="silk" width="1080" height="1920" data-layout-ignore></canvas>
<div class="guide" data-layout-allow-overflow>${assets.map(k=>'<div class="prop" data-prop="'+k+'" style="background-image:url(assets/'+k+'.webp)"></div>').join('')}</div>
</div>
<script>
{
 ${world.toString()}
 const tl=world(document.querySelector('#silk').parentElement,${JSON.stringify(plan)},${duration},${JSON.stringify(theme.palette)});
 window.__timelines["flow"]=tl;
}
</script>
</template>`)
write('index.html',`<!doctype html>
<html lang="en" data-resolution="portrait" data-composition-variables='${esc(JSON.stringify([...vars.values()]))}'>
<head><meta charset="UTF-8"><meta name="viewport" content="width=1080, height=1920">
<title>${theme.name} Wrapped</title><script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
<style>*{margin:0;padding:0;box-sizing:border-box}html,body,#root{position:relative;width:1080px;height:1920px;overflow:hidden;background:#071b20}</style></head>
<body><div id="root" data-composition-id="main" data-start="0" data-duration="${duration}" ${attr}>
 <div class="clip" id="flow" data-composition-id="flow" data-composition-src="compositions/flow.html" data-start="0" data-duration="${duration}" data-track-index="0" data-track-kind="graphics" ${attr}></div>
 ${hosts.join('\n ')}
 <audio id="soundtrack" class="clip" src="assets/soundtrack.mp3" data-start="0" data-duration="${duration}" data-fade-out="1.15" data-track-index="2" data-volume="1"></audio>
</div><script>window.__timelines=window.__timelines||{};window.__timelines["main"]=gsap.timeline({paused:true});</script></body></html>`)
write('hyperframes.json',JSON.stringify({paths:{blocks:'compositions',assets:'assets'},authoringSkill:'agent-wrapped'},null,2))
write('package.json',JSON.stringify({name:'agent-wrapped-film',private:true,scripts:Object.fromEntries(['preview','check','render'].map(k=>[k,'npx --yes hyperframes@0.10.43 '+k]))},null,2))
console.log('Built '+parts.length+' scenes, '+frames+' frames, '+duration+' seconds in '+dest)
