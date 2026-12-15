import {readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {cliScripts} from './cli-spec.mjs'
import {run} from './thread.mjs'
const glyphs={
 panel:'M4 3.5h16a1.5 1.5 0 0 1 1.5 1.5v14A1.5 1.5 0 0 1 20 20.5H4A1.5 1.5 0 0 1 2.5 19V5A1.5 1.5 0 0 1 4 3.5ZM9 4v16',
 right:'M4 3.5h16a1.5 1.5 0 0 1 1.5 1.5v14A1.5 1.5 0 0 1 20 20.5H4A1.5 1.5 0 0 1 2.5 19V5A1.5 1.5 0 0 1 4 3.5ZM15 4v16',
 plus:'M4 12h16M12 4v16',close:'M6 6l12 12M6 18 18 6',
 up:'M12 19V4.5m-6.7 6.8L12 4.5l6.7 6.8',
 down:'m6 9 6 6 6-6', next:'m9 6 6 6-6 6',dots:'M4.5 12h.2m7.2 0h.2m7.2 0h.2',
 copy:'M8 8h13v11a2 2 0 0 1-2 2H8V8ZM4 16H3V5a2 2 0 0 1 2-2h11v1',
 like:'M3 10h4v11H3zM7 11l5-9q4 0 2 8h5q3 0 2 3l-2 7q-.4 1-3 1H7',
 mic:'M15.5 6a3.5 3.5 0 1 0-7 0v5a3.5 3.5 0 1 0 7 0ZM5 10v1a7 7 0 1 0 14 0v-1M12 18v4',
 sound:'M3 10v4m4.5-8v12M12 3v18m4.5-14v10M21 9v6',menu:'M3 8h18M3 16h11',
 share:'M12 14V2m-4 4 4-4 4 4M7 10H4v11h16V10h-3',
 new:'M13 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8M9 15l1-4 9-9 3 3-9 9z',
 term:'M3 4h18v16H3zM7 8l4 4-4 4m6 0h4',folder:'M2.5 6V5H10l2 2h9v12H2.5V6Z',
 check:'m4 12 5 5L20 6',doc:'M5 3h9l5 5v13H5zM14 4v5h5M9 13h6m-6 4h5',
 laptop:'M4 5h16v12H4zM2 20h20',chart:'M3 20h18M6 15V9m6 6V4m6 11v-4',
 pen:'M4 20l1-5L17 3l4 4L9 19zM14 6l4 4',brain:'M8 16c-6-5-2-13 4-13s10 8 4 13l-1 2H9ZM10 21h4',
 redo:'M4 10a8 8 0 1 1 2 8M4 4v6h6',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l4 2',
 user:'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 7 0 0 1 16 0'}
function i(n,cls=''){return '<svg class="'+cls+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="'+(n==='dots'?3.05:n==='sound'?2.5:1.7)+'" stroke-linejoin="round" stroke-linecap="round"><path '+(n==='dislike'?'transform="rotate(180 12 12)"':'')+' d="'+glyphs[n==='dislike'?'like':n]+'"/></svg>'}
export function nativeProject({brand,d,theme,parts,range,esc,fmt,write,here,measured,hasDay,hasFav,hasHour}){
 if(!['codex','chatgpt'].includes(brand))throw Error('Unsupported thread theme. Use build.mjs to select the correct renderer.')
 const x=brand==='codex',g=brand==='chatgpt',label=theme.name
 const space='<span class="grow"></span>',down=i('down','sm'),next=i('next','sm')
 const top=x?i('panel')+'<span>My '+esc(d.period)+' Wrapped</span>'+i('dots')+space+i('term')+i('right'):i('menu')+'<span class="row">ChatGPT '+down+'</span>'+space+i('new')+i('dots')
 const greeting=x?'<img class="introicon" src="assets/codex.png"><div class="greeting">What should we work on?</div><div class="row workplace">'+i('folder')+' Wrapped '+down+'</div>':'<div class="greeting">What’s on your mind today?</div>'
 const chips=x?'':([['pen','Create image'],['brain','Brainstorm'],['doc','Summarize text']]).map(([k,t])=>'<div class="chip">'+i(k,'sm')+t+'</div>').join('')
 const submit='<div class="submit">'+i('up')+'</div>'
 const dock=g?i('plus')+'<div class="draft"></div>'+i('mic')+submit:'<div class="draft"></div><div class="actions">'+i('plus')+('<span class="row">Auto '+down+'</span>'+space+'<span class="row">High '+down+'</span>')+i('mic')+submit+'</div>'
 const below=x?'<div class="below row">'+i('laptop','sm')+' Local '+down+space+i('folder','sm')+' Wrapped</div>':''
 const tools='<div class="tools">'+['copy','like','dislike',...(x?[]:['share','redo','dots'])].map(k=>i(k)).join('')+'</div>'
 const line=(s,cl='line')=>'<div class="piece '+cl+'">'+s+'</div>'
 const q=s=>line('“'+esc(s)+'”','quote')
 const box=(icon,title,html)=>line('<div class="boxhead">'+i(icon,'sm')+esc(title)+space+(x?down:i('dots','sm'))+'</div>'+html,'box')
 const row=(l,r)=>'<div class="gridrow">'+l+space+r+'</div>'
 const code=(title,content)=>box('term',title,'<div class="terminal code">'+content+'</div>')
 const extra=(s)=>line(esc(s),'sub')
 const head=(s)=>line(esc(s),'big')
 const asks=[],props=[]
 const intro=g?'Make my '+d.period+' Wrapped':'Show me my '+d.period+' '+label+' Wrapped'
 let time=0
 const plan=[]
 for(const {id,frames} of parts){
  let prompt='',answer='',activity='',prop='hello'
  switch(id){
   case 'cover':prompt=intro;break
   case 'sunny':case 'spicy':{
    const pos=id==='sunny',o=d[id]
    prompt=pos?'When was I in the best mood?':'And my worst mood?'
    prop=pos?'heart':'clock'
    activity=pos?'Checked your compliments':'Compared your feedback'
    answer=head(o.day)+q(o.quote)+line(esc(o.tag))
    break
   }
   case 'total':{
    prompt='How many prompts did I send?';activity='Counted your messages'
    answer=line('<span class="counter" data-goal="'+d.prompts+'">'+fmt(d.prompts)+'</span>','big huge')+line((d.prompts===1?'prompt in ':'prompts across ')+'<strong>'+fmt(d.chats)+(d.chats===1?' chat':' chats')+'</strong>.')
    if(x)answer+=code('messages.log','<span class="row"><b>'+i('check','sm')+'</b>'+esc(d.scope)+'</span>')
    else answer+=extra(d.scope)
    break
   }
   case 'hour':{
    prompt='When was I most active?';activity='Grouped prompts by hour';prop='clock'
    const max=Math.max(...d.hours),bars=d.hours.map(v=>'<div class="bar '+(v===max?'peak':'')+'" style="height:'+100*v/max+'%"></div>').join('')
    answer=head(range)+line(fmt(max)+(max===1?' prompt':' prompts')+' · '+esc(d.timezone))
    answer+=box('chart',x?'prompts_by_hour':'Prompts by hour','<div class="plotWrap"><div class="plot">'+bars+'</div><div class="axis"><span>12 AM</span><span>6 AM</span><span>Noon</span><span>6 PM</span><span>12 AM</span></div></div>')
    break
   }
   case 'day':{
    prompt='My busiest day?';activity='Compared '+d.activeDays+' active days'
    const date=new Date(d.busiestDate+'T00:00:00Z')
    const day=date.toLocaleString('en-US',{timeZone:'UTC',month:'long',day:'numeric'})
    const weekday=date.toLocaleString('en-US',{timeZone:'UTC',weekday:'long'})
    answer=head(day)+line('You sent <strong>'+fmt(d.onBusiestDate)+(d.onBusiestDate===1?' prompt':' prompts')+'</strong> that '+weekday+'.')
    if(x)answer+=code('activity.log','<b>+ '+fmt(d.onBusiestDate)+'</b> prompts<br><b>+ '+d.activeDays+'</b> active days this year')
    else answer+=line('You showed up on '+d.activeDays+(d.activeDays===1?' day.':' different days.'))
    break
   }
   case 'tokens':{
    prompt='What was my biggest token day?';activity='Checked session usage';prop='director'
    const unit=d.tokens>=1e9?1e9:d.tokens>=1e6?1e6:d.tokens>=1e3?1e3:1
    const compact=(d.tokens/unit).toLocaleString('en-US',{maximumFractionDigits:2})+({1:'',1000:'K',1000000:'M',1000000000:'B'})[unit]
    answer=line(esc(d.tokenDate),'headline')+head(compact+' tokens')+line(esc(d.tokenJoke))+extra(d.tokenScope)
    break
   }
   case 'phrases':{
    prompt='Which prompts were on repeat?';activity='Matched short prompts'
    const table=d.repeated.map(({text,count},idx)=>row('<span class="num">'+(idx+1)+'</span><span class="'+(x?'code':'')+'">'+esc(text)+'</span>','<strong>'+count+'×</strong>')).join('')
    answer=line('Your most repeated short prompts','name')+box(x?'doc':'chart',x?'top_prompts.txt':'Prompt frequency',table)
    break
   }
   case 'favorite':{
    prompt='And my favorite request?';activity='Picked a signature prompt';prop=d.styleProp||'director'
    answer=head('“'+d.favorite+'”')+line(esc(d.favoriteAside))
    break
   }
   case 'memory':{
    prompt='What’s your favorite memory of us?';activity='Looked back through our chats';prop='heart'
    answer=line(esc(d.memoryDate||d.period),'name')+line(esc(d.memorySetup))+line(esc(d.memoryPayoff),'payoff quote')
    break
   }
   case 'style':{
    prompt='Give me a nickname.';activity='Found a pattern';prop=d.styleProp||'director'
    answer=head(d.persona)+line(esc(d.why));break
   }
   case 'card':{
    prompt='Can I get that on a card?';activity='Created your recap'
    const cells=measured?[['Prompts',fmt(d.prompts)],['Chats',fmt(d.chats)]]:[['Theme',d.theme]]
    if(hasHour)cells.push(['Peak hour',range])
    if(hasFav)cells.push(['Signature prompt','“'+d.favorite+'”'])
    answer=line('<div class="marker row">'+(x?i('term','sm'):i('doc','sm'))+esc(d.name==='You'?'Your':d.name+'’s')+' '+label+' Wrapped '+esc(d.period)+'</div><div class="name">'+esc(d.persona)+'</div>'+cells.map(([a,b])=>'<div class="datum"><span>'+a+'</span><strong>'+esc(b)+'</strong></div>').join(''),'summary')+line(esc(d.scope),'source')
    break
   }
  }
  const dur=(frames+(id==='cover'?12:id==='memory'?16:id==='sunny'?12:0))/30
  plan.push({id,s:time,d:dur,prop})
  props.push(prop)
  if(id==='memory')props.push(d.memoryProp||'hello')
  const process=x?i('check')+' '+esc(activity)+' '+next:'<span class="row">Thought for a moment '+next+'</span>'
  if(plan.length===2){prompt=intro;if(id==="sunny")answer=line("Your best mood?","headline")+answer}
  asks.push('<div class="turn" style="visibility:hidden"><div class="ask">'+esc(prompt)+'</div><div class="response"><div class="process row">'+process+'</div><div class="body">'+answer+'</div>'+tools+'</div></div>')
  time+=dur
 }
 const end=time.toFixed(6),style=readFileSync(join(here,'ui.css'),'utf8').split('\n').filter(v=>!/^\.(codex|chatgpt)\{/.test(v)||v.startsWith('.'+brand+'{')).join('\n')
 const attr='data-width="1080" data-height="1920"'
 const actors=[...new Set(props)].map(k=>'<div class="pose" data-pose="'+k+'" style="background-image:url(assets/'+k+'.webp)"></div>').join('')
 write('compositions/thread.html',`<template><style>
/* Local app faces */
${style}
</style>
<div data-composition-id="thread" ${attr} id="root">
<div id="room" class="${brand}">
 <div class="top">${top}</div>
 ${d.demo?'<div class="demo">FICTIONAL STYLE PREVIEW</div>':''}
 <div class="hello">${greeting}</div>
 <div class="chips">${chips}</div>
 <div class="main">${asks.join('\n')}</div>
 <div class="foot">${below}</div><div class="dock">${dock}</div><div class="flash"></div>
 <div class="cursor" data-layout-allow-overflow>${actors}</div>
</div>
</div>
<script>{
${run.toString()}
window.__timelines.thread=run(document.querySelector('#room'),${JSON.stringify(plan)},${end},"${d.memoryProp||'hello'}")
}</script></template>`)
 write('index.html',`<!doctype html><html lang="en" data-resolution="portrait"><head>
<meta charset="UTF-8"><title>${label} Wrapped</title>
<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
<style>html,body,#root{margin:0;width:1080px;height:1920px;overflow:hidden;position:relative}</style></head>
<body><div id="root" data-composition-id="main" ${attr} data-start="0" data-duration="${end}">
<div class="clip" id="thread" data-composition-id="thread" data-composition-src="compositions/thread.html" data-start="0" data-duration="${end}" data-track-index="0" data-track-kind="graphics" ${attr}></div>
<audio class="clip" id="music" data-track-index="1" src="assets/soundtrack.mp3" data-start="0" data-duration="${end}" data-fade-out="1.35"></audio></div>
<script>window.__timelines=window.__timelines||{};window.__timelines.main=gsap.timeline({paused:true})</script></body></html>`)
 write('hyperframes.json',JSON.stringify({paths:{blocks:'compositions',assets:'assets'},authoringSkill:'agent-wrapped'},null,2))
 write('package.json',JSON.stringify({name:brand+'-wrapped',private:true,scripts:cliScripts({base:resolve(here,'..')})},null,2))
 console.log(label+' · '+plan.length+' chapters · '+end+'s')
}
