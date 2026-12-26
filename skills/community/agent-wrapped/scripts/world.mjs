// Full-duration backdrop and guide. Every point is evaluated on the same continuous
// seconds clock, even when the renderer visits time out of order.
export function world(el,plan,duration,custom){
 const canvas=el.querySelector('canvas')
 const gl=canvas.getContext('webgl2',{alpha:false,preserveDrawingBuffer:true,antialias:false,depth:false})
 if(!gl)throw Error('Enable WebGL 2 for the glass ribbon backdrop')
 const vertex=`#version 300 es
 void main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(p*2.-1.,0.,1.);}`
 const fragment=`#version 300 es
 precision highp float;
 uniform vec3 a[10],b[10];
 uniform vec2 span;
 uniform float sec,phase,bridge,swirl,reverse;
 out vec4 outColor;
 float sat(float f){return clamp(f,0.,1.);}
 float noise(vec2 p){vec3 u=fract(p.xyx*vec3(.1031,.1030,.0973));u+=dot(u,u.yzx+33.33);return fract((u.x+u.y)*u.z);}
 vec3 get(int i,float f){return mix(a[i],b[i],f);}
 vec3 ramp(float r,float f){
   float k=7.*sat(r);int i=min(6,int(k));
   return mix(get(i+2,f),get(i+3,f),k-float(i));
 }
 void main(){
   vec2 uv=gl_FragCoord.xy/vec2(1080.,1920.);
   float x=uv.x,y=1.-uv.y;
   float bottom=step(.5,y);
   float h=mix(span.x,span.y,bottom);
   float t=sec*.73+sin(sec*.24)*.4;
   float side=mix(y,1.-y,reverse);
   float sweep=phase*1.94-.47+.14*sin(x*3.4+t)+.1*(x-.5);
   float f=smoothstep(-.23,.23,sweep-side);
   float border=min(y,1.-y);
   float d=border/h;
   float z=(x-.5)*(1.-bottom*2.);
   float wave=t+1.68*bottom+swirl;
   float glow=exp(-max(0.,d-.56)*2.6)*sat(abs(.5-y)*8.);
   float sky=.13*(1.-y)+.14*sin(2.5*x+.2*t)+.1*sin(3.*y-.6*t);
   vec3 col=mix(get(0,f),get(1,f),sat(.98*glow+sky));
   for(int k=0;k<2;k++){
     float m=float(k);
     float u=mix(-z,z,m);
     float turn=wave+.92*m+.26*sin(2.9*u+1.04*t);
     float amp=.18+.71*(.5+.5*cos(5.23*u+turn*.9));
     float line=.28+.294*cos(4.8*u+turn)+.18*sin(3.25*u+.57*turn)-.365*m;
     float p=(d-line)/amp+.5;
     float aa=max(.003,1.3*fwidth(p));
     float inside=smoothstep(-aa,aa,p)*(1.-smoothstep(1.-aa,1.+aa,p));
     float sh=exp(-min(abs(p-1.),abs(p))*15.)*.28;
     col*=1.-sh;
     if(inside>0.){
       p=sat(p);
       float edge=p*2.-1.,curve=sqrt(max(.0,1.-edge*edge));
       float shift=.17*sin(turn+u*5.+.21*t);
       vec3 dye=ramp(p*.82+.07+shift+.09*sin(6.*p+u*2.+t*.45),f);
       float ridge=sin(6.283185*(p*16.+.18*sin(p*14.)+u*.8-.11*t));
       float shine=pow(max(0.,cos((p-.22+.19*sin(6.*u+turn))*6.7)),25.);
       float glint=sat(.47*shine+.82*pow(abs(edge),38.)+.22*pow(.5+.5*ridge,5.));
       float gain=.67+.35*curve-.15*sin(p*8.+turn+u*4.)-.078*ridge+.10*cos(u*4.+turn);
       col=mix(col,mix(dye*gain,vec3(.87,1.,.98),glint),inside);
     }
   }
   // During a hand-off, a strand leaves the border and travels through the changing ink.
   float path=phase*1.64-.32+.138*sin(x*4.5+sec*.85)+.12*(x-.55);
   float wide=.018+.15*bridge*(.63+.37*cos(4.*x+sec));
   float q=(side-path)/wide+.5;
   float aa=max(.002,fwidth(q));
   float band=smoothstep(-aa,aa,q)*(1.-smoothstep(1.-aa,1.+aa,q));
   vec3 trim=ramp(.08+.83*sat(q)+.1*sin(5.*x+sec),f);
   trim+=.08*cos(6.28318*(q*13.+x));
   col=mix(col,trim,bridge*band*.95);
   float grain=(noise(gl_FragCoord.xy)+noise(gl_FragCoord.yx+vec2(23.,14.))-1.)*.049;
   outColor=vec4(col+grain,1.);
 }`
 const program=gl.createProgram()
 for (const [kind,src] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]){
   const shader=gl.createShader(kind);gl.shaderSource(shader,src);gl.compileShader(shader)
   if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(shader))
   gl.attachShader(program,shader)
 }
 gl.linkProgram(program)
 if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program))
 gl.useProgram(program)
 const loc=Object.fromEntries(['a[0]','b[0]','span','sec','phase','bridge','swirl','reverse'].map(n=>[n,gl.getUniformLocation(program,n)]))
 const palettes=(custom||[
 '071b20 125760 033337 139790 3ce6ac bbffea 6aeefc 00c3ff 0861a7 052e48',
 '11181d 301e54 281642 887aff f3a6ff fff6e6 99e5fe 00c3ff 106398 09243b',
 '082325 073143 003845 0083b4 00c3ff dff8ff 6aeefc 3ce6ac 01825b 042f39',
 'e2f9ff c4f7f9 0173a2 00c3ff 6aeefc f8fbff 3ce6ac 08bd9b 146699 051a3f',
 '16130e 3b2055 34234f 6763e8 95aafe f9ecff f3a6ff e768c7 85286c 452252',
 'f5eeff e3c6fd 4e47c4 95aafe bcefff fff6e6 f3a6ff c966e5 6449ab 41284c'
 ]).map(s=>new Float32Array(s.replaceAll(' ','').match(/../g).map(c=>parseInt(c,16)/255)))
 // palette, extent at top and bottom, guide center, size, angle
 const keys=[
 [0,.239,.19,540,489,622,0],
 [1,.187,.211,540,354,349,-10],
 [2,.166,.143,540,468,567,0],
 [3,.133,.144,795,252,330,12],
 [4,.168,.152,540,332,361,-8],
 [2,.173,.207,540,506,620,0],
 [5,.109,.134,540,801,695,0],
 [0,.21,.135,540,547,717,0],
 [1,.207,.088,540,449,653,0],
 [2,.154,.158,540,432,566,3],
 [4,.175,.141,540,426,566,-4],
 [1,.15,.125,540,403,506,-8]]
 const guide=el.querySelector('.guide'),actors=Array.from(guide.children)
 const {sin,cos,PI,max,min,floor}=Math
 const smooth=v=>{const p=min(1,max(0,v));return p*p*(3-2*p)}
 const mix=(a,b,t)=>a+(b-a)*t
 function paint(t){
   let i=0;while(i+1<plan.length&&t>=plan[i+1].s+.72)i++
   const A=plan[i],B=plan[i+1]||A,dt=B===A?-10:t-B.s
   const from=keys[A.mode],to=keys[B.mode]
   const f=smooth((dt+.72)/1.44),g=smooth((dt+.48)/.96)
   const arc=sin(PI*f),bridge=sin(PI*g)
   const k=j=>mix(from[j],to[j],f)
   gl.uniform3fv(loc['a[0]'],palettes[from[0]]);gl.uniform3fv(loc['b[0]'],palettes[to[0]])
   gl.uniform2f(loc.span,k(1)+.057*bridge,k(2)+.057*bridge)
   gl.uniform1f(loc.sec,t);gl.uniform1f(loc.phase,g);gl.uniform1f(loc.bridge,bridge)
   gl.uniform1f(loc.swirl,(i+f)*.9+.29*arc)
   gl.uniform1f(loc.reverse,[2,4,7,10].includes(B.mode)?1:0)
   gl.drawArrays(gl.TRIANGLES,0,3)
   const dir=i%2===0?1:-1
   const intro=1-smooth(t/.81)
   const x=k(3)+dir*130*arc+12*sin(t*1.32+.2)+6*cos(t*.71)
   const y=k(4)-55*arc+10*sin(t*1.47+.85)-intro*82
   const size=(k(5)+arc*41)*(1-intro*.12)
   const angle=k(6)+dir*19*sin(PI*2*f)*arc+2.5*sin(t*.89)+intro*16
   guide.style.transform='translate('+x+'px,'+y+'px) rotate('+angle+'deg) scale('+(size/624)+') translate(-50%,-50%)'
   const frame=floor(17.6*t+1.37*sin(1.68*t)+3)%40
   for(const a of actors){
     const take=smooth((dt+.16)/.32)
     const weight=(A.prop===a.dataset.prop?1-take:0)+(B.prop===a.dataset.prop?take:0)
     a.style.opacity=String(weight)
     if(weight>0)a.style.backgroundPosition=(frame%8)*100/7+'% '+floor(frame/8)*100/4+'%'
   }
 }
 const driver={t:0},tl=gsap.timeline({paused:true})
 tl.to(driver,{t:duration,duration,ease:'none',onUpdate:()=>paint(driver.t)},0)
 paint(0)
 return tl
}
