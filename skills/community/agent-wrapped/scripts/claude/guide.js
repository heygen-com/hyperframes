const el=document.querySelector('#guideLayer'), cursor=el.querySelector('#cursor'),parts=Array.from(cursor.children),ticks=Array.from(el.querySelectorAll('#ticks b'))
const cues=BEATS,hours=HOURS,max=Math.max(...hours),pi=Math.PI
const clock={t:0},tl=gsap.timeline({paused:true}),mix=(a,b,x)=>a+(b-a)*x
const sat=x=>Math.max(0,Math.min(1,x)),S=(a,b,x)=>{let u=sat((x-a)/(b-a));return u*u*(3-2*u)}
function draw(){
 const t=clock.t,sw=t-cues[1],t1=t-cues[2],t4=t-cues[4],t5=t-cues[5],t6=t-cues[6],t10=t-cues[10],t11=t-cues[11],t15=t-cues[15]
 let x=270,y=325,w=475,r=-8,ch=0,alpha=0,handoff=0
 if(t1<.64){
   const f=HASMOOD?S(-.65,.41,sw):0, fly=S(-.4,.38,t1), open=S(0,.83,t)
   x=270+101*f+Math.sin(f*pi)*67+8*fly+5*Math.sin(t*2.2)
   y=325+289*f-67*Math.sin(f*pi)+490*fly-38*(1-open)+Math.sin(t*2.65)*11
   r=-8+15*f+23*Math.sin(f*pi)+fly*54+13*(1-open)+4*Math.sin(t*2.4)
   w=475-215*f-115*fly+64*(1-open);handoff=HASMOOD?S(-.08,.21,sw):0;alpha=1-fly
 }else if(HASCLOCK&&t4>-.8&&t5<.75){
   ch=2
   const f=S(-.35,.43,t4),fly=S(-.46,.27,t5)
   alpha=f*(1-fly)
   w=490*f*(1-.81*fly)+Math.sin(f*pi)*53
   x=265+5*Math.sin(t4*2.1)-128*(1-f)-100*fly
   y=346+136*(1-f)-187*fly+Math.sin(t4*2.91)*9
   r=6-49*(1-f)+fly*48+4*Math.sin(t4*2.25)
 }else if(t10>-.81&&t11<.65){
   ch=3
   const f=S(-.32,.45,t10),fly=S(-.46,.36,t11)
   alpha=S(-.315,-.095,t10)*(1-S(-.11,.28,t11));w=47+391*f+45*Math.sin(pi*f)-220*fly
   x=449-175*f-52*Math.sin(pi*f)+8*Math.sin(t10*1.89)
   y=499-145*f-97*Math.sin(pi*f)-400*fly+10*Math.sin(t10*2.63)
   r=23-27*f+22*fly+5*Math.cos(t10*2.19)
 }else if(t15>-.81){
   const f=S(-.11,.38,t15)
   ch=0;alpha=f
   x=270+4*Math.sin(t15*2.12);y=183+125*(1-f)+Math.sin(t15*2.98)*7;w=365+67*(1-f)
   r=10-18*(1-f)+3.6*Math.sin(t15*1.93)
 }
 cursor.style.opacity=sat(alpha)
 if(alpha>.0001){
  cursor.style.transform='translate3d('+(x-237.5)+'px,'+(y-237.5)+'px,0) rotate('+r+'deg) scale('+w/475+')'
  const phase=(Math.floor(t*20)+31)%40
  for(let j=0;j<parts.length;j++){
   let a=j===ch?1:0
   if(ch===0&&j<2)a=j===0?1-handoff:handoff
   const ob=parts[j]
   ob.style.opacity=a
   if(a>0)ob.style.backgroundPosition=(phase%8)*100/7+'% '+Math.floor(phase/8)*25+'%'
  }
 }
 const show=HASCLOCK&&t4>-.72&&t6<.68
 el.firstElementChild.style.opacity=show?1:0
 if(show){
  for(let i=0;i<60;i++){
   let node=ticks[i],major=i%5===0
   let j=Math.round(i*24/60),chosen=i===Math.round(j*60/24)
   let enter=S(-.57+i*.007,.01+i*.007,t4)
   let f=S(-.41+.012*j,.36+.012*j,t5),settle=S(.19,.7,t5)
   let unwind=S(-.47,.4,t6),loop=[2,5,8,12,16,19,22].indexOf(j)
   let angle=(6*i-196+65*(1-enter)+14*Math.sin(t4*.98))*pi/180
   let length=major?31:14,dist=(226-length*.5)*(.42+.58*enter)
   let px=270+Math.sin(angle)*dist,py=345-Math.cos(angle)*dist
   let ht=158*(hours[j]||0)/max
   let barX=57+j*18.55
   let dx=mix(px,barX,f),dy=mix(py,692-ht/2,f)+53*Math.sin(pi*f)
   let rot=(1-f)*(angle*180/pi),bw=mix(major?4.1:2,13.8,f),bh=mix(length,ht,f)
   let alpha=enter*(chosen?1-(hours[j]===max?0:.59)*f:1-S(-.46,.04,t5))
   if(loop>=0){
     let ex=(47+44*loop)-178,ey=-186,theta=.139626
     dx=mix(dx,270+ex*Math.cos(theta)-ey*Math.sin(theta),unwind)
     dy=mix(dy,475+ex*Math.sin(theta)+ey*Math.cos(theta),unwind)
     bh=mix(bh,35,unwind);bw=mix(bw,12,unwind);rot=8*unwind+rot
     alpha=mix(alpha,1,unwind)*(1-S(.24,.48,t6))
   }else{
     alpha*=1-S(-.53,-.05,t6);bh*=1-.88*unwind;dy-=89*unwind
   }
   node.style.opacity=alpha
   node.style.background='rgb(255,'+Math.round(240-98*f)+','+Math.round(211-142*f)+')'
   node.style.borderRadius=(5-f*1.8)+'px'
   node.style.transform='translate('+dx+'px,'+dy+'px) rotate('+rot+'deg) scale('+bw/10+','+bh/10+')'
  }
 }
}
draw()
tl.to(clock,{t:DURATION,duration:DURATION,ease:'none',onUpdate:draw},0)
