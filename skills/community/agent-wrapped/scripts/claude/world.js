const canvas=document.querySelector('#juice')
const gl=canvas.getContext('webgl2',{alpha:false,preserveDrawingBuffer:true,antialias:false,depth:false})
if(!gl)throw new Error('Turn on WebGL 2 for the orange field.')
const shaders=gl.createProgram()
function add(type,src){
 const s=gl.createShader(type)
 gl.shaderSource(s,src);gl.compileShader(s)
 if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(s))
 gl.attachShader(shaders,s)
}
add(gl.VERTEX_SHADER,'#version 300 es\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(p*2.-1.,0.,1.);}')
add(gl.FRAGMENT_SHADER,INSERTSOURCE)
gl.linkProgram(shaders)
if(!gl.getProgramParameter(shaders,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(shaders))
gl.useProgram(shaders)
const from=gl.getUniformLocation(shaders,'fromID'),to=gl.getUniformLocation(shaders,'toID')
const page=gl.getUniformLocation(shaders,'page'),sec=gl.getUniformLocation(shaders,'sec')
gl.uniform2f(gl.getUniformLocation(shaders,'res'),canvas.width,canvas.height)
const beats=BEATS, clock={t:0},tl=gsap.timeline({paused:true})
function paint(){
 const t=clock.t,ids=ACTIVEIDS
 let i=0
 while(i+1<ids.length && t>=beats[ids[i+1]-1]+.66)i++
 const a=ids[i],b=ids[i+1]||a,x=a===b?0:Math.max(0,Math.min(1,(t-beats[b-1]+.66)/1.32))
 gl.uniform1i(from,a);gl.uniform1i(to,b)
 gl.uniform1f(page,x*x*(3-2*x));gl.uniform1f(sec,t)
 gl.drawArrays(gl.TRIANGLES,0,3)
}
paint()
tl.to(clock,{t:DURATION,duration:DURATION,ease:'none',onUpdate:paint},0)
