'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {validateSet,connectionFor,licenseFor,SLUG,HASH,scopeOK}=require('./codex-source.cjs');
const {hash}=require('./plugin-projection.cjs');
const pin=require('./codex-portable-pin.json');
const CATALOG='openai-portable';

// Called inside the detached installed OMP worker. No file is taken from a
// caller-supplied directory; every byte is the exact approved in-memory plan.
// The catalog and its cache/registry exist ONLY in this worker's 0700 scratch
// directory. Only OMP itself writes the normal package cache and install record.
async function installAdoption({payload,scope,manager,marketplace,nativeOptions,connectionGate}){
  const {id,revision,files,fingerprint}=payload||{};
  const mcp=payload?.kind==='public-mcp', conn=mcp&&connectionFor(id);
  if(mcp&&(!conn||revision!==pin.revision||payload.endpoint!==conn.url||!Array.isArray(files)||files.length||
      hash([id,revision,conn.url])!==fingerprint))return {status:'invalid'};
  if(typeof id!=='string'||!SLUG.test(id)||!HASH.test(revision)||!scopeOK(payload.scope)||
    (payload.scope==='project'&&scope.cwd===scope.home)||(!mcp&&(!validateSet({files})||hash(files)!==fingerprint)))
    return {status:'invalid'};
  if(mcp&&!(await connectionGate?.('codex-'+id+':vendor')))return {status:'incompatible'};
  if((await manager.listMarketplaces()).some(m=>m.name.toLowerCase()===CATALOG))return {status:'invalid'};
  const name='codex-'+id, pluginId=name+'@'+CATALOG;
  if((await manager.listInstalledPlugins()).some(x=>x.id===pluginId&&x.scope===payload.scope))return {status:'already-installed'};
  // New reviewed subsets at the same upstream commit must not reuse the old cache entry.
  const version='0.0.0-adopt.2.g'+revision+'.p'+fingerprint.slice(0,16);
  const scratch=await fs.mkdtemp(path.join(scope.bootstrapHome,'codex-adopt-'));
  try{
    const source=path.join(scratch,'catalog'), pkg=path.join(source,'plugins',name);
    const write=async(target,bytes)=>{
      await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});
      await fs.writeFile(target,bytes,{flag:'wx',mode:0o600});
    };
    for(const f of files)await write(path.join(pkg,f.path),f.text);
    const out=(f,v)=>write(f,JSON.stringify(v,null,2)+'\n');
    const description=mcp?'Disabled vendor HTTPS MCP definition for OMP; not the complete Codex plugin.':'Portable skill documents from openai/plugins ('+id+'); not the complete Codex plugin.';
    await out(path.join(pkg,'package.json'),{name:'omp-desktop-adopted-'+id,version,private:true,license:mcp?'UNLICENSED':licenseFor(id),description,...(!mcp&&{omp:{skills:['./skills']}})});
    if(mcp)await out(path.join(pkg,'.mcp.json'),{mcpServers:{vendor:{enabled:false,type:'http',url:conn.url}}});
    await out(path.join(pkg,'.omp-plugin','plugin.json'),{name,version,description,...(mcp&&{mcpServers:'./.mcp.json'})});
    await out(path.join(pkg,'ADOPTION.json'),{format:1,repository:'https://github.com/openai/plugins',revision,plugin:id,
      files:files.map(f=>f.path),fingerprint,...(mcp&&{adapter:'disabled-vendor-mcp',endpoint:conn.url,docs:conn.docs})});
    await out(path.join(source,'.omp-plugin','marketplace.json'),{name:CATALOG,owner:{name:'OMP Desktop local adaptation'},
      plugins:[{name,description,source:'./plugins/'+name,version}]});
    const isolated=new marketplace.MarketplaceManager({...nativeOptions,
      marketplacesRegistryPath:path.join(scratch,'markets.json'),marketplacesCacheDir:path.join(scratch,'market-cache')});
    await isolated.addMarketplace(source);
    const options={scope:payload.scope,force:false};
    await isolated.validateInstallPlugin(name,CATALOG,options);
    const rec=await isolated.installPlugin(name,CATALOG,options);
    const matches=(await manager.listInstalledPlugins()).some(r=>r.id===pluginId&&r.scope===payload.scope&&
      r.entries.some(e=>e.version===rec?.version&&e.enabled!==false));
    return {status:matches?'saved':'unverified'};
  } finally {await fs.rm(scratch,{recursive:true,force:true});}
}
module.exports={installAdoption};
