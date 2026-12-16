export function run(room,plan,duration,memoryProp){
 const one=(s,p=room)=>p.querySelector(s),all=(s,p=room)=>Array.from(p.querySelectorAll(s))
 const x=room.classList.contains('codex'),g=!x
 const actor=one('.cursor'),poses=all('.pose'),dock=one('.dock'),draft=one('.draft'),button=one('.submit'),flash=one('.flash')
 const hello=one('.hello'),chips=one('.chips'),foot=one('.foot'),header=one('.top')
 const items=all('.turn').map((el,i)=>{
  const ask=one('.ask',el),count=one('.counter',el)
  return {el,ask,text:ask.textContent,process:one('.process',el),body:one('.body',el),pieces:all('.piece',el),bars:all('.bar',el),rows:all('.gridrow,.datum',el),tools:one('.tools',el),count}
 })
 const placeholder=x?'Ask for follow-up changes':'Ask anything'
 const {min,max,sin,cos,PI,floor}=Math
 const clamp=t=>max(0,min(1,t)),smooth=t=>{t=clamp(t);return t*t*(3-2*t)},out=t=>1-(1-clamp(t))**3
 const mix=(a,b,p)=>a+(b-a)*p
 const at=(node,y,alpha=1,k=1,h=0)=>{
   node.style.opacity=String(clamp(alpha))
   node.style.transform='translate3d('+h+'px,'+y+'px,0) scale('+k+')'
 }
 const driver={t:0},tl=gsap.timeline({paused:true})
 const ink=document.createElement('span'),caret=document.createElement('span')
 caret.className='caret';draft.append(ink,caret)
 const init=(a)=>{a.el.style.visibility='hidden';a.el.style.pointerEvents='none'}
 items.forEach(init)
 function fit(){
  for(const a of items){
   a.body.style.zoom='1'
   const available=(g?366:354)-Math.max(0,a.ask.offsetHeight-48)
   if(a.body.offsetHeight>available)a.body.style.zoom=String(available/a.body.offsetHeight)
  }
 }
 function paint(t){
   let n=0;while(n+1<plan.length&&t>=plan[n+1].s)n++
   const scene=plan[n],local=t-scene.s,last=n===plan.length-1
   const toEnd=scene.d-local,leaving=last?0:smooth((.53-toEnd)/.83)
   const initial=smooth((t-plan[1].s+.62)/.95)
   at(hello,-95*initial+11*(1-out(t/.65)),1-initial,1-.09*initial)
   at(chips,0,1-smooth((t-plan[1].s+1.04)/.27))
   at(foot,0,initial)
   at(header,0,1)
   const dockY=(g?-295:-268)*(1-initial)
   at(dock,dockY)
   const prompt=items[n===0?0:min(n+1,items.length-1)].text
   const fill=n===0?clamp((t-.36)/1.57):last?0:clamp((1.30-toEnd)/.89)
   const writing=fill>0&&toEnd>.06
   ink.className=writing?'':'placeholder'
   ink.textContent=writing?prompt.slice(0,Math.ceil(prompt.length*fill)):(n===0?(x?'Ask Codex anything':'Ask anything'):placeholder)
   caret.style.opacity=writing&&fill<1?'1':'0'
   button.style.opacity=writing||g?'1':'.46'
   const tap=last?0:smooth((.32-toEnd)/.23)*(1-smooth((.09-toEnd)/.09))
   button.style.transform='scale('+(1-.17*tap)+')'
   const burst=n?smooth(local/.4):0
   at(flash,g?1:-11,n>1?(1-burst)*.8:0,.62+1.21*burst,0)
   for(let j=1;j<items.length;j++){
     const a=items[j],k=plan[j],u=t-k.s,off=u-k.d
     if(u<0||off>.46){init(a);continue}
     a.el.style.visibility='visible'
     const leave=j===items.length-1?0:smooth((off+.44)/.87)
     const send=out(u/.62)
     const scroll=smooth((u-.34)/(k.d-.66))
     const y=32-23*scroll-565*leave
     at(a.el,y,1-smooth((leave-.5)*2))
     at(a.ask,(1-send)*(j===1?272:486),send,.81+.19*send,16*(1-send))
     const p=out((u-.29)/.39)
     at(a.process,(1-p)*20,p)
     const mem=k.id==='memory'
     // The reply eases towards the reader, then pulls back as the next question arrives.
     const roomToMove=['spicy','total','favorite','style','memory','sunny','tokens'].includes(k.id)
     const approach=smooth((u-.72)/1.22)*(1-smooth((u-k.d+1.28)/.92))
     a.body.style.transformOrigin='left 30%'
     a.body.style.transform='translateY('+(roomToMove?10*approach:0)+'px) scale('+(1+(roomToMove?.028:0)*approach)+')'
     for(let z=0;z<a.pieces.length;z++){
       const node=a.pieces[z],isPay=node.classList.contains('payoff')
       const phase=out((u-(isPay?3.55:.54+.245*z))/(isPay?.72:.52))
       const rise=mem?-12*smooth((u-3.2)/.85):0
       at(node,(1-phase)*23+rise,phase,1-(1-phase)*.016)
       if(node.classList.contains('quote')||node.classList.contains('line')||node.classList.contains('big')){
          const progress=out((u-(isPay?3.58:.54+.245*z))/(isPay?1.04:.79))
          node.style.clipPath=progress===1?'none':'inset(-6% '+(100*(1-progress))+'% -8% -2%)'
       }
     }
     a.rows.forEach((node,ix)=>{const ph=out((u-1.07-ix*.19)/.54);at(node,(1-ph)*12,ph)})
     a.bars.forEach((node,ix)=>{node.style.transform='scaleY('+out((u-1.12-ix*.026)/.65)+')'})
     if(a.count)a.count.textContent=Math.round(Number(a.count.dataset.goal)*out((u-.55)/1.35)).toLocaleString('en-US')
     const tools=out((u-(mem?4.42:1.59))/.5)
     at(a.tools,9*(1-tools),tools)
   }
   // The guide travels from the send control to the reply and back. Each pose
   // is indexed by elapsed seconds, so scrubbing and offline renders agree.
   const arrive=n?out(local/1.07):1
   const back=last?0:smooth((.97-toEnd)/.89)
   const home=n===0
   const change=scene.id==='memory'?smooth((local-3.3)/.38):0
   const prev=n>0?plan[n-1]:scene
   const propEnd=prev.id==='memory'?memoryProp:prev.prop
   const life=n?smooth(local/.26):1
   const dense=['hour','phrases','card'].includes(scene.id)
   const readyX=home?(x?242:220):scene.id==='memory'?290:last?339:314+23*cos(t*.73)
   const readyY=home?(x?595:298):dense?(g?614:573):scene.id==='memory'?541:scene.id==='sunny'?512:491
   const px=mix(mix(411,readyX,arrive),410,back)-21*sin(PI*back)-36*sin(PI*arrive)
   const py=mix(mix(n===1?465:g?756:722,readyY,arrive),home?457:g?756:722,back)
   const float=sin(t*1.89)*5+cos(t*1.03)*3
   const size=mix(.45,home?(x?1.24:1.05):dense?.67:scene.id==='memory'?1.13:.99,arrive*(1-back))
   const roll=sin(2.13*t)*4+13*sin(PI*arrive)-17*sin(PI*back)
   actor.style.transform='translate('+(px+6*sin(1.38*t))+'px,'+(py+float)+'px) rotate('+roll+'deg) scale('+size+') translate(-50%,-50%)'
   const frame=floor(t*17.6+1.3*sin(t*1.71)+6)%40
   for(const v of poses){
    const key=v.dataset.pose
    const val=(key===propEnd?1-life:0)+(key===scene.prop?life*(1-change):0)+(key===memoryProp?life*change:0)
    v.style.opacity=String(val)
    if(val>0)v.style.backgroundPosition=(frame%8)*100/7+'% '+floor(frame/8)*100/4+'%'
   }
 }
 tl.to(driver,{t:duration,duration,ease:'none',onUpdate:()=>paint(driver.t)},0)
 fit();paint(0)
 Promise.all(['400 18px Neutral','400 18px OpenAI','400 18px Book'].map(f=>document.fonts.load(f))).then(()=>{fit();paint(driver.t)})
 return tl
}
