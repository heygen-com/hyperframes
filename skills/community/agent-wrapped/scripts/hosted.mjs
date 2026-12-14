import {createHash} from 'node:crypto'
import {copyFileSync,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname,join,resolve} from 'node:path'

// Large binaries live on the CDN under content-addressed keys and are fetched on first build.
const CDN='https://static.heygen.ai/hyperframes-oss/registry-assets/'
const OFFLINE='The first build needs internet to fetch the film’s assets; connect and run it again.'
// A cached or fetched file is named by its own digest, so no entry can point outside the cache folder.
const NAME=/^([0-9a-f]{64})\.([a-z0-9]{1,8})$/

const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const cacheDir=()=>join(process.env.HYPERFRAMES_CACHE_DIR?resolve(process.env.HYPERFRAMES_CACHE_DIR):join(homedir(),'.cache','hyperframes'),'agent-wrapped')

function entries(base){
  const {files}=JSON.parse(readFileSync(join(base,'assets','hosted.json'),'utf8'))
  return new Map(files.map(f=>[f.path,f]))
}

function cacheName(entry){
  const name=typeof entry.url==='string'&&entry.url.startsWith(CDN)?entry.url.slice(CDN.length):''
  const parts=NAME.exec(name)
  if(!parts||parts[1]!==entry.sha256)throw Error('assets/hosted.json lists '+entry.path+' at '+entry.url+', which is not a <sha256>.<ext> file on the HyperFrames CDN named by its own sha256.')
  return name
}

async function download(entry){
  let res
  for(let attempt=0;attempt<2;attempt++){
    try{
      res=await fetch(entry.url,{redirect:'error',signal:AbortSignal.timeout(60_000)})
      if(res.status<500)break
    }catch{res=undefined}
  }
  if(!res)throw Error(OFFLINE)
  if(res.status===403||res.status===404)throw Error(entry.path+' is not on the CDN (HTTP '+res.status+' for '+entry.url+'). This copy of the skill lists a file that was never published; update the skill.')
  if(!res.ok)throw Error('The CDN answered HTTP '+res.status+' for '+entry.path+' ('+entry.url+'); run the build again later.')
  try{return Buffer.from(await res.arrayBuffer())}catch{throw Error(OFFLINE)}
}

/** The verified cache copy of one hosted file, fetched on first use. */
export async function cached(entry){
  const name=cacheName(entry),dir=cacheDir(),file=join(dir,name)
  if(existsSync(file)&&digest(readFileSync(file))===entry.sha256)return file
  const bytes=await download(entry),got=digest(bytes)
  if(got!==entry.sha256)throw Error(entry.path+' from the CDN has sha256 '+got+', but assets/hosted.json expects '+entry.sha256+'. Nothing was saved; update the skill.')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const part=join(dir,name+'.'+process.pid+'.part')
  writeFileSync(part,bytes)
  renameSync(part,file)
  return file
}

/** Copy hosted files, named by their skill-relative path such as assets/soundtrack.mp3, to each target path. */
export async function placeHosted(base,copies){
  const known=entries(base)
  for(const [path,target] of copies){
    const entry=known.get(path)
    if(!entry)throw Error(path+' is not listed in assets/hosted.json.')
    const file=await cached(entry)
    mkdirSync(dirname(target),{recursive:true})
    copyFileSync(file,target)
  }
}

/** Every hosted path under one folder of the skill, such as assets/ without its subfolders. */
export function hostedIn(base,folder){
  return [...entries(base).keys()].filter(p=>dirname(p)===folder)
}
