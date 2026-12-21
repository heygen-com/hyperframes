const beat=BEATS, k=SHOTNUM, stage=document.getElementById('pg'+k), C=Array.from(stage.children)
const get=q=>stage.querySelector(q), all=q=>Array.from(stage.querySelectorAll(q)),sin=Math.sin,pi=Math.PI
const clock={t:0},tl=gsap.timeline({paused:true})
const sat=x=>Math.max(0,Math.min(1,x)),e=(a,b,x)=>{let q=sat((x-a)/(b-a));return q*q*(3-2*q)},pow=(a,b,x)=>1-(1-sat((x-a)/(b-a)))**3
const base=new Map(all('[data-fit]').map(el=>[el,[parseFloat(el.style.fontSize),el.innerHTML]]))
const boxes=all('[data-box]')
const total=get('.sum'),goal=total?Number(total.textContent.replaceAll(',','')):0
function fit(){
 // HyperFrames hides inactive clips on startup. Measure in a visible-layout clone
 // so a seek straight to a later shot cannot skip line wrapping.
 const shell=document.createElement('div')
 shell.className='stage claude'
 shell.style.cssText='position:fixed;left:-3000px;top:0;opacity:0;pointer-events:none'
 const copy=stage.cloneNode(true)
 copy.removeAttribute('id')
 shell.appendChild(copy)
 document.body.appendChild(shell)
 const probes=copy.querySelectorAll('[data-box]')
 for(const [i,box] of probes.entries()){
   const [size,h]=box.dataset.box.split(',').map(Number)
   box.style.fontSize=size+'px'
   let lo=7,hi=size
   for(let i=0;i<9;i++){
     if(box.offsetHeight>h || box.scrollWidth>box.clientWidth+1)hi=parseFloat(box.style.fontSize)
     else lo=parseFloat(box.style.fontSize)
     if(hi-lo<.25)break
     box.style.fontSize=((lo+hi)/2)+'px'
   }
   boxes[i].style.fontSize=lo+'px'
 }
 shell.remove()
 if(!base.size)return
 const temp=document.createElement('span')
 temp.style.cssText='position:fixed;left:0;top:0;display:inline-block;opacity:0;white-space:nowrap;pointer-events:none;width:max-content'
 document.body.appendChild(temp)
 for(const [el,[size,html]] of base){
   const cs=getComputedStyle(el)
   for(const prop of ['fontFamily','fontStyle','fontWeight','fontVariantNumeric','fontVariationSettings','letterSpacing'])temp.style[prop]=cs[prop]
   temp.style.fontSize=size+'px';temp.innerHTML=html
   const w=temp.getBoundingClientRect().width
   el.style.fontSize=Math.min(size,Math.floor(2*size*Number(el.dataset.fit)/Math.max(w,1))/2)+'px'
 }
 temp.remove()
}
function pose(el,a=1,x=0,y=0,r=0,s=1,rx=0,ry=0,sy=s){
 const style=el.style
 style.opacity=sat(a)
 style.transform='perspective(1100px) translate3d('+x+'px,'+y+'px,0) rotateZ('+r+'deg) rotateX('+rx+'deg) rotateY('+ry+'deg) scale('+s+','+sy+')'
}
function draw(){
 const t=clock.t+OFFSETSEC,u=t-beat[k-1],v=t-beat[k]
 const I=(a,b)=>e(a,b,u),O=(a,b)=>e(a,b,v),IN=(a,b)=>pow(a,b,u)
 const rise=(el,start=-.1,dist=75,span=.51)=>{let g=IN(start,start+span);pose(el,I(start,start+span*.71),0,(1-g)*dist,0,.965+g*.035)}
 ACTIONHERE
}
fit();draw()
Promise.all(['480 70px AT','italic 480 70px AT','500 25px AS','500 16px IM'].map(f=>document.fonts.load(f))).then(()=>{fit();draw()})
tl.to(clock,{t:DURATION,duration:DURATION,ease:'none',onUpdate:draw},0)
// SHOT 1
const leave=O(-.54,.09)
C.forEach((el,i)=>{
 const l=O(-.55+.035*i,.05+.034*i),start=IN(.016*i,.68+.079*i)
 pose(el,1-l,0,(1-start)*(38+7*i)+170*l*l,l*(i*2-3),1+.064*(1-start)-.21*l)
})
// SHOT 2
const note=C[0],enter=IN(-.46,.32),flip=O(-.48,.14)
pose(note,I(-.49,-.14)*(1-O(-.16,.08)),-63*(1-enter)-28*flip,-559*(1-enter)+21*flip+7*sin(u*1.99),-6-23*(1-enter)+1.9*sin(u*2.5)-13*flip,.81+.19*enter,-24*(1-enter),-95*flip)
pose(get('.pin'),I(.01,.23),0,-(1-IN(.01,.32))*80,0,1+.6*(1-IN(.04,.32)))
rise(get('.quote'),.14,23,.39)
rise(get('.s'),get('.s').textContent.split(/\s+/).length>9 ? .56 : 1.01,22,.37)
// SHOT 3
const flip=IN(-.09,.59),fly=O(-.43,.14)
pose(stage,I(-.11,.16)*(1-O(-.41,-.04)),0,29*(1-flip)-232*fly,-9*(1-flip)-4*fly,1-.34*(1-flip)-.18*fly,0,(1-flip)*74)
rise(C[1],.27,31,.41)
if(get('em'))pose(get('em'),1,0,0,-4.2*sin(pi*I(.28,.88)),1+.091*sin(pi*I(.28,.88)))
rise(C[2],C[2].textContent.split(/\s+/).length>8 ? .94 : 1.38,38,.51)
// SHOT 4
const intro=IN(-.21,.71),out=O(-.43,.27)
pose(stage,1-O(-.47,-.087),0,-out*115,out*13,1-.52*out)
rise(C[0],-.29,99)
pose(C[1],I(-.16,.12),0,(1-intro)*142,0,.57+.43*intro)
total.textContent=Math.round(goal*pow(-.09,1.31,u)).toLocaleString('en-US')
rise(C[2],.08,54)
rise(C[3],.81,38)
// SHOT 5
const departure=O(-.52,-.12)
pose(stage,1-departure,0,121*departure,0,1-.13*departure)
rise(C[0],-.12,101,.55)
rise(C[1],.67,38,.43)
// SHOT 6
const go=O(-.52,-.16)
pose(stage,1-go,0,-89*go)
rise(C[0],.013,76,.55)
rise(C[1],.06,83,.71)
rise(C[2],.43,28,.44)
rise(C[3],.16,23,.53)
// SHOT 7
const launch=IN(-.32,.46),turn=O(-.54,.17),exit=O(.068,.165)
rise(C[0],-.01,67,.43)
C[0].style.opacity=I(-.03,.27)*(1-O(-.61,-.18))
pose(C[1],I(-.33,-.12)*(1-exit),0,(1-launch)*320-14*turn,8+(1-launch)*23-13*turn+1.54*sin(u*2.24),.84+.16*launch+.14*turn,63*(1-launch)-17*turn,0,launch*.87+.13+.59*turn)
all('.dateblock i').forEach(el=>el.style.opacity=I(.23,.46)*(1-O(-.54,-.16)))
get('.month').style.opacity=I(.21,.395)
C[1].style.clipPath='inset('+100*O(-.296,.097)+'% -13% -22% -13%)'
pose(C[1].children[8],I(-.01,.28),0,0,0,1,-72*(1-IN(0,.55)))
pose(C[2],I(.38,.62)*(1-O(-.52,-.14)),(1-IN(.38,.84))*396,113*turn,-3+13*turn-(1-IN(.38,.84))*12)
rise(C[2].lastElementChild,.97,15,.38)
// SHOT 8
const ticket=C[0],land=IN(-.17,.59),go=O(-.53,.14)
pose(ticket,I(-.35,-.20)*(1-O(-.11,.082)),0,-21*(1-land)-529*go*go,-5+2.4*sin(u*1.33)+9*go,.99+.01*land-.09*go,-18*(1-land)+23*go,0,.88+.12*land-.18*go)
ticket.style.clipPath='inset(-4% -8% '+(104*(1-I(-.345,.087))-4)+'% -8%)'
rise(get('.under'),.76,25,.4)
all('.code i').forEach((el,j)=>{let z=I(.4+j*.008,.49+j*.008);el.style.transform='scaleY('+(z*(1-go*.4))+')'})
// SHOT 9
const drop=O(-.46,.28),items=all('.rline'),title=IN(-.35,.29)
pose(C[0],I(-.115,.15)*(1-drop),0,45*(1-title)-drop*108)
for(let i=0;i<items.length;i++){
 const row=items[i],on=I(-.025+i*.089,.31+i*.089),f=IN(-.19+i*.082,.45+i*.082),chosen=row.classList.contains('chosen')
 let leave=O(-.59+i*.049,-.04+i*.049)
 if(chosen){
   const float=O(-.4,.22)
   pose(row,on*(1-O(-.08,.15)),(1-f)*212-25*float,28*float,-4*float)
   row.style.borderColor='rgba(255,255,255,'+.32*(1-leave)+')'
   row.firstElementChild.style.opacity=1-leave;row.lastElementChild.style.opacity=1-leave
   let word=row.children[1]
   pose(word,1,0,0,0,1+float*.46)
   word.style.color='rgb(255,'+Math.round(142+75*float)+','+Math.round(69+91*float)+')'
 }else pose(row,on*(1-leave),(1-f)*231,leave*(i===0?-112:123),leave*(i-2)*4)
}
rise(C[2],.74,29)
C[2].style.opacity=I(.75,1.02)*(1-O(-.46,-.09))
// SHOT 10
const panel=C[1],form=IN(-.21,.48),post=O(-.47,-.12),away=O(-.29,.25),sign=IN(.13,.56),body=IN(.55,1.1)
pose(panel,I(-.217,.063)*(1-O(-.34,.026)),0,-37*(1-form)+28*away,-4*form+sin(u*2)*1.32,-.38*(1-form)+1-.18*away,0,0,.32+.68*form-.42*away)
panel.style.transformOrigin='20% 37%'
get('.verb').style.opacity=I(-.164,.077)
get('.verb').nextElementSibling.style.opacity=u<.22?0:(sin((u-.22)*7.1)>-.52?1:0)
pose(get('.send'),1-post*.9,0,0,0,1+.16*sin(pi*post)-post*.27)
pose(C[0],I(.087,.34)*(1-away),0,51*(1-sign)-34*away,-4*sign)
pose(C[2],I(.58,.97)*(1-away),0,80*(1-body)+98*away,3*body)
rise(get('.uirow'),.06,17,.38)
// SHOT 11
const exit=O(-.41,.14)
pose(stage,1-exit,0,107*exit)
rise(C[0],-.07,36,.42)
rise(C[1],.062,88,.59)
// SHOT 12
const take=O(-.64,.11)
const drift=I(.7,5.1)
pose(stage,1-O(-.43,-.033),0,-300*take-7*drift,0,1+.018*drift-.16*take)
rise(C[0],-.25,57)
Array.from(C[1].children).forEach((el,j)=>{
 const delay=.04+j*.316,stamp=IN(delay,delay+.25)
 pose(el,(j===C[1].children.length-1?1:(.59+j*.13))*I(delay,delay+.112),0,-41*(1-stamp),-14*(1-stamp),1+.34*(1-stamp))
})
rise(C[2],1.03,26,.47)
rise(C[3],C[3].textContent.split(/\s+/).length>15 ? .94 : 1.43,28,.48)
// SHOT 13
const zoom=IN(-.15,.82),ex=O(-.57,.16)
pose(C[0],I(-.26,.04)*(1-ex),0,-(1-zoom)*57-111*ex)
pose(C[1],I(-.092,.142)*(1-O(-.19,.17)),0,0,0,.13+.81*zoom+u*.018+ex*5.7)
C[1].style.transformOrigin='38% 57%'
pose(C[2],I(.34,.65)*(1-ex),0,(1-IN(.34,.68))*45+93*ex)
pose(C[3],I(.92,1.29)*(1-ex),0,(1-IN(.92,1.32))*26+112*ex)
// SHOT 14
const wrapper=C[0],land=IN(-.22,.63),tear=O(-.56,-.12),away=O(-.11,.57)
pose(wrapper,I(-.19,.13)*(1-O(.35,.6)),(1-land)*61-13*tear,(1-land)*62,-8+2.74*sin(u*2.6)+18*tear,.042+.958*land,0,62*(1-land)+8*sin(2.7*u))
pose(get('.lid'),1-tear*tear,154*tear,-244*tear,36*tear,1,0,0)
pose(get('.packet'),1,0,880*away,5*away)
get('.shine').style.setProperty('--sx',(100-100*I(.31,1.34))+'%')
// SHOT 15
const enter=IN(-.27,.66),flip=O(-.46,.24),card=C[0]
pose(card,I(-.19,.10)*(1-O(-.095,.092)),8*sin(u*1.7),-76*sin(pi*enter)-65*flip,6+3*sin(u*2)+9*(1-enter)-5*flip,.858+.142*enter+.18*flip,-8*(1-enter)+4*sin(u*2),52*(1-enter)+9*sin(u*2.82)-112*flip)
let phase=(Math.floor(t*20)+5)%40
get('.slate').style.backgroundPosition=(phase%8)*100/7+'% '+Math.floor(phase/8)*25+'%'
pose(get('.slate'),1,0,5*sin(u*2.2),-6+3*sin(u*2.8))
get('.face').style.setProperty('--tilt',4*sin(u*1.9)+'deg')
get('.shine').style.setProperty('--sx',(100-100*I(.28,1.43))+'%')
// SHOT 16
const unroll=IN(-.115,.66)
pose(stage,I(-.035,.236),0,-29*(1-unroll),-4*(1-unroll),.76+.24*unroll,0,76*(1-unroll))
rise(C[0],-.06,41)
rise(C[1],.06,46)
all('.cell').forEach((el,i)=>rise(el,.18+.075*i,54,.54))
rise(get('.end'),.67,29,.39)

