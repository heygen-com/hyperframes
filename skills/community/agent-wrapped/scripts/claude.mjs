import {cpSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {placeHosted} from './hosted.mjs'
import {cliScripts} from './cli-spec.mjs'
import {join} from 'node:path'

// The 16 positions are stable IDs for the painter, guide and shot cues.
// Collapsing a position removes its timing and transitions directly to the next kept card.
const titles=['opening','praise','critique','prompts','lunch','hour','calendar','receipt','ranking','signature','heart','rule','zoom','pack','title','recap']
const stops=[0,84,196,318,420,508,620,724,879,1004,1116,1200,1370,1464,1536,1647,1800]
const fixed=n=>n.toFixed(6)
const num=(n,one)=>n===1?one:one+'s'
const compact=n=>new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:2}).format(n)
const datePart=(day,key)=>new Date(day+'T12:00:00Z').toLocaleString('en-US',{[key]:'long',timeZone:'UTC'})
function getRange(i){
 const ampm=h=>h%24<12?'AM':'PM'
 return (i%12||12)+(ampm(i)!==ampm(i+1)?' '+ampm(i):'')+'–'+((i+1)%12||12)+' '+ampm(i+1)
}

export async function claudeFilm({d,owner,esc,fmt,clean,validate,count,base,out,version}){
 const hasTerm=d.term!==undefined||d.termCount!==undefined
 if(hasTerm){
   d.term=clean(d.term,20,'Word or phrase')
   validate(d.prompts && count(d.termCount,1,d.prompts),'Check how many prompts contain the word')
   if(d.termAside!=null)d.termAside=clean(d.termAside,54,'Word aside')
 }
 if(d.memoryStamp!=null||d.memoryRepeats!=null){
   d.memoryStamp=clean(d.memoryStamp,20,'Memory stamp')
   validate(count(d.memoryRepeats,2,4),'Use two to four verified repetitions')
 }
 const film=join(base,'scripts','claude'),common=join(base,'assets'),art=join(common,'claude')
 const read=f=>readFileSync(join(film,f),'utf8')
 const spark=readFileSync(join(common,'claude-spark.svg'),'utf8').trim().replace('fill="#d97757"','fill="currentColor"')
 const logo=(name='Claude')=>`<div class="bug">${spark}${name}</div>`
 const sheet=(name,cls)=>`<div class="mascot ${cls}" style="background-image:url(assets/${name}.webp)"></div>`
 const ownerLine=owner+' Claude Wrapped'
 const vars=new Map()
 function mark(k,v){
   vars.set(k,{id:k,type:'string',label:k.replace(/([A-Z])/g,' $1'),default:v})
   return `<span data-var-text="${k}">${esc(v)}</span>`
 }
 // All input strings are escaped at insertion. No story object is serialized into the project.
 const at=(top,cls,inner,style='',attrs='')=>`<div class="a ${cls}" style="top:${top}px;${style}" ${attrs}>${inner}</div>`
 const one=(cls,width,px,inner,style='')=>`<span class="one ${cls}" data-fit="${width}" style="margin-inline:auto;font-size:${px}px;${style}">${inner}</span>`
 const box=(size,h)=>`data-box="${size},${h}" style="font-size:${size}px"`
 const phrase=(size,h,inner,cls='')=>`<div class="${cls}" ${box(size,h)}>${inner}</div>`
 const shots=new Map(),grid=[]
 const period=esc(d.period)
 const coverPeriod=/^\d{4}$/.test(d.period)?d.period.split('').join(' '):d.period
 const styleProp=d.styleProp||'spark'
 const add=(id,markup)=>shots.set(id,markup)
 add(1,at(555,'label',one('',442,24,mark('yourName',owner)))+
   at(597,'',one('display',460,105,'Claude'))+
   at(696,'',one('display',464,109,'<em>Wrapped</em>'))+
   at(841,'label accent',one('',432,24,esc(coverPeriod))))
 if(d.sunny){
   add(2,at(194,'paper note',`<span class="pin"></span>
     <div class="label accent">${one('',382,24,'Best mood? &nbsp; '+esc(d.sunny.day))}</div>
     <div class="quote" style="margin:26px 0 18px">${phrase(61,138,'“'+esc(d.sunny.quote)+'”')}</div>
     ${phrase(23,58,mark('praisePunchline',d.sunny.tag),'s')}`))
   // Keep the quote verbatim. Italicize a word inside it, never interpret it as HTML.
   const words=d.spicy.quote.split(/(\s+)/)
   const emphasis=words.reduce((a,b)=>a.length>=b.length?a:b,'')
   const quote=words.map((w,i)=>i===words.indexOf(emphasis)?`<em style="display:inline-block;max-width:100%">${esc(w)}</em>`:esc(w)).join('')
   add(3,at(296,'label accent',one('',440,24,'Worst mood? &nbsp; '+esc(d.spicy.day)))+
     at(348,'display',phrase(66,210,'“'+quote+'”'),'width:455px;height:213px;display:grid;align-items:center;line-height:1.02')+
     at(604,'under',phrase(26,89,mark('critiquePunchline',d.spicy.tag)),'width:432px'))
 }
 if(d.prompts){
   grid.push(['Prompts',fmt(d.prompts)],['Chats',fmt(d.chats)])
   add(4,at(319,'label','You sent')+
     at(371,'',one('big accent',470,174,`<span class="sum">${fmt(d.prompts)}</span>`),'height:164px;display:grid;align-items:center')+
     at(548,'',one('display',444,61,num(d.prompts,'prompt')))+
     at(628,'under',`across ${fmt(d.chats)} ${num(d.chats,'chat')}.`))
 }else grid.push(['Theme',d.theme],['Memory',d.memoryDate||d.period])
 if(d.hours){
   const max=Math.max(...d.hours),h=d.hours.indexOf(max),range=getRange(h)
   const tie=d.hours.filter(n=>n===max).length>1
   const [ask,aside]=h<5?['Who took the<br>night shift?','The sun was off duty.']:
     h<9?['Your morning<br>routine?','Coffee had competition.']:
     h<12?['Your busiest<br>hour?','The morning had plans.']:
     h<14?['Your favorite<br>lunch plan?','Apparently, it was Claude.']:
     h<18?['Your busiest<br>hour?','The afternoon had plans.']:
     ['Your evening<br>plans?','Apparently, they involved Claude.']
   add(5,at(644,'display',ask,'font-size:66px')+at(805,'s',aside))
   add(6,at(234,'label',tie?'One of your busiest hours':'Your busiest hour')+
     at(288,'',one('big accent',452,126,esc(range)),'height:141px;display:grid;align-items:center')+
     at(459,'under',one('',446,28,`${fmt(max)} ${num(max,'prompt')} · ${esc(d.timezone)}`))+
     at(714,'axis','<span>12 AM</span><span>6 AM</span><span>Noon</span><span>6 PM</span><span>12 AM</span>'))
   grid.push(['Peak hour',range])
 }
 if(d.busiestDate){
   const date=d.busiestDate
   const rings=Array.from({length:7},(_,i)=>`<i style="left:${41+44*i}px"></i>`).join('')
   add(7,at(164,'',one('display',444,52,'Your busiest day'))+
     at(290,'dateblock paper',rings+`<div class="month">${datePart(date,'month')}</div>`+
       at(93,'',one('big',309,222,+date.slice(-2)))+at(308,'label',datePart(date,'weekday')))+
     at(745,'',one('display',404,46,fmt(d.onBusiestDate)+' '+num(d.onBusiestDate,'prompt'))+
       `<div class="s" style="margin-top:13px">${d.onBusiestDate>20?'The calendar needed a minute.':'A date for the calendar.'}</div>`,
       'color:var(--ink);background:var(--paper);padding:18px 6px;width:424px;transform:rotate(-3deg);box-shadow:0 5px 16px #0002'))
 }
 if(d.tokens){
   const stamp=esc(d.tokenDate)+(/^\d{4}$/.test(d.period)&&!d.tokenDate.includes(d.period)?' · '+period:'')
   const bars=Array.from({length:60},(_,i)=>`<i style="width:${1+(i*7+i*i+Math.floor(i/3))%4}px"></i>`).join('')
   add(8,at(151,'receipt',logo()+'<div class="dash"></div><div class="label">Biggest token day</div>'+
     one('big',355,109,compact(d.tokens),'margin-top:26px;margin-bottom:18px')+
     one('tiny',352,16,stamp)+'<div class="dash"></div>'+
     phrase(27,93,mark('tokenJoke',d.tokenJoke),'under')+
     `<div style="margin-top:23px">${phrase(17,43,esc(d.tokenScope),'s')}</div>
        <div class="code">${bars}</div>${one('tiny',355,16,fmt(d.tokens)+' '+num(d.tokens,'TOKEN'))}`))
 }
 if(d.repeated?.length){
   const n=d.repeated.length,top=280+(5-n)*36
   const rows=d.repeated.map(({text,count},i)=>{
     const chosen=d.favorite&&text.toLowerCase()===d.favorite.toLowerCase()
     const digits=fmt(count).length
     return `<div class="rline${chosen?' chosen':''}"><span class="s">${i+1}</span>${one('lineword',Math.min(287,345-14*digits),45,esc(text),'margin:0')}<span class="freq">${fmt(count)}×</span></div>`
   }).join('')
   add(9,at(top-113,'',one('display',444,68,'On repeat'))+at(top,'rank',rows)+at(top+n*84+35,'s accent','Most repeated short prompts'))
 }
 if(d.favorite){
   grid.push(['Signature prompt',d.favorite])
   const caret='<svg aria-hidden="true" width="11" height="7" viewBox="0 0 11 7" fill="none" style="display:inline-block;vertical-align:middle"><path d="M1 1.2L5.5 5.6L10 1.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
   add(10,at(267,'label paper','Your signature prompt','padding:11px 22px;width:fit-content;border-radius:26px;transform:rotate(-4deg)')+
     at(368,'composer paper',`<div style="font:500 64px/1 var(--ui);letter-spacing:-.04em;white-space:nowrap">${one('verb',384,64,mark('signature',d.favorite))}<i style="border-right:3px solid var(--edge);margin-left:5px;height:.84em;display:inline-block;vertical-align:-.05em"></i></div><div class="uirow"><span class="plus">+</span><span style="display:inline-flex;align-items:center;gap:5px">Sonnet${caret}</span><span class="send">↑</span></div>`)+
     at(657,'under glass',phrase(28,98,esc(d.favoriteAside)),'width:418px;border-radius:var(--r);transform:rotate(3deg)'))
 }

 add(11,at(634,'label',one('',436,24,esc(d.memoryDate||d.period)))+at(689,'display','My favorite<br><em>memory?</em>','font-size:74px'))
 if(d.memoryStamp){
   const stack=Array.from({length:d.memoryRepeats},(_,i)=>one('display',421,78,esc(d.memoryStamp),
     'line-height:.93;color:var(--'+(i===d.memoryRepeats-1?'paper':'accent')+')')).join('')
   add(12,at(185,'label accent',phrase(24,76,mark('memorySetup',d.memorySetup)),'width:426px;height:85px;display:grid;align-items:end')+
     at(284,'stack',stack)+at(604,'s','')+
     at(621,'display accent',phrase(40,145,mark('memoryPayoff',d.memoryPayoff)),'width:436px'))
 }else{
   add(12,at(209,'label accent','You started here.')+
     at(268,'recall',phrase(60,220,mark('memorySetup',d.memorySetup),'display'),'height:227px;width:438px')+
     at(543,'s','And this is where we landed.')+
     at(601,'display accent',phrase(44,179,mark('memoryPayoff',d.memoryPayoff)),'width:439px;color:var(--soft)'))
 }
 if(hasTerm){
   add(13,at(174,'label','You mentioned')+
     at(372,'',one('big',447,149,esc(d.term)),'height:157px;display:grid;align-items:center')+
     at(700,'under',`in <b>${fmt(d.termCount)}</b> ${num(d.termCount,'prompt')}.`)+
     at(748,'s accent',phrase(23,74,esc(d.termAside||d.why)),'width:431px'))
 }else{
   add(13,at(174,'label','What gave you away?')+
     at(338,'display',phrase(64,243,mark('clue',d.why)),'width:441px;height:249px;display:grid;align-items:center')+
     at(700,'under','')+at(750,'s accent',''))
 }
 add(14,'<div class="wrapper">'+at(174,'crease packet','<span class="shine"></span><div class="seal"></div>'+
   at(145,'',logo())+at(242,'display','Your<br><em>title?</em>','font-size:90px')+
   at(479,'tiny',period+' &nbsp; / &nbsp; 01 OF 01'))+at(174,'crease lid','')+'</div>')
 add(15,at(174,'trade',`<span class="shine"></span><div class="face" style="background-image:url(assets/fire.jpg)">${sheet(styleProp,'slate')}</div>`+
   at(391,'display name',phrase(59,139,mark('recapTitle',d.persona)),'width:348px;height:144px')+
   at(554,'stamp','<span>Claude</span><span>01 / 01</span>','width:342px;color:var(--soft);border-top:1px solid #fff5;padding-top:14px')))
 if(d.busiestDate)grid.push(['Active days',fmt(d.activeDays)])
 if(d.tokens)grid.push(['Most tokens',d.tokenDate])
 if(grid.length<6&&d.busiestDate)grid.push(['Busiest day',datePart(d.busiestDate,'month')+' '+Number(d.busiestDate.slice(-2))])
 const cells=grid.map(([key,val],i)=>{
   const wide=grid.length%2===1&&i===grid.length-1
   return `<div class="cell${wide?' wide':''}">${key}${one('score',wide?432:208,41,esc(val),'margin:5px 0 0')}</div>`
 }).join('')
 const scope=d.scope.replace(/^claude code\s*[·|–-]\s*/i,'')
 const dates=scope+(/^\d{4}$/.test(d.period)&&!scope.includes(d.period)?', '+d.period:'')
 const shift=(3-Math.ceil(grid.length/2))*40
 add(16,at(389+shift,'label',one('',445,24,mark('recapHeading',ownerLine)))+
   at(433+shift,'',one('display',452,58,mark('recapTitle',d.persona)))+
   at(531+shift,'ledger',cells)+at(867-shift,'end',logo('Claude Code')+phrase(17,42,esc(dates),'s')))

 const ids=[...shots.keys()],frames=[0]
 for(let k=1;k<=16;k++)frames.push(frames.at(-1)+(shots.has(k)?stops[k]-stops[k-1]:0))
 const beats=frames.map(f=>f/30),length=beats.at(-1)
 const dir=join(out,'assets'),write=(p,s)=>writeFileSync(join(out,p),s+'\n')
 mkdirSync(join(out,'compositions'),{recursive:true})
 mkdirSync(dir,{recursive:true})
 for(const f of ['fonts','claude-spark.svg'])cpSync(join(common,f),join(dir,f),{recursive:true})
 cpSync(join(art,'serif-italic.woff2'),join(dir,'fonts','serif-italic.woff2'))
 for(const f of ['CREDITS.txt','fire.jpg'])cpSync(join(art,f),join(dir,f))
 const sheets=[...new Set(['spark','heart','hello','clock',styleProp])].map(k=>[k==='goblin'?'assets/goblin.webp':'assets/claude/'+k+'.webp',join(dir,k+'.webp')])
 await placeHosted(base,[['assets/soundtrack.mp3',join(dir,'soundtrack.mp3')],...sheets])
 const shell='data-width="1080" data-height="1920"'
 const tracks=[]
 function composition(id,markup,script,layer,start=0,end=length){
   const dur=fixed(end-start)
   tracks.push(`<div id="${id}" class="clip" data-start="${fixed(start)}" data-duration="${dur}" data-track-index="${layer}" data-track-kind="graphics" data-composition-id="${id}" data-composition-src="compositions/${id}.html" ${shell} style="z-index:${layer}"></div>`)
   const js=script.replaceAll('DURATION',dur).replaceAll('OFFSETSEC',fixed(start)).replaceAll('BEATS',JSON.stringify(beats))
   write('compositions/'+id+'.html',`<template>
<style>#root{width:1080px;height:1920px;position:absolute;inset:0;overflow:hidden;pointer-events:none}</style>
<div id="root" data-composition-id="${id}" ${shell} data-layout-allow-overflow data-layout-allow-overlap>
${markup}
</div>
<script>{
${js}
window.__timelines["${id}"]=tl;
}</script>
</template>`)
 }
 composition('oranges','<canvas id="juice" data-layout-ignore width="1080" height="1920"></canvas>',
   read('world.js').replace('ACTIVEIDS',JSON.stringify(ids)).replace('INSERTSOURCE',()=>JSON.stringify(read('field.glsl').trim())),0)
 const score=read('action.js.txt').split('// SHOT ')
 ids.forEach((k,i)=>{
   const body=`<div class="stage claude" data-layout-allow-overflow><div class="page p${k}${[2,5,7,11,13,16].includes(k)?' light':''}" id="pg${k}" data-layout-allow-overlap>${shots.get(k)}</div></div>`
   const action=score[0].replaceAll('SHOTNUM',String(k)).replace('ACTIONHERE',()=>score[k].slice(score[k].indexOf('\n')))
   composition(titles[k-1],body,action,1+i%2,Math.max(beats[k-1]-.87,0),Math.min(beats[k]+.87,length))
 })
 const guide=read('guide.js').replace('HOURS',JSON.stringify(d.hours||[])).replaceAll('HASCLOCK',String(!!d.hours)).replaceAll('HASMOOD',String(!!d.sunny))
 composition('guide',`<div class="stage claude" id="guideLayer"><div id="ticks">${'<b></b>'.repeat(60)}</div>
<div id="cursor">${['spark','hello','clock','heart'].map(name=>sheet(name,'m-'+name)).join('')}</div>${d.demo?'<div class="fiction">FICTIONAL DEMO</div>':''}</div>`,guide,3)
 tracks.push(`<audio class="clip" id="music" data-track-index="4" src="assets/soundtrack.mp3" data-start="0" data-duration="${fixed(length)}" data-volume="0.84" data-fade-in="0.32" data-fade-out="1.51"></audio>`)
 // The foley master is locked to the full cut. Never play a cue against a different scene.
 if(ids.length===16){
   cpSync(join(art,'foley.m4a'),join(dir,'foley.m4a'))
   tracks.push(`<audio class="clip" id="foley" data-track-index="5" src="assets/foley.m4a" data-start="0" data-duration="60" data-volume="1"></audio>`)
 }
 write('index.html',`<!doctype html><html lang="en" data-resolution="portrait" data-composition-variables='${esc(JSON.stringify([...vars.values()]))}'><head>
<meta charset="UTF-8"><meta name="viewport" content="width=1080, height=1920">
<meta name="generator" content="agent-wrapped ${version} / Claude orange film"><title>${esc(ownerLine)} · ${period}</title>
<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
<style>${read('film.css')}</style></head>
<body><div id="root" data-composition-id="main" data-start="0" data-duration="${fixed(length)}" ${shell}>
${tracks.join('\n')}
</div>
<script>window.__timelines=window.__timelines||{};window.__timelines.main=gsap.timeline({paused:true})</script></body></html>`)
 write('hyperframes.json',JSON.stringify({paths:{blocks:'compositions',assets:'assets'},authoringSkill:'agent-wrapped'},null,2))
 write('package.json',JSON.stringify({name:'claude-wrapped',version,private:true,scripts:cliScripts({base})},null,2))
 console.log(`agent-wrapped ${version} · Claude orange film · ${ids.length} scenes · ${frames.at(-1)} frames · ${fixed(length)}s`)
}

