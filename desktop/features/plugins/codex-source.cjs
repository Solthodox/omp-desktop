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
  /^skills\/[a-z0-9][a-z0-9-]{0,79}\/(?:SKILL\.md|LICENSE\.txt|references\/[a-z0-9_][a-z0-9_-]{0,95}\.md)$/.test(p));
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
  const roots=[...paths].filter(p=>p.endsWith('/SKILL.md')).map(p=>p.slice(0,-9));
  return roots.length>0 && roots.every(root=>paths.has('LICENSE')||paths.has(root+'/LICENSE.txt')) &&
    [...paths].every(p=>p==='LICENSE'||roots.includes(p.split('/').slice(0,2).join('/')));
}
// These are independent vendor integrations, not Codex sessions or copied server configs.
function connectionFor(id,source=pin) {
  const c=source.connections?.[id];
  if(!SLUG.test(id)||!Object.hasOwn(source.connections||{},id)||!HASH.test(c?.blob)||
    !/^https:\/\/[a-z0-9.-]+(?:\/[a-zA-Z0-9_/-]*)?$/.test(c.url)||typeof c.docs!=='string'||typeof c.note!=='string')return null;
  return c;
}
function licenseFor(id,source=pin) {
  return source.licenses?.[id] || 'MIT';
}
function classification(features,recipe,connection,external) {
  if(external)return 'External source';
  if(recipe)return 'Portable skills';
  if(connection)return 'Vendor MCP available';
  if(features.includes('MCP servers'))return 'Connector needs review';
  if(features.includes('Codex apps'))return 'Requires Codex app';
  if(features.includes('Skills'))return 'Skills need review';
  return 'Not adapted';
}
function guidance(kind){
  switch(kind){
    case 'External source':return 'This entry points outside the pinned repository. Desktop has not reviewed or fetched that source.';
    case 'Connector needs review':return 'A server is declared, but no approved OMP connection is bundled. For an independent integration, check the provider’s own MCP documentation and use OMP’s /mcp add with your own account. Codex-only servers may have no equivalent.';
    case 'Requires Codex app':return 'This integration depends on a Codex-hosted app. Use it in Codex; Desktop does not import app sessions or credentials.';
    case 'Skills need review':return 'Skills are present, but no license and self-contained file set has been verified for import. Use the upstream documentation or run this integration in Codex.';
    default:return 'No reviewed portable integration is available for this entry.';
  }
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
        if(typeof id!=='string'||!SLUG.test(id)||seen.has(id)||entry.policy?.installation!=='AVAILABLE')continue;
        const local=entry?.source?.source==='local'&&entry.source.path==='./plugins/'+id;
        const external=!local&&['git','github','url','git-subdir'].includes(entry?.source?.source);
        if(!local&&!external)continue;
        const recipe=local&&Object.hasOwn(recipes,id), conn=local&&connectionFor(id,fixturePin);
        seen.add(id);plugins.push({id,name:id,external,supported:Boolean(recipe||conn),
          compatibility:classification(surfaces[id]||[],recipe,conn,external),
          category:typeof entry.category==='string'?entry.category.replace(/[\p{C}]/gu,'').slice(0,80):''});
      }
      return {revision,plugins};
    },
    async inspect(id,catalog) {
      if(!SLUG.test(id)||catalog?.revision!==revision||!catalog.plugins.some(x=>x.id===id))throw Error('Unknown entry');
      const features=Object.hasOwn(surfaces,id)?surfaces[id]:[];
      const row=catalog.plugins.find(x=>x.id===id);
      const recipe=!row.external&&Object.hasOwn(recipes,id)?recipes[id]:null;
      const c=!row.external&&connectionFor(id,fixturePin), label=classification(features,recipe,c,row.external);
      const target=row.external?'.agents/plugins/marketplace.json':'plugins/'+id;
      const basePlan={id,name:id,revision,sourceUrl:OFFICIAL+'/'+(row.external?'blob/':'tree/')+revision+'/'+target,compatibility:label};
      if(!recipe&&c){
        const manifest=JSON.parse(await read('plugins/'+id+'/.mcp.json',c.blob,32*1024,AbortSignal.timeout(15000)));
        const servers=manifest.mcpServers||manifest;
        if(!servers||typeof servers!=='object'||Array.isArray(servers)||!Object.values(servers).some(s=>
          s&&s.url===c.url&&(!s.type||s.type==='http')&&
          Object.keys(s).every(k=>['url','type','oauth_resource'].includes(k))))throw Error('Unreviewed connection declaration');
        return {...basePlan,kind:'public-mcp',portable:false,files:[],excluded:features,
          endpoint:c.url,docs:c.docs,authNote:c.note,reason:'An independent OMP connection to the vendor is available. It starts disabled. No Codex plugin code or credentials transfer.'};
      }
      if(!recipe){
        const guide=!row.external&&fixturePin.setupGuides?.[id];
        return {...basePlan,portable:false,files:[],excluded:features,reason:guide?.note||guidance(label),...(guide&&{docs:guide.docs})};
      }
      const items=Object.entries(recipe);
      if(items.length>MAX_FILES||!items.every(([p])=>docPath(p)))throw Error('Invalid recipe');
      // Keep aggregate network fan-out bounded. The single deadline applies to all batches.
      const files=[];const signal=AbortSignal.timeout(35000);
      for(let i=0;i<items.length;i+=6)files.push(...await Promise.all(items.slice(i,i+6).map(async ([p,h])=>
        ({path:p,text:await read('plugins/'+id+'/'+p,h,MAX_DOC,signal)}))));
      const plan={...basePlan,portable:true,files,
        excluded:[...new Set(features.filter(x=>x!=='Skills').concat(['All files outside the listed skill documents and license']))],
        reason:'Only the listed '+licenseFor(id,fixturePin)+' skill documents and required license notices are installed; not the full Codex plugin.'};
      if(!validateSet(plan))throw Error('Invalid reviewed files');
      return plan;
    }
  };
}
module.exports={connectionFor,licenseFor,createCodexSource,validateSet,docPath,SLUG,HASH,scopeOK,digest};
