#version 300 es
precision highp float;
uniform float sec;
uniform float page;
uniform int fromID;
uniform int toID;
uniform vec2 res;
out vec4 pixel;
const float tau=6.28318531;
vec3 c(int v){return vec3((v>>16)&255,(v>>8)&255,v&255)/255.;}
vec3 tone(float t){
  vec3 inks[9]=vec3[](c(0x210b05),c(0x441308),c(0x872005),c(0xc9340d),c(0xf3571f),c(0xff932e),c(0xffbe59),c(0xffdfa3),c(0xfff6db));
  float pos=clamp(t,0.,.99999)*8.;
  int i=int(pos);
  return mix(inks[i],inks[i+1],fract(pos));
}
float mag(float x,float y){return length(vec2(x,y));}
float fan(float a,float b,float strength){
 float r=mag(a,b),t=atan(b,a)+.071*sin(sec*.84);
 return r*(1.+strength*(.126*cos(12.*t-.75*r)+.032*sin(6.*t)+.035*sin(3.*t)));
}
float hash(vec2 p){
 vec3 p3=fract(p.xyx*vec3(.1031,.1030,.0973));
 p3+=dot(p3,p3.yzx+33.33);
 return fract((p3.x+p3.y)*p3.z);
}
struct Paper{float band;float gloss;float amount;vec3 base;};
Paper ribbon(int n,vec2 xy){
 float z=float(n),dt=sec;
 float x=xy.x,y=xy.y;
 float yr=y;
 x+=.023*cos(dt*.97+4.3*y)+.011*sin(dt*1.15+y*7.-x*5.);
 y+=.032*sin(dt*.88+3.8*x)+.014*cos(4.7*y-1.07*dt);
 float u=x*cos(.29)+y*sin(.29),v=y*cos(.29)-x*sin(.29);
 float h=0.,d=0.,angle=0.,alpha=1.,speed=2.4;
 float theta=atan(y+.14,x);
 bool light=n==2||n==5||n==7||n==11||n==13||n==16;
 bool fire=n==1||n==8||n==14;
 switch(n){
  case 1:d=fan(x,y+.216,1.35);h=(d-.26)*1.29;angle=cos(theta*2.);speed=1.72;alpha=.98-.85*smoothstep(.05,.46,y);break;
  case 2:d=mag(u+.3,v+.14);h=max((.52-d)*1.55,(v-.525)*1.9);angle=x+y;break;
  case 3:h=max(-y-.485+.19*cos(x*5.-.4),y-.45+.14*cos(x*5.+1.5))*1.66;angle=2.1*u;speed=1.27;break;
  case 4:d=cos(x*4.82+y*2.4+.4);h=(abs(y)-.445+.11*d)*1.98;angle=2.*x+.4*y;speed=2.18;break;
  case 5:d=mag(x,y+.235);h=(.55-d)*1.36;angle=cos(2.*atan(y+.235,x));speed=2.;break;
  case 6:d=mag(x-.2,(y+1.35)*1.23);h=max(.968-d+.087*sin(6.7*x),y-.685+.185*x)*2.2;speed=1.6;angle=x*1.66;break;
  case 7:d=fan(v-.94,u+.36,.65);h=max((.732-d)*1.52,(-v-.61)*1.84);angle=x+.14*y;break;
  case 8:h=.62+u+.19*sin(v*4.+1.7)+.23*sin(u*6.+v*3.);speed=1.1;angle=x*3.;break;
  case 9:h=(abs(y)-.633+.068*sin(x*6.+y*5.)+.1*x*y)*2.25;speed=2.;angle=1.5*u;break;
  case 10:h=(mag(x*.88,y)-.286+.116*sin(4.9*theta+y*3.8)+.066*sin(7.*theta))*1.16;angle=x*1.6;speed=1.9;break;
  case 11:h=(.475-mag(x,1.03*(y+.12)+.33*sqrt(abs(x))))*1.58;angle=y;speed=1.74;break;
  case 12:h=max(x*.4-y-.65+.15*cos(x*6.),y-.54-.23*sin(x*3.+1.))*1.78;angle=x*1.3;speed=1.8;break;
  case 13:h=(fan(x,y+.015,.1)-.34)*1.75;speed=2.44;alpha=.9-.82*smoothstep(.17,.49,abs(y));angle=sin(theta);break;
  case 14:h=(.82-mag(x*1.04,y*.85))*1.58+.037*sin(13.*theta);speed=2.3;angle=sin(theta);break;
  case 15:h=(abs(u+.123*sin(v*4.67))-.2)*1.64+.115*sin(y*3.-1.1);angle=2.*v;speed=2.7;break;
  default:h=(.45-y-.46+.15*sin(6.*x+y*2.4)+.04*cos(4.9*x-y*8.))*1.38;speed=1.42;angle=x*3.;break;
 }
 vec3 base=light?mix(c(0xfff4de),c(0xffcb95),.06+.16*(.5+.5*cos(x*5.+y*4.+z))):fire?mix(c(0xf25712),c(0x501609),.08+.3*(.5+.5*sin(x*3.-y*4.+z))):mix(c(0x1b100e),c(0x4a160b),.08+.28*(.5+.5*cos(x*2.5+y*5.+z)));
 if(n==1)base=mix(c(0x1b100e),c(0x501609),.08+.6*clamp(-y+.4,0.,1.));
 float edge=smoothstep(-.21,.07,h),glow=smoothstep(-.36,.13,h);
 if(n==14||n==8)edge=.91;
 if(n==16)edge=smoothstep(-.11,.08,h);
 float field=1.;
 if(n==1)field=1.-.97*smoothstep(.045,.23,yr);
 if(n==3||n==4)field=smoothstep(.342,.51,abs(yr));
 if(n==6)field=smoothstep(.454,.621,abs(yr));
 if(n==7)field=1.-.95*smoothstep(-.75,-.625,yr)*(1.-smoothstep(-.482,-.365,yr));
 if(n==9)field=smoothstep(.545,.713,abs(yr));
 if(n==11)field=1.-.98*smoothstep(.116,.247,yr);
 if(n==12)field=smoothstep(.493,.645,abs(yr));
 if(n==13)field=(1.-.98*smoothstep(.37,.515,abs(yr)))*(.19+.81*smoothstep(.088,.194,abs(yr)));
 if(n==16)field=1.-smoothstep(-.39,-.18,yr);
 base=mix(base,light?c(0xffcb95):c(0xc9340d),.29*glow*alpha*field);
 return Paper(h*speed+.049*sin(angle*3.+h*6.+z+.5*dt),angle,edge*alpha*field,base);
}
void main(){
 vec2 xy=(vec2(gl_FragCoord.x,res.y-gl_FragCoord.y)-.5*res)/res.x;
 int id=fromID;float p=page;
 float transit=4.*p*(1.-p);
 xy+=transit*.044*vec2(cos(xy.y*4.+sec),sin(xy.x*4.+sec));
 Paper a=ribbon(id,xy),b=ribbon(toID,xy);
 float phase=mix(a.band,b.band,p)+.135*sin(.72*sec+xy.x*.7)-.049*sec;
 float angle=mix(a.gloss,b.gloss,p);
 float freq=tau*phase;
 float band=.46+.264*cos(freq+.17*cos(6.*angle))+.119*sin(.68*freq+angle*2.1)+.104*sin(.58*freq+.7+angle);
 float gloss=pow(max(0.,cos(freq-.54+sin(angle*4.)*.27)),10.);
 float thin=pow(max(0.,cos(freq*2.+.6)),85.);
 float lines=pow(max(0.,sin(43.*phase+.58*freq)),4.);
 vec3 flow=tone(band+.14*gloss+.03*thin+.025*lines);
 float amount=mix(a.amount,b.amount,p);
 vec3 color=mix(mix(a.base,b.base,p),flow,clamp(amount+.32*transit*transit,0.,1.));
 float grain=(.52*hash(gl_FragCoord.xy)+.48*hash(gl_FragCoord.yx+34.451)-.5)*.069;
 pixel=vec4(color+grain,1.);
}
