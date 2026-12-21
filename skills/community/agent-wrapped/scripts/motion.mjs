export function animate(el,id,dur,match,hasDay,pop){
  const find=s=>el.querySelector(s),all=s=>Array.from(el.querySelectorAll(s))
  const tl=gsap.timeline({paused:true}),clock={time:0}
  const focus=find('.count'),goal=focus?Number(focus.textContent.replace(/,/g,'')):null
  function update(){
    const t=clock.time
    if(focus){
      const f=Math.min(1,Math.max(0,(t-.02)/1.56))
      focus.textContent=Math.round(goal*(1-(1-f)**2.7)).toLocaleString('en-US')
    }
  }
  function fit(){
    const probe=document.createElement('div')
    probe.style.cssText='position:fixed;top:0;left:0;visibility:hidden;pointer-events:none'
    document.body.appendChild(probe)
    for (const o of all('[data-fit]')){
      const [w,h]=o.dataset.fit.split(',').map(Number)
      const css=getComputedStyle(o),temp=document.createElement('div')
      const size=parseFloat(css.fontSize)
      const tracking=parseFloat(css.letterSpacing)/size
      const line=parseFloat(css.lineHeight)/size
      for (const property of ['fontFamily','fontWeight','fontVariationSettings','whiteSpace','overflowWrap','textWrap','fontStyle'])temp.style[property]=css[property]
      temp.style.width=w+'px'
      temp.style.lineHeight=String(line)
      temp.style.letterSpacing=tracking+'em'
      temp.textContent=o===focus?goal.toLocaleString('en-US').replace(/[0-9]/g,'8'):o.textContent
      probe.appendChild(temp)
      let px=size
      while(px>=30){
        temp.style.fontSize=px+'px'
        if(temp.scrollWidth<=w+1 && temp.scrollHeight<=h+1)break
        px-=2
      }
      o.style.fontSize=px+'px'
    }
    probe.remove()
  }
  const enter=(sel,from,start,duration=.53,ease='expo.out')=>{
    for (const o of all(sel)){
      const dest={}
      for(const k of Object.keys(from))dest[k]=['scale','scaleX','scaleY','opacity'].includes(k)?1:0
      tl.fromTo(o,from,{...dest,duration,ease},start)
    }
  }
  const show=(sel,start)=>enter(sel,{opacity:0,y:36},start,.43,'power3.out')
  tl.to(clock,{time:dur,duration:dur,ease:'none',onUpdate:update},0)
  const exit=(selector,to,length=.44,lead=0)=>{
    for(const o of all(selector))tl.to(o,{...to,duration:length,ease:'power3.in'},dur-length-lead-.018)
  }
  // The title folds into the origin of the counter. Each following handoff
  // uses the same time as the continuous background and character path.
  if(id==='cover'){
    enter('.mast1',{x:-65},0,.56);enter('.mast2',{x:65},0,.62)
    show('.owner',.13);show('.year',.36)
    exit('.owner',{y:-52,opacity:0},.37,.2)
    exit('.year',{y:-120,opacity:0},.36,.12)
    exit('.wordmark',{scale:.2,y:-10,opacity:0},.47)
    exit('.hero',{y:-119,rotation:-6},.49)
  }else if(id==='sunny'||id==='spicy'){
    enter('.moodlabel',{y:-65,opacity:0},0,.45)
    enter('.moodday',{scaleY:.15,y:46,opacity:0},.11,.6,'power3.out')
    enter('.moodquote',{rotation:id==='sunny'?-7:7,y:76,opacity:0},.47,.57)
    show('.moodstamp',1.02)
    exit('.moodquote,.moodstamp',{y:84,opacity:0},.47,.19)
    exit('.moodlabel',{y:-96,opacity:0},.49,.08)
    exit('.moodday',{scaleY:.14,y:-32,opacity:0},.49)
  }else if(id==='tokens'){
    show('.tokentitle',.06)
    enter('.tokenTotal',{x:-81,scaleY:.16,scaleX:.8,opacity:0},0,.67)
    show('.peakdate',.44);show('.tokenJoke',.86);show('.tokenScope',1.02)
    exit('.tokenScope,.tokenJoke,.peakdate',{opacity:0,y:82},.48,.16)
    exit('.tokentitle',{opacity:0,y:-92},.47,.12)
    exit('.tokenTotal',{scaleY:.19,y:182,opacity:0},.53)
  }else if(id==='total'){
    enter('.intro',{scale:.74,opacity:0,y:86},0,.51)
    enter('.count',{scale:.24,y:111,opacity:0},0,.68,'back.out(.96)')
    show('.noun',.28);show('.secondary',.77);show('.source',1.13)
    exit('.secondary,.source',{y:103,opacity:0},.43,.18)
    exit('.intro,.noun',{y:-42,opacity:0},.42,.08)
    exit('.count',{y:123,scaleX:.78,scaleY:.14,opacity:0},.41)
  }else if(id==='hour'){
    enter('.dial .big',{y:4,scaleY:.16,scaleX:.85,opacity:0},0,.66,'power3.out')
    show('.dial .note',.08);show('.local',.31)
    all('.bar').forEach((a,i)=>{
      tl.fromTo(a,{scaleY:.01},{scaleY:1,ease:'power3.out',duration:.57},.43+i*.026)
      if(hasDay){
        const group=Math.round(i*6/23),center=317+group*446/6
        const origin=133+822*(i+.5)/24-4
        const dist=(i-11.5)/11.5
        tl.to(a,{x:center-origin,y:-404,scaleY:66/Math.max(1,parseFloat(a.style.height)*1.97),scaleX:.99,
          borderRadius:'18px',backgroundColor:'#6996a9',opacity:parseFloat(a.style.height)<1?0:1,
          duration:.50+.14*(1-Math.abs(dist)),ease:'power2.inOut'},dur-.68)
      }else tl.to(a,{scaleY:.13,scaleX:1.18,y:-266,x:(11.5-i)*8,opacity:0,duration:.49,ease:'power3.in'},dur-.66+i*.006)
    })
    show('.axis',.71)
    exit('.axis',{opacity:0,y:-30},.32,.31)
    exit('.dial',{scale:.74,y:-164,opacity:0},.40,.39)
  }else if(id==='day'){
    enter('.dayTitle',{opacity:0,y:53},.09,.53)
    enter('.posts',{y:330},0,.57,'power2.inOut')
    enter('.paper',{y:330,scaleY:.001,opacity:.12},0,.57,'power2.inOut')
    enter('.month,.dow',{opacity:0},.37,.16)
    enter('.dateNum',{scale:.78,opacity:0},.38,.45)
    show('.dayMain',.65);show('.daySub',1.52)
    exit('.dayTitle,.dayMain,.daySub',{opacity:0,y:-74},.46,.08)
    exit('.posts',{opacity:0,y:185},.44,.006)
    exit('.paper',{y:189,scaleY:.03,scaleX:1.32,rotation:-3,opacity:0},.43)
  }else if(id==='phrases'){
    enter('.rankTitle',{y:70,opacity:0},.07,.51)
    const lines=all('.line')
    lines.forEach((a,i)=>{
      const at=.04+.55*(lines.length-1-i)
      tl.fromTo(a,{y:75,scaleY:.28,opacity:0},{y:0,scaleY:1,opacity:1,duration:.49,ease:'power3.out'},at)
      tl.fromTo(a.querySelector('.plays'),{scale:.5,opacity:0},{scale:1,opacity:1,duration:.42,ease:'back.out(1.3)'},at+.26)
      const special=a.querySelector('.feature')
      if(special){
        tl.to(a,{borderColor:'transparent',duration:.25},dur-1.03)
        tl.to(special,{x:352,xPercent:-50,y:-16.5-(i-(lines.length-1)/2)*171,
          scale:Math.min(134/85,8/special.textContent.length),
          color:pop,duration:.72,ease:'power2.inOut'},dur-.75)
      }else tl.to(a,{x:i%2?160:-160,opacity:0,ease:'power3.in',duration:.43},dur-1.08+.06*i)
    })
    exit('.rankTitle,.index,.plays',{y:-46,opacity:0},.38,.48)
  }else if(id==='favorite'){
    const hero=find('.favorite .big')
    if(match){
      tl.fromTo(hero,{scale:Math.min(.74,134/207),'--quotes':0},
        {scale:1,'--quotes':1,duration:.48,ease:'power2.out',immediateRender:false},0)
    }else enter('.favorite .big',{scale:.45,opacity:0,y:26},0,.48,'power3.out')
    show('.favorite .note:first-child',.12);show('.aside',.72)
    exit('.aside',{y:38,opacity:0},.34,.18)
    exit('.favorite .big',{scale:.6,y:-137,opacity:0,rotation:6},.41)
    exit('.favorite .note:first-child',{y:-81,opacity:0},.44,.06)
  }else if(id==='memory'){
    enter('.memoryHeader',{y:-96,opacity:0},.30,.56)
    show('.before',.24)
    tl.to(find('.before'),{y:-79,opacity:0,duration:.37,ease:'power3.in'},2.89)
    enter('.after',{y:67,opacity:0},3.28,.62,'power3.out')
    exit('.memoryHeader',{y:-156,opacity:0},.48,.14)
    exit('.after',{y:-157,scale:.81,opacity:0},.49)
  }else if(id==='style'){
    show('.style .note',.12)
    enter('.title',{y:132,scale:.78,opacity:0},0,.64,'power3.out')
    show('.explain',.86)
    exit('.explain',{y:72,opacity:0},.44,.3)
    exit('.style .note',{y:-125,opacity:0},.43,.57)
    for(const label of all('.title')){
      tl.to(label,{y:-153,color:pop,duration:.77,ease:'power2.inOut'},dur-.79)
    }
  }else if(id==='card'){

    show('.recap .small',.05);show('.matrix',.21);show('.sign',.52)
  }
  Promise.all([document.fonts.load('700 100px Solar'),document.fonts.load('500 80px Norms'),document.fonts.load('700 80px Norms'),document.fonts.load('500 50px Plex')]).then(fit)
  update()
  return tl
}
