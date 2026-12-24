'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const {createCodexSource,validateSet,SLUG,HASH,scopeOK}=require('./codex-source.cjs');
const { validId, validSource, hash } = require('./plugin-projection.cjs');
const MAX_FRAME = 2 * 1024 * 1024;
const DIRECTORY_ENV = ['PI_CONFIG_DIR','PI_CODING_AGENT_DIR','OMP_PROFILE','PI_PROFILE',
  'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME'];
const unavailable = () => ({ status:'unavailable' });

async function detachedPluginOperation(scope, action, payload, helper, isCurrent, spawnImpl = spawn) {
  if (!path.isAbsolute(scope?.executable || '') || !path.isAbsolute(scope?.cwd || '') ||
      !path.isAbsolute(scope?.agentDir || '') || !path.isAbsolute(scope?.home || '')) return unavailable();
  // Empty scratch HOME excludes personal dotenv, foreign integrations,
  // credentials and startup-discovered plugin code during bootstrap.
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'omp-plugins-bootstrap-'));
  const scratch = path.join(root,'home');
  let child, closed, timer;
  try {
    const env = { PATH:process.env.PATH || '/usr/bin:/bin', HOME:scratch,
      TMPDIR:path.join(root,'tmp'), XDG_CONFIG_HOME:path.join(root,'config'),
      XDG_DATA_HOME:path.join(root,'data'), XDG_CACHE_HOME:path.join(root,'cache'),
      XDG_STATE_HOME:path.join(root,'state'), PI_CONFIG_DIR:'.omp',
      PI_CODING_AGENT_DIR:path.join(scratch,'.omp','agent'), PI_CONFIG_FILES:path.join(root,'bootstrap.yml'),
      PI_NATIVES_DIR:path.join(root,'natives'), OMP_PROFILE:'default', PI_PROFILE:'default',
      OMP_SKIP_SETUP:'1', OMP_OFFLINE:'1', OMP_AUTH_ENCRYPT:'0', NO_COLOR:'1' };
    for (const dir of [scratch,env.TMPDIR,env.XDG_CONFIG_HOME,env.XDG_DATA_HOME,env.XDG_CACHE_HOME,env.XDG_STATE_HOME])
      await fs.mkdir(dir,{ recursive:true, mode:0o700 });
    await fs.writeFile(env.PI_CONFIG_FILES,'{}\n',{ mode:0o600 });
    if (!await isCurrent()) return { status:'stale' };
    const input = JSON.stringify({ action, payload, scope:{ cwd:scope.cwd, agentDir:scope.agentDir,
      home:scope.home, bootstrapHome:scratch, profile:scope.profile, env:Object.fromEntries(DIRECTORY_ENV.flatMap(key=>
        typeof scope.env?.[key]==='string' ? [[key,scope.env[key]]] : [])) } });
    if (Buffer.byteLength(input)>MAX_FRAME) return unavailable();
    child = spawnImpl(scope.executable,['--no-session','--mode','rpc','--no-ui','--offline','--no-prewalk','--no-skills',
      '--no-rules','--no-context-files','--no-lsp','--trusted-extension',helper],
      { cwd:scratch, env, shell:false, detached:true, stdio:['ignore','ignore','ignore','pipe','pipe'] });
    const stop = () => { try { process.kill(-child.pid,'SIGKILL'); } catch { child.kill?.('SIGKILL'); } };
    const reply = await new Promise(resolve=>{
      let length=0, chunks=[], done=false;
      const finish = value => { if (done) return; done=true; resolve(value); };
      closed = new Promise(r=>child.once('close',r));
      timer = setTimeout(()=>{ stop(); finish({status:'unverified'}); }, action==='inventory'||action==='preview'?30_000:120_000);
      child.once('error',()=>finish(unavailable()));
      child.stdio[3].on('error',()=>finish(unavailable()));
      child.stdio[4].on('error',()=>finish(unavailable()));
      child.stdio[4].on('data',chunk=>{
        length+=chunk.length;
        if(length>MAX_FRAME){ stop(); finish({status:'too-large'}); }
        else {
          chunks.push(Buffer.from(chunk));
          const assembled=Buffer.concat(chunks);
          const end=assembled.indexOf(10);
          if(end>=0){
            try { finish(JSON.parse(assembled.subarray(0,end).toString('utf8'))); }
            catch { finish(unavailable()); }
            stop();
          }
        }
      });
      child.once('close', code=>{
        if(code!==0) return finish(unavailable());
        try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(unavailable()); }
      });
      child.stdio[3].end(input);
    });
    return await isCurrent() ? reply : { status:'stale' };
  } catch { return unavailable(); }
  finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid,'SIGKILL'); } catch { child.kill?.('SIGKILL'); }
    }
    if (closed) await Promise.race([closed,new Promise(r=>setTimeout(r,1000))]);
    await fs.rm(root,{recursive:true,force:true}).catch(()=>{});
  }
}

// Renderers supply a profile, exact installed catalog ID/scope, or explicit
// catalog source. They never supply code, argv, env, cwd or a filesystem root.
// Keep a host-owned catalog snapshot; require a native confirmation and check
// the verified generation again before passing a mutation to OMP.
function createPluginsHost({ resolveScope, confirm, helper, run = detachedPluginOperation, codexSource=createCodexSource() }) {
  let snapshot, busy=false;
  const resolve = async profile => { try { return await resolveScope(profile); } catch { return null; } };
  const current = (scope,profile) => async () => (await resolve(profile))?.token === scope.token;
  async function inventory(profile) {
    if (busy) return {status:'busy'};
    const scope = await resolve(profile);
    if (!scope) return unavailable();
    snapshot=undefined;
    try {
      const result=await run(scope,'inventory',{},helper,current(scope,profile));
      if (!await current(scope,profile)()) return {status:'stale'};
      if(result?.status==='ready' && Array.isArray(result.marketplaces) && Array.isArray(result.installed))
        snapshot={token:scope.token, data:result};
      return result?.status==='ready' && snapshot ? result : {status:result?.status==='too-large'?'too-large':'unavailable'};
    } catch { return unavailable(); }
  }
  async function mutate(profile, action, payload) {
    if (busy) return {status:'busy'};
    busy=true;
    try {
      const scope=await resolve(profile);
      if (!scope) return unavailable();
      const isCurrent=current(scope,profile);
      let approved, input;
      if(action==='add'){
        if(!validSource(payload?.source)) return {status:'invalid'};
        input={source:payload.source};
        approved=await confirm({action:'add',source:input.source});
      } else if(action==='install') {
        if(!validId(payload?.id)||!['user','project'].includes(payload.scope)) return {status:'invalid'};
        if(scope.cwd===scope.home && payload.scope==='project') return {status:'invalid'};
        if(snapshot?.token!==scope.token) return {status:'stale'};
        const plugin=snapshot.data.marketplaces.flatMap(m=>m.plugins).find(p=>p.id===payload.id);
        if(!plugin || snapshot.data.installed.some(p=>p.id===payload.id&&p.scope===payload.scope)) return {status:'stale'};
        input={id:plugin.id,scope:payload.scope,fingerprint:plugin.fingerprint};
        const preview=await run(scope,'preview',input,helper,isCurrent);
        if(preview?.status!=='ready') return {status:preview?.status==='stale'?'stale':'unavailable'};
        if(!await isCurrent()) return {status:'stale'};
        approved=await confirm({action:'install', id:plugin.id, scope:input.scope, source:plugin.source,
          version:plugin.version, pinned:plugin.pinned});
      } else return {status:'invalid'};
      if(!approved) return {status:'cancelled'};
      if(!await isCurrent()) return {status:'stale'};
      snapshot=undefined;
      const result=await run(scope,action,input,helper,isCurrent);
      if(!await isCurrent()) return {status:'stale'};
      // No automatic retries: a child may have completed the write before it
      // exited or timed out. Inventory refresh is the only reconciliation.
      return {status:['saved','stale','invalid','unverified'].includes(result?.status)?result.status:'unverified'};
    } catch { return unavailable(); }
    finally { busy=false; }
  }
  let catalogState, previewState, epoch=0;
  async function codexCatalog(profile) {
    if(busy)return {status:'busy'};
    const op=++epoch; catalogState=previewState=undefined;
    const scope=await resolve(profile);
    if(!scope)return unavailable();
    try {
      const data=await codexSource.catalog();
      if(op!==epoch||!await current(scope,profile)())return {status:'stale'};
      catalogState={token:scope.token,data};
      return {status:'ready',...data};
    } catch {return {status:'unavailable',message:'Could not verify the pinned OpenAI catalog. Check your connection and try again.'};}
  }
  async function codexPreview(profile,input) {
    if(busy)return {status:'busy'};
    const op=++epoch; previewState=undefined;
    const scope=await resolve(profile);
    if(!scope||typeof input?.id!=='string'||!SLUG.test(input.id)||!scopeOK(input.scope))return {status:'invalid'};
    if(input.scope==='project'&&scope.cwd===scope.home)return {status:'invalid',message:'Choose a project folder for a project install.'};
    const catalog=catalogState;
    if(!catalog||catalog.token!==scope.token||!catalog.data.plugins.some(p=>p.id===input.id))return {status:'stale'};
    try {
      const plan=await codexSource.inspect(input.id,catalog.data);
      if(op!==epoch||!await current(scope,profile)())return {status:'stale'};
      if(plan.id!==input.id||plan.revision!==catalog.data.revision||!HASH.test(plan.revision)||
        (plan.portable&&!validateSet(plan)))return {status:'invalid'};
      const isMcp=plan.kind==='public-mcp';
      if(isMcp&&(plan.portable||plan.files.length||typeof plan.endpoint!=='string'||typeof plan.authNote!=='string'))return {status:'invalid'};
      if(plan.portable||isMcp)previewState={token:scope.token,scope:input.scope,plan,fingerprint:hash(isMcp?[plan.id,plan.revision,plan.endpoint]:plan.files)};
      return {status:'ready',...plan,scope:input.scope,files:plan.files.map(f=>f.path)};
    } catch {return {status:'unavailable',message:'Could not verify all pinned files. Nothing was installed.'};}
  }
  async function codexInstall(profile,input) {
    if(busy)return {status:'busy'};
    busy=true;
    const review=previewState;
    previewState=undefined;
    try {
      const scope=await resolve(profile);
      if(!review||!scope||scope.token!==review.token||input?.id!==review.plan.id||
        input.scope!==review.scope||input.revision!==review.plan.revision||
        (input.scope==='project'&&scope.cwd===scope.home))return {status:'stale'};
      const {plan,fingerprint}=review,isCurrent=current(scope,profile);
      const mcp=plan.kind==='public-mcp', binding=mcp?[plan.id,plan.revision,plan.endpoint]:plan.files;
      if(!await confirm({action:mcp?'codex-mcp':'codex',id:plan.id,scope:input.scope,source:plan.sourceUrl,
        ...(mcp&&{endpoint:plan.endpoint,authNote:plan.authNote}),
        revision:plan.revision,files:plan.files.map(f=>f.path)}))return {status:'cancelled'};
      if(!await isCurrent()||hash(binding)!==fingerprint)return {status:'stale'};
      snapshot=undefined;
      const result=await run(scope,'codex-install',{id:plan.id,scope:input.scope,revision:plan.revision,files:plan.files,fingerprint,...(mcp&&{kind:'public-mcp',endpoint:plan.endpoint})},helper,isCurrent);
      if(!await isCurrent())return {status:'stale'};
      return {status:['saved','invalid','unverified','stale','already-installed','incompatible'].includes(result?.status)?result.status:'unverified'};
    } catch {return {status:'unverified'};} finally {busy=false;}
  }
  return { inventory, mutate, codexCatalog, codexPreview, codexInstall };
}
module.exports = { createPluginsHost, detachedPluginOperation };
