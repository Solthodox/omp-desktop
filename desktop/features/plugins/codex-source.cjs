'use strict';

// No Git checkout, plugin imports, execute permission, auth headers, cookies,
// .env lookup, redirects or arbitrary URLs. Only maintainer-reviewed paths and
// regular Git blobs at the exact public commit in the pin may be downloaded.
const {createHash}=require('node:crypto');
const {TextDecoder}=require('node:util');
const pin=require('./codex-portable-pin.json');
const OFFICIAL='https://github.com/openai/plugins';
const SLUG=/^[a-z0-9][a-z0-9-]{0,79}$/;
const HASH=/^[0-9a-f]{40}$/;
const docPath=p=>typeof p==='string' && (p==='LICENSE' ||
  /^skills\/[a-z0-9][a-z0-9-]{0,79}\/(?:SKILL\.md|references\/[a-z0-9_][a-z0-9_-]{0,95}\.md)$/.test(p));
const digest=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const scopeOK=s=>s==='project'||s==='user';
const MAX_DOC=92*1024, MAX_FILESET=512*1024, MAX_FILES=60;

async function remoteBytes(url,limit,signal) {
  const res=await fetch(url,{redirect:'error',credentials:'omit',signal,headers:{Accept:'text/plain'}});
  if(!res.ok || !res.body) throw Error('Source unavailable');
  const reader=res.body.getReader(); let bytes=0; const parts=[];
  try {
    for(;;){const {done,value}=await reader.read();if(done)break;
      bytes+=value.length;if(bytes>limit){await reader.cancel();throw Error('Source too large');}parts.push(Buffer.from(value));}
  } finally {reader.releaseLock();}
  return Buffer.concat(parts);
}
function validateSet(plan) {
  if(!Array.isArray(plan?.files)||plan.files.length>MAX_FILES) return false;
  let sum=0;
  const paths=new Set();
  for(const f of plan.files){
    if(!docPath(f?.path)||paths.has(f.path)||typeof f.text!=='string'||!f.text||f.text.includes('\0'))return false;
    const len=Buffer.byteLength(f.text); if(len>MAX_DOC || (sum+=len)>MAX_FILESET)return false;
    paths.add(f.path);
  }
  return paths.has('LICENSE') && [...paths].some(x=>x.endsWith('/SKILL.md')) &&
    [...paths].every(p=>!p.includes('/references/')||paths.has(p.split('/').slice(0,2).join('/')+'/SKILL.md'));
}
function createCodexSource({fixturePin=pin, fetchBytes=remoteBytes}={}) {
  const {revision, catalogBlob, recipes, surfaces}=fixturePin;
  if(!HASH.test(revision))throw Error('Invalid source revision');
  const base='https://raw.githubusercontent.com/openai/plugins/'+revision+'/';
  async function read(p,hash,max,signal) {
    if(!HASH.test(hash))throw Error('Unverified file');
    const b=await fetchBytes(base+p,max,signal);
    if(!Buffer.isBuffer(b)||b.length>max||digest(b)!==hash)throw Error('File mismatch');
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b);
  }
  return {
    async catalog() {
      const manifest=JSON.parse(await read('.agents/plugins/marketplace.json',catalogBlob,256*1024,AbortSignal.timeout(15000)));
      if(manifest?.name!=='openai-curated'||!Array.isArray(manifest.plugins)||manifest.plugins.length>500)throw Error('Unrecognized catalog');
      const seen=new Set();const plugins=[];
      for(const entry of manifest.plugins){
        const id=entry?.name;
        if(typeof id!=='string'||!SLUG.test(id)||seen.has(id)||entry?.source?.source!=='local'||
           entry?.source?.path!=='./plugins/'+id||entry.policy?.installation!=='AVAILABLE')continue;
        seen.add(id); plugins.push({id,name:id,supported:Object.hasOwn(recipes,id),category:typeof entry.category==='string'?entry.category.replace(/[\p{C}]/gu,'').slice(0,80):''});
      }
      return {revision,plugins};
    },
    async inspect(id,catalog) {
      if(!SLUG.test(id)||catalog?.revision!==revision||!catalog.plugins.some(x=>x.id===id))throw Error('Unknown entry');
      const features=Object.hasOwn(surfaces,id)?surfaces[id]:[];
      const recipe=Object.hasOwn(recipes,id)?recipes[id]:null;
      const basePlan={id,name:id,revision,sourceUrl:OFFICIAL+'/tree/'+revision+'/plugins/'+id};
      if(!recipe)return {...basePlan,portable:false,files:[],excluded:features,reason:features.includes('Skills')?
        'No licensed, self-contained skill subset has been reviewed for this plugin at this revision.':
        'No reviewed standalone skills. Codex-specific integrations cannot be enabled in OMP.'};
      const items=Object.entries(recipe);
      if(items.length>MAX_FILES||!items.every(([p])=>docPath(p)))throw Error('Invalid recipe');
      // Keep aggregate network fan-out bounded. The single deadline applies to all batches.
      const files=[];const signal=AbortSignal.timeout(35000);
      for(let i=0;i<items.length;i+=6)files.push(...await Promise.all(items.slice(i,i+6).map(async ([p,h])=>
        ({path:p,text:await read('plugins/'+id+'/'+p,h,MAX_DOC,signal)}))));
      const plan={...basePlan,portable:true,files,
        excluded:[...new Set(features.filter(x=>x!=='Skills').concat(['All files outside the listed skill documents and license']))],
        reason:'Only the listed MIT-licensed skill documents are installed; not the full Codex plugin.'};
      if(!validateSet(plan))throw Error('Invalid reviewed files');
      return plan;
    }
  };
}
module.exports={createCodexSource,validateSet,docPath,SLUG,HASH,scopeOK,digest};
