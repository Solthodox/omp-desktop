'use strict';

// Commands are the *only* entry for scanner writes. Waiting for a scanner never holds a DB transaction.
const fs=require('node:fs/promises'), {constants}=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto'),{isUtf8}=require('node:buffer');
const {readAuditState,mutateAuditState}=require('./audit-store.cjs');
const {readScope,withAuditLock,computeDedupKey,makeFindingId,capSeverityForProvenance,normalizeVulnClass}=require('./audit-schema.cjs');
const {computeSourceRevision}=require('./audit-recon.cjs');
const {hash,keyOf,cleanRel,sameClaim,mappingVersion}=require('./static-adapters/normalize.cjs');
const aderyn=require('./static-adapters/aderyn.cjs'),slither=require('./static-adapters/slither.cjs');
const iso=()=>new Date().toISOString();
function manifestDigestFor(info) {
  const entries=rows=>[...rows].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0).map(x=>[x.path,x.sha256]);
  return keyOf('compile-manifest-v2', entries(info.inScopeFiles), entries(info.dependencyInputs??[]),
    entries(info.buildInputs??[]), info.remappings??[]);
}
async function snapshot(cwd) {
  const scope=await readScope(cwd), info=await computeSourceRevision(cwd,scope);
  return {scope,info,manifestDigest:manifestDigestFor(info)};
}
async function materialize(root,info) {
  const sealed=new Map();let budget=16*1024*1024;
  if(info.incomplete)throw Error('Incomplete sealed source inventory.');
  async function materializeRows(rows) {
    const map=new Map();
    for(const row of rows) {
      if(map.has(row.path))throw Error('Duplicate manifest path.');
      if(sealed.has(row.path)){
        const entry=sealed.get(row.path);
        if(entry.sha256.slice(0,row.sha256.length)!==row.sha256)throw Error('Conflicting manifest digest.');
        map.set(row.path,entry);
        continue;
      }
      if(!cleanRel(row.path))throw Error('Invalid manifest path.');
      const full=path.join(root,row.path);
      if(await fs.realpath(full)!==full)throw Error('Refused linked source.');
      const fd=await fs.open(full,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const st=await fd.stat();
        if(!st.isFile()||st.size>Math.min(budget,2*1024*1024))throw Error('Source snapshot size or type unsupported.');
        if(process.platform==='linux' && await fs.realpath('/proc/self/fd/'+fd.fd)!==full)throw Error('Source moved outside manifest.');
        const bytes=Buffer.alloc(st.size);let n=0;
        while(n<bytes.length){const {bytesRead}=await fd.read(bytes,n,bytes.length-n,n);if(!bytesRead)throw Error('Source changed.');n+=bytesRead;}
        const digest=hash(bytes);
        if(!isUtf8(bytes)||digest.slice(0,row.sha256.length)!==row.sha256)throw Error('Source digest mismatch.');
        const entry={bytes,sha256:digest};sealed.set(row.path,entry);map.set(row.path,entry);budget-=bytes.length;
      } finally {await fd.close();}
    }
    return map;
  }
  return {manifest:await materializeRows(info.inScopeFiles), compilation:{
    dependencyInputs:await materializeRows(info.dependencyInputs??[]),
    buildInputs:await materializeRows(info.buildInputs??[]),
    remappings:[...(info.remappings??[])],
  }};
}
async function importAderynArtifact(cwd,params={}) {
  const raw=params.reportText??params.report;
  const version=params.toolVersion??aderyn.VERSION;
  aderyn.parseReport(raw,version); // Validate bounds and historical schema before storing any bytes.
  const digest=hash(raw);
  if(params.reportDigest!=null && params.reportDigest!==digest)throw Error('Report digest mismatch.');
  const asserted=[params.expectedScopeRevision,params.expectedSourceRevision,params.manifestDigest];
  const hasBinding=asserted.some(x=>x!=null);
  if(hasBinding && !asserted.every(x=>typeof x==='string'&&/^[a-f0-9]{16,64}$/.test(x)))throw Error('Incomplete source attestation.');
  return withAuditLock(cwd,async()=>{
    const {scope,info,manifestDigest}=await snapshot(cwd);
    if(hasBinding && (scope.status!=='confirmed'||scope.scopeRevision!==asserted[0]||info.sourceRevision!==asserted[1]||
      info.incomplete||manifestDigest!==asserted[2]))throw Error('Attested scope/source/manifest does not match the approved workspace.');
    const attestation=hasBinding?{scopeRevision:asserted[0],sourceRevision:asserted[1],manifestDigest}:null;
    const artifactId='art-'+keyOf('aderyn',version,digest,attestation);
    return mutateAuditState(cwd,state=>{
      const artifacts=state.staticAnalysis.artifacts;
      if(!Object.hasOwn(artifacts,artifactId)){
        if(Object.values(artifacts).reduce((n,a)=>n+Buffer.byteLength(a.raw),0)+Buffer.byteLength(raw)>16*1024*1024)
          throw Error('Audit artifact quota exceeded.');
        artifacts[artifactId]={artifactId,digest,version,attestation,raw,registeredAt:iso()};
      }
      return {artifactId,digest,verification:attestation?'human-attested':'historical',toolVersion:version};
    });
  });
}
function validateRequest(req,compat) {
  const engines=req.engines??['slither'];
  if(!Array.isArray(engines)||!engines.length||engines.length>2||engines.some(x=>!['slither','aderyn'].includes(x))||
     engines.length!==new Set(engines).size)throw Error('Expected unique supported static engines.');
  if(!compat && (![req.expectedScopeRevision,req.expectedSourceRevision].every(x=>typeof x==='string' && /^[0-9a-f]{16,64}$/.test(x))))
    throw Error('Both expected scope and source revisions are required.');
  if(req.requestId!=null && (typeof req.requestId!=='string'|| !/^[\w.-]{1,128}$/.test(req.requestId)))throw Error('Invalid requestId.');
  if(req.reportArtifactId!=null && (!engines.includes('aderyn')||typeof req.reportArtifactId!=='string'||
    !/^art-[a-f0-9]{64}$/.test(req.reportArtifactId)))throw Error('Expected a registered Aderyn artifact ID, not a path.');
  return ['slither','aderyn'].filter(x=>engines.includes(x));
}
function engineBase(engine,b,snap,artifactId,slitherConfig) {
  const mode=engine==='aderyn'?'retired-import-only':slitherConfig.mode;
  const pin=engine==='aderyn'?aderyn.VERSION:slitherConfig.pin;
  const hostIdentity=mode==='host-local'?[slitherConfig.binary,slitherConfig.compiler]:null;
  return {version:1,engine,mode,receiptId:b.runId+':'+engine,runSeq:b.runSeq,runId:b.runId,requestId:b.requestId,
    workspaceId:b.workspaceId,auditId:b.auditId,scopeRevision:b.scopeRevision,sourceRevision:b.sourceRevision,manifestDigest:b.manifestDigest,
    parserVersion:1,mappingVersion,pin,configDigest:keyOf(engine,mode,pin,hostIdentity,3,snap.info.remappings??[]),toolVersion:engine==='aderyn'?aderyn.VERSION:null,
    origin:engine==='aderyn'?'registered-artifact':slitherConfig.origin,artifactId:engine==='aderyn'?artifactId:null,
    eligibleFiles:snap.info.inScopeFiles.map(x=>x.path),checkedFiles:null,coverage:'unknown',status:'pending',exitCode:null,
    matched:0,rejected:0,deduplicated:0,observationIds:[],created:0,unchanged:0,error:null,startedAt:null,endedAt:null,durationMs:null};
}
function legacy(b,e) {
  return {runId:b.runId,runSeq:b.runSeq,ranAt:b.reservedAt,status:e.status,scopeStatus:b.scopeStatus,scopeRevision:b.scopeRevision,
    sourceRevision:b.sourceRevision,slitherVersion:e.toolVersion,mode:e.mode,origin:e.origin,exitCode:e.exitCode,coverage:e.coverage,eligibleFiles:e.eligibleFiles,checkedFiles:e.checkedFiles??[],
    totalDetectors:e.totalDetectors??0,inScopeCount:e.matched,created:e.created,updated:0,unchanged:e.unchanged,error:e.error};
}
function overall(engines) {
  const statuses=engines.map(e=>e.status);
  if(statuses.every(x=>x===statuses[0]))return statuses[0];
  if(statuses.some(x=>['partial','success'].includes(x)))return 'partial';
  return ['cancelled','timeout','failed','stale','superseded','skipped'].find(x=>statuses.includes(x))||'failed';
}
function commitObservation(state,o,now) {
  const a=state.staticAnalysis;
  const existing=a.observations.find(x=>x.id===o.id);
  // Include scope in admission identity: an old observation is never silently assigned to a new scope.
  if(!existing){
    for(const peer of a.observations.filter(x=>sameClaim(x,o))) {
      const observationIds=[peer.id,o.id].sort();
      a.corroboration.push({id:keyOf('agreement',...observationIds),observationIds,claim:o.claim,reason:'exact-anchor-and-reviewed-claim'});
    }
    a.observations.push(o);
  }
  state.findings??={version:1,findings:[],updatedAt:now};
  const board=state.findings.findings;
  const canonicalClass=normalizeVulnClass(o.vulnClass);
  const classes=new Set([canonicalClass,normalizeVulnClass(o.nativeRule),normalizeVulnClass(o.engine+':'+o.nativeRule)]);
  const key=computeDedupKey(o.file,canonicalClass,o.line,state.canonicalRoot);
  const legacyKeys=new Set([...classes].map(cls=>computeDedupKey(o.file,cls,o.line,state.canonicalRoot)));
  const keyWithAnchor=key+'::'+keyOf(o.file,o.fileDigest,o.start,o.length,o.claim||o.discriminator).slice(0,16);
  const old=board.find(f=>f.id===makeFindingId(keyWithAnchor) || f.file===o.file && f.line===o.line &&
    legacyKeys.has(f.dedupKey)); // Also recognize legacy scanner and refuted rows without span metadata.
  // The disposition belongs to an anchor, not to a scanner run. A changed file hash
  // may generate a fresh observation, but must not silently resurrect a refuted row.
  const refuted=board.some(f=>f.provenance==='refuted' && f.file===o.file && f.line===o.line &&
    (classes.has(normalizeVulnClass(f.vulnClass)) || legacyKeys.has(f.dedupKey)));
  if(existing || old || refuted)return false;
  board.push({id:makeFindingId(keyWithAnchor),dedupKey:keyWithAnchor,title:o.title,file:o.file,line:o.line,vulnClass:canonicalClass,
    source:'scanner',summary:'Static analyzer observation; manual review required.',impact:'',recommendation:'',provenance:'source-anchored',
    ...capSeverityForProvenance(['high','medium','low'].includes(o.nativeSeverity.toLowerCase())?o.nativeSeverity:'info','source-anchored'),smoke:1,lanes:[o.engine],notes:[],enclosing:null,citeCheck:null,
    poc:null,refutationReason:null,rowVersion:1,createdAt:now,updatedAt:now});
  state.findings.updatedAt=now;
  return true;
}
async function run(cwd,req,compat,options={}) {
  const engines=validateRequest(req,compat),slitherConfig=slither.localConfig();
  const root=await fs.realpath(cwd),requestId=req.requestId??randomUUID();
  const signature=keyOf(engines,req.expectedScopeRevision??null,req.expectedSourceRevision??null,req.reportArtifactId??null);
  const reserved=await withAuditLock(root,async()=>{
    const snap=await snapshot(root);
    return mutateAuditState(root,state=>{
      const a=state.staticAnalysis,old=a.batches.find(x=>x.requestId===requestId);
      if(old){if(old.signature!==signature)throw Error('requestId already belongs to a different batch.');return {old};}
      const now=iso();
      // A new reservation closes interrupted historical work without relaunching it.
      for(const prior of a.batches.filter(batch=>['pending','running'].includes(batch.status))){
        prior.status='superseded';prior.endedAt=now;prior.committedGeneration=state.generation+1;
        for(const e of prior.engines){e.status='superseded';e.endedAt=now;e.error='A newer batch was reserved.';e.committedGeneration=state.generation+1;
          if(e.engine==='slither' && state.slitherReceipt?.runId===prior.runId)state.slitherReceipt=legacy(prior,e);}
      }
      const next=Math.max(a.runSeq,state.slitherSeq)+1;if(!Number.isSafeInteger(next))throw Error('Run sequence exhausted.');
      a.runSeq=next;
      const b={version:1,runSeq:next,runId:randomUUID(),requestId,signature,workspaceId:hash(root),auditId:state.auditId,
        scopeStatus:snap.scope.status,scopeRevision:snap.scope.scopeRevision,sourceRevision:snap.info.sourceRevision,manifestDigest:snap.manifestDigest,
        reservedAt:iso(),endedAt:null,status:'pending',observationIds:[],committedGeneration:null,engines:[]};
      b.engines=engines.map(e=>engineBase(e,b,snap,req.reportArtifactId??null,slitherConfig));
      a.batches.push(b);
      if(engines.includes('slither')){state.slitherSeq=next;state.slitherReceipt=legacy(b,b.engines.find(e=>e.engine==='slither'));}
      return {b,snap,artifact:a.artifacts[req.reportArtifactId]??null};
    });
  });
  if(reserved.old)return reserved.old;
  const {b,snap,artifact}=reserved;
  const stop=snap.scope.status!=='confirmed'||!snap.scope.approval?.allowedActions?.includes('static-analysis')?
    ['skipped','Cannot run static analysis while scope is "'+snap.scope.status+'". Confirm .omp-audit/scope.json first.']:
    !compat&&(req.expectedScopeRevision!==b.scopeRevision||req.expectedSourceRevision!==b.sourceRevision)?['stale','Requested revisions are stale.']:
    snap.info.incomplete||!snap.info.inScopeFiles.length?['skipped','No complete eligible source manifest.']:null;
  const started=iso();
  const closed=await mutateAuditState(root,state=>{const batch=state.staticAnalysis.batches.find(x=>x.runId===b.runId);
    if(batch.status==='superseded')return batch;
    batch.status='running'; for(const e of batch.engines){e.status='running';e.startedAt=started;}});
  if(closed)return closed;
  let sealed,failure;
  if(!stop)try{sealed=await materialize(root,snap.info);}catch{failure='Could not verify and seal all source and compilation input bytes.';}
  const outcomes=[];
  for(const e of b.engines) {
    const begin=Date.now();let r;
    if(stop)r={status:stop[0],error:stop[1]};
    else if(failure)r={status:'failed',error:failure};
    else if(options.signal?.aborted)r={status:'cancelled',error:'Cancelled.'};
    else {
      try {
        if(e.engine==='slither')r=await slither.run(sealed.manifest,b.sourceRevision,{signal:options.signal,pin:e.pin,configuration:slitherConfig,compilation:sealed.compilation});
        else if(!req.reportArtifactId)r={status:'skipped',error:'Aderyn is retired and import-only; no approved report artifact supplied.'};
        else if(!artifact||hash(artifact.raw)!==artifact.digest)r={status:'failed',error:'Registered artifact not found or digest invalid.'};
        else if(!artifact.attestation)r={status:'skipped',originDigest:artifact.digest,error:'Historical report: no source attestation. No current observations or coverage.'};
        else if(artifact.attestation.scopeRevision!==b.scopeRevision || artifact.attestation.sourceRevision!==b.sourceRevision ||
          artifact.attestation.manifestDigest!==b.manifestDigest)r={status:'stale',error:'Report inputs differ from the current approved revisions.'};
        else r={...aderyn.evaluate(artifact.raw,artifact.version,sealed.manifest,b.sourceRevision),originDigest:artifact.digest};
      }catch{r={status:'failed',error:'No usable report: adapter rejected input or execution failed.'};}
    }
    outcomes.push({...r,startedAt:new Date(begin).toISOString(),endedAt:iso(),durationMs:Date.now()-begin});
  }
  return withAuditLock(root,async()=>{
    let current,invalid=false;try{current=await snapshot(root);}catch{invalid=true;}
    return mutateAuditState(root,state=>{
      const a=state.staticAnalysis,batch=a.batches.find(x=>x.runId===b.runId);
      if(batch.status==='superseded')return batch;
      const superseded=Math.max(a.runSeq,state.slitherSeq)>b.runSeq;
      const stale=!stop&&(invalid||current.scope.status!=='confirmed'||state.approval?.scopeRevision!==b.scopeRevision||
        !state.approval?.allowedActions.includes('static-analysis')||current.scope.scopeRevision!==b.scopeRevision||
        current.info.sourceRevision!==b.sourceRevision||current.info.incomplete||current.manifestDigest!==b.manifestDigest);
      const now=iso();batch.endedAt=now;
      for(let i=0;i<batch.engines.length;i++){
        const e=batch.engines[i],{observations=[],...metadata}=outcomes[i];
        Object.assign(e,metadata);
        if(superseded||stale){e.status=superseded?'superseded':'stale';e.error=superseded?'A newer batch was reserved.':'Approved inputs changed before commit.';
          e.matched=0;e.checkedFiles=null;e.coverage='unknown';}
        if(!stop && !superseded && !stale && options.signal?.aborted){e.status='cancelled';e.error='Cancelled.';e.matched=0;e.checkedFiles=null;e.coverage='unknown';}
        if(!['success','partial'].includes(e.status))continue;
        const linked=new Set();
        for(const raw of observations){
          const o={...raw,id:keyOf(raw.id,b.scopeRevision),scopeRevision:b.scopeRevision};
          if(linked.has(o.id)){e.deduplicated++;continue;} linked.add(o.id);
          if(commitObservation(state,o,now))e.created++;else{e.unchanged++;e.deduplicated++;}
        }
        e.observationIds=[...linked].sort();
      }
      batch.status=overall(batch.engines);
      batch.observationIds=[...new Set(batch.engines.flatMap(e=>e.observationIds))].sort();
      batch.committedGeneration=state.generation+1;
      for(const e of batch.engines){
        e.committedGeneration=batch.committedGeneration;
        if(e.engine!=='slither'||superseded)continue;
        state.slitherReceipt=legacy(batch,e);
        if(['partial','success'].includes(e.status)){
          state.findings??={version:1,findings:[],updatedAt:now};
          state.findings.slitherReceipt=state.slitherReceipt;
        }
      }
      return batch;
    });
  });
}
const runStatic=(cwd,req={},options={})=>run(cwd,req,false,options);
async function runSlitherCompat(cwd,req={},options={}) {
  const b=await run(cwd,{engines:['slither'],requestId:req.requestId},true,options);
  const e=b.engines[0],receipt=legacy(b,e);
  return {ok:['success','partial'].includes(e.status),stale:e.status==='stale',superseded:e.status==='superseded',status:e.status,
    totalDetectors:e.totalDetectors??0,inScopeLeads:e.matched,created:e.created,updated:0,unchanged:e.unchanged,receipt,...(e.error?{error:e.error}:{})};
}
async function getStaticView(cwd) {
  const s=await readAuditState(cwd),a=s.staticAnalysis,batches=[...a.batches].reverse();
  const latest=batches.find(b=>b.engines.some(e=>['success','partial'].includes(e.status)))??null;
  return {generation:s.generation,batches,latest,attempt:batches[0]??null,observations:a.observations,corroborations:a.corroboration};
}
// Synchronous validation at the SQLite generation boundary; no fallback to workspace JSON.
function validateStaticState(a) {
  const digest=x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x);
  const status=x=>['pending','running','success','partial','failed','skipped','cancelled','timeout','stale','superseded'].includes(x);
  const obj=x=>x && typeof x==='object' && !Array.isArray(x);
  const nonneg=x=>Number.isSafeInteger(x)&&x>=0;
  const list=x=>Array.isArray(x)&&x.every(y=>typeof y==='string');
  if(!obj(a)||!nonneg(a.runSeq)||!Array.isArray(a.batches)||!Array.isArray(a.observations)||
    !Array.isArray(a.corroboration)||!obj(a.artifacts))return false;
  const obsIds=new Set(),runIds=new Set(),requests=new Set(),edges=new Set();let last=0;
  for(const o of a.observations){
    if(!obj(o)||!digest(o.id)||obsIds.has(o.id)||!['slither','aderyn'].includes(o.engine)||
      !cleanRel(o.file)||!digest(o.fileDigest)||!nonneg(o.start)||!nonneg(o.length)||!o.length||
      !nonneg(o.line)||!o.line||typeof o.sourceRevision!=='string'||typeof o.scopeRevision!=='string'||
      typeof o.nativeRule!=='string'||typeof o.vulnClass!=='string')return false;
    obsIds.add(o.id);
  }
  for(const b of a.batches){
    if(!obj(b)||b.version!==1||!status(b.status)||!Number.isSafeInteger(b.runSeq)||b.runSeq<=last||b.runSeq>a.runSeq||
      typeof b.runId!=='string'||runIds.has(b.runId)||typeof b.requestId!=='string'||requests.has(b.requestId)||
      !digest(b.signature)||!Array.isArray(b.engines)||!b.engines.length||b.engines.length>2||
      !list(b.observationIds)||!b.observationIds.every(id=>obsIds.has(id)))return false;
    const seen=new Set();
    for(const e of b.engines){
      if(!obj(e)||!['aderyn','slither'].includes(e.engine)||seen.has(e.engine)||e.runId!==b.runId||e.runSeq!==b.runSeq||
        e.receiptId!==b.runId+':'+e.engine||!status(e.status)||!list(e.eligibleFiles)||
        !(e.checkedFiles===null||list(e.checkedFiles))||('diagnostics' in e && (!Array.isArray(e.diagnostics)||e.diagnostics.length>8||e.diagnostics.some(d=>!obj(d)||!e.eligibleFiles.includes(d.file)||typeof d.message!=='string'||!d.message.length||d.message.length>400)))||!list(e.observationIds)||!e.observationIds.every(id=>obsIds.has(id)))return false;
      seen.add(e.engine);
    }
    last=b.runSeq;runIds.add(b.runId);requests.add(b.requestId);
  }
  for(const edge of a.corroboration){
    if(!obj(edge)||!digest(edge.id)||edges.has(edge.id)||!list(edge.observationIds)||edge.observationIds.length!==2||
      edge.observationIds[0]===edge.observationIds[1]||!edge.observationIds.every(id=>obsIds.has(id)))return false;
    edges.add(edge.id);
  }
  for(const [id,ar] of Object.entries(a.artifacts)){
    if(!obj(ar)||ar.artifactId!==id||ar.version!==aderyn.VERSION||!digest(ar.digest)||typeof ar.raw!=='string'||
      Buffer.byteLength(ar.raw)>aderyn.MAX_BYTES||id!=='art-'+keyOf('aderyn',ar.version,ar.digest,ar.attestation))return false;
  }
  return true;
}
module.exports={runStatic,runSlitherCompat,runLegacySlither:runSlitherCompat,importAderynArtifact,
  registerAderynArtifact:importAderynArtifact,getStaticView,manifestDigestFor,validateStaticState};
