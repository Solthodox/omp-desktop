'use strict';

const fs = require('node:fs/promises'), path=require('node:path'), os=require('node:os');
const {spawn}=require('node:child_process'),crypto=require('node:crypto');
const {constants}=require('node:fs'),{stripVTControlCharacters}=require('node:util');
const {hash,observation,cleanRel}=require('./normalize.cjs');
const {parseSlitherJson}=require('../web3-tools.cjs');
const MAX_OUTPUT=3*1024*1024, MAX_MS=90000, MAX_STDERR=16*1024;
// Slither indents file reports, which can be several times larger than its stdout JSON.
const MAX_HOST_REPORT=8*1024*1024, PRLIMIT='/usr/bin/prlimit';
function parse(raw, manifest, revision, sourceRoot='/src') {
  const report=JSON.parse(raw);
  const results=report?.results;
  // Slither 0.11 emits an empty result object on clean scans, not detectors: [].
  const cleanEmpty=report?.error===null && results && typeof results==='object' && !Array.isArray(results) && Object.keys(results).length===0;
  const detectors=cleanEmpty?[]:results?.detectors;
  if(report?.success!==true || !Array.isArray(detectors) || detectors.length>2000)
    throw Error('Slither did not return a complete, supported report.');
  const observations=[]; let rejected=0;
  detectors.forEach(det=>{
    if(!det || typeof det.check!=='string'|| !/^[a-z0-9][a-z0-9-]{0,127}$/.test(det.check)|| !Array.isArray(det.elements))
      throw Error('Invalid Slither detector record.');
    const el=det.elements.find(e=>e?.source_mapping?.filename_relative||e?.source_mapping?.filename_absolute);
    const sm=el?.source_mapping;
    const reported=sm?.filename_relative || sm?.filename_absolute || '';
    if(typeof reported!=='string'){rejected++;return;}
    // Map absolute paths only from the sealed workspace for this run.
    const file=(reported.startsWith(sourceRoot+'/')?reported.slice(sourceRoot.length+1):reported).replace(/^\.\//,'');
    const legacy=parseSlitherJson(JSON.stringify({results:{detectors:[det]}}),sourceRoot,null).leads[0];
    if(!legacy){rejected++;return;}
    const o=observation({engine:'slither',file,line:sm?.lines?.[0],start:sm?.start,length:sm?.length,
      rule:det.check,severity:String(det.impact||'Unknown').slice(0,64),confidence:String(det.confidence||'Unknown').slice(0,64),
      title:legacy.title,discriminator:det.id || det.check},manifest,revision);
    if(o) observations.push(o); else rejected++;
  });
  return {observations,rejected,totalDetectors:detectors.length};
}
function diagnostic(text, sourceRoot) {
  // Keep recognized error headers only: no stack frames, source excerpts,
  // scanner findings, compiler command line, or untrusted stdout in a receipt.
  const fatal=/^(?:(?:ERROR|CRITICAL):[\w.]+:\s*)?(?:Error(?: \(\d+\))?:|(?:Parser|Type|Compiler|Declaration|Syntax|FileNotFound|Permission|Value|Runtime|OSError|InvalidCompilation)Error:|OSError:|Invalid(?: solc)? compilation\b|prlimit:)/i;
  const lines=stripVTControlCharacters(String(text||'').slice(-MAX_STDERR)).split(/[\r\n]+/);
  const summaries=[];
  for(let line of lines) {
    line=line.trim();
    if(!fatal.test(line))continue;
    line=line.replace(/[\p{Cc}\p{Cf}]/gu,'').replaceAll(sourceRoot,'<sealed>');
    line=line.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s"'<>]+/gi,'[url]')
      .replace(/(["'])(?:[A-Za-z]:[\\/]|\/)(?:(?!\1).)*\1/g,'[path]')
      .replace(/(^|[\s=(:])(?:[A-Za-z]:[\\/]|\/)[^\s"'<>]*/g,'$1[path]')
      .replace(/\b(?:bearer\s+\S+|(?:token|password|secret|api[_-]?key)\s*[:=].*|(?:sk-|xox[pbar]-)[a-z0-9_\-]+|0x[a-f0-9]{48,})/gi,'[redacted]')
      .replace(/\s+/g,' ').slice(0,220).trim();
    if(line && !summaries.includes(line))summaries.push(line);
  }
  return summaries.slice(0,2).join(' ').slice(0,400) || null;
}
async function readHostReport(file) {
  let fd;
  try {
    fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=await fd.stat();
    if(!stat.isFile() || stat.nlink!==1 || stat.size>=MAX_HOST_REPORT)throw Error('Slither report exceeded the file size or type limit.');
    const bytes=Buffer.alloc(stat.size);
    let offset=0;
    while(offset<bytes.length){
      const {bytesRead}=await fd.read(bytes,offset,bytes.length-offset,offset);
      if(!bytesRead)throw Error('Slither report was truncated.');
      offset+=bytesRead;
    }
    return bytes.toString('utf8');
  }catch(err){
    if(err?.code==='ENOENT')return '';
    throw err;
  }finally{await fd?.close();}
}
function capture(args,ms,signal,{binary='/usr/bin/podman',cwd,env:hostEnv}={}) {
  return new Promise(resolve=>{
    // Only the host container runtime inherits host HOME (for its rootless image store).
    // Never forward this environment into the container.
    const env=hostEnv??{PATH:'/usr/bin:/bin',HOME:os.homedir(),LANG:'C'};
    if(!hostEnv && process.getuid) env.XDG_RUNTIME_DIR='/run/user/'+process.getuid();
    if(signal?.aborted) return resolve({status:'cancelled',stdout:''});
    const p=spawn(binary,args,{cwd,env,stdio:['ignore','pipe','pipe'],detached:true});
    let bytes=0,stdout=[],stderr=Buffer.alloc(0),status=null,settled=false;
    function stop(why){if(status)return;status=why;if(p.pid)try{process.kill(-p.pid,'SIGKILL');}catch{}}
    const timer=setTimeout(()=>stop('timeout'),ms);
    const abort=()=>stop('cancelled');signal?.addEventListener('abort',abort,{once:true});
    function done(code) {if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);resolve({status:status||'done',code,stdout:Buffer.concat(stdout).toString('utf8'),stderr:stderr.toString('utf8')});}
    for(const [stream,keep] of [[p.stdout,true],[p.stderr,false]])stream.on('data',b=>{
      bytes+=b.length;if(bytes>MAX_OUTPUT){stop('failed');return;}if(keep)stdout.push(b);else stderr=Buffer.concat([stderr,b]).subarray(-MAX_STDERR);
    });
    p.once('error',()=>{status='failed';done(null);});p.once('close',done);
  });
}
// Only fixed compiler options and validated, context-free, relative remappings.
const CONFIG='.omp-audit-slither.json';
function compileArgs(rel, compilation={}, {sourceRoot='/src', compiler, jsonOutput='-'}={}) {
  if(!cleanRel(rel) || !rel.endsWith('.sol'))throw Error('Invalid Slither entrypoint.');
  const remaps=compilation.remappings??[];
  if(!Array.isArray(remaps)||remaps.length>256||remaps.some(r=>{
    if(typeof r!=='string'||!/^[-A-Za-z0-9_@.+/]{1,512}=[-A-Za-z0-9_@.+/]{1,512}$/.test(r))return true;
    const [prefix,target]=r.split('=');
    return prefix.startsWith('-') || [prefix,target].some(part=>!cleanRel(part.replace(/\/$/,'')));
  }))throw Error('Invalid sealed compiler remapping.');
  const needsPackages=[...(compilation.dependencyInputs?.keys()??[])]
    .some(name=>name.startsWith('node_modules/'));
  const base=sourceRoot==='/src'?'/src':'.';
  const solcArgs='--base-path '+base+(needsPackages?' --include-path '+base+'/node_modules':'');
  return ['./'+rel,'--config-file',path.join(sourceRoot,CONFIG),'--compile-force-framework','solc',
    ...(compiler?['--solc',compiler]:[]),'--solc-args',solcArgs,...(remaps.length?['--solc-remaps',remaps.join(' ')]:[]),
    '--fail-none','--json',jsonOutput];
}
async function prepareWorkspace(dir,manifest,compilation={}) {
  const sealed=new Map();
  for(const map of [manifest,compilation.dependencyInputs]) {
    for(const [rel,entry] of map??[]) {
      if(!cleanRel(rel)||!rel.endsWith('.sol') || !Buffer.isBuffer(entry?.bytes))throw Error('Invalid sealed compile input.');
      const previous=sealed.get(rel);
      if(previous && (previous.sha256!==entry.sha256 || !previous.bytes.equals(entry.bytes)))throw Error('Conflicting sealed compile input.');
      sealed.set(rel,entry);
    }
  }
  for(const [rel,entry] of sealed) {
    const dst=path.join(dir,rel);
    await fs.mkdir(path.dirname(dst),{recursive:true});
    await fs.writeFile(dst,entry.bytes,{flag:'wx',mode:0o444});
  }
  // Build inputs stay bound to the revision but must not be discoverable by
  // crytic-compile: even its forced direct-solc frontend probes foundry.toml
  // and other framework configs before running solc. Pass validated remaps only.
  await fs.writeFile(path.join(dir,CONFIG),'{}',{flag:'wx',mode:0o444});
}
function localConfig(env=process.env) {
  if(env.OMP_AUDIT_SLITHER_HOST==='1')return {
    mode:'host-local',origin:'host-local',pin:null,
    binary:env.OMP_AUDIT_SLITHER_BIN||path.join(os.homedir(),'.local/bin/slither'),
    compiler:env.OMP_AUDIT_SOLC_BIN||null,
  };
  const pin=/^sha256:[a-f0-9]{64}$/.test(env.OMP_AUDIT_SLITHER_IMAGE||'')?env.OMP_AUDIT_SLITHER_IMAGE:null;
  return {mode:'confined-local',origin:'local-oci-image',pin};
}
async function executable(file) {
  if(typeof file!=='string'||!path.isAbsolute(file))return null;
  try {
    const resolved=await fs.realpath(file);
    if(!(await fs.stat(resolved)).isFile())return null;
    await fs.access(resolved,1);
    return resolved;
  }catch{return null;}
}
async function run(manifest,revision,{signal,pin: image,configuration=localConfig({}),compilation={}}={}) {
  const host=configuration.mode==='host-local';
  const base={origin:host?'host-local':'local-oci-image',observations:[],checkedFiles:null,coverage:'unknown',totalDetectors:0,matched:0,rejected:0};
  if(signal?.aborted)return {...base,status:'cancelled',error:'Cancelled.'};
  let binary,compiler;
  if(host) {
    if(!process.getuid?.())return {...base,status:'skipped',error:'Host Slither must run as a non-root user.'};
    if(process.platform!=='linux' || !await executable(PRLIMIT))return {...base,status:'skipped',error:'Host Slither requires Linux prlimit for bounded report output.'};
    binary=await executable(configuration.binary);
    if(!binary)return {...base,status:'skipped',error:'Host Slither is not an executable local file; check OMP_AUDIT_SLITHER_BIN.'};
    compiler=configuration.compiler?await executable(configuration.compiler):
      await executable('/usr/bin/solc')||await executable('/usr/local/bin/solc');
    if(!compiler)return {...base,status:'skipped',error:'No local Solidity compiler. Set OMP_AUDIT_SOLC_BIN to a locally installed native solc.'};
  } else {
    if(!/^sha256:[a-f0-9]{64}$/.test(image||''))
      return {...base,status:'skipped',error:'Confined Slither unavailable: configure an approved local OCI image by immutable SHA-256 ID. No host fallback.'};
    if(!process.getuid?.())return {...base,status:'skipped',error:'Rootless Slither execution is required.'};
    try{await fs.access('/usr/bin/podman',1);}catch{return {...base,status:'skipped',error:'Rootless Podman is not installed; no scanner was launched.'};}
    const id=await capture(['image','inspect','--format','{{.Id}}',image],4000,signal);
    if(id.status==='cancelled')return {...base,status:'cancelled',error:'Cancelled.'};
    if(id.code!==0 || id.stdout.trim().replace(/^sha256:/,'')!==image.slice(7))
      return {...base,status:'skipped',error:'Pinned Slither image not available locally; no image was pulled.'};
  }
  const t0=Date.now(),dir=await fs.mkdtemp(path.join(host?'/tmp':os.tmpdir(),'omp-audit-sources-'));
  const prefix='omp-audit-'+crypto.randomUUID(); let n=0,reports=null;
  const parsed=[],errors=[];const result={...base,originDigest:host?null:image,toolVersion:null};
  try {
    const sourceRoot=host?await fs.realpath(dir):'/src';
    const targets=[...manifest.keys()].slice(0,40);
    reports=host?await fs.mkdtemp('/tmp/omp-audit-reports-'):null;
    await prepareWorkspace(dir,manifest,compilation);
    const invoke=async (args,file)=>{
      const name=prefix+'-'+(++n);
      const left=MAX_MS-(Date.now()-t0); if(left<=0)return {status:'timeout'};
      if(host){
        // --json - swallows stdout/stderr when Slither dies before flushing JSON.
        // A private capped file keeps the actual process stderr available.
        const out=await capture(['--fsize='+MAX_HOST_REPORT+':'+MAX_HOST_REPORT,'--',binary,...args],left,signal,{binary:PRLIMIT,cwd:sourceRoot,
          env:{PATH:'/usr/bin:/bin',HOME:sourceRoot,TMPDIR:sourceRoot,LANG:'C.UTF-8',PYTHONDONTWRITEBYTECODE:'1'}});
        if(!file||out.status!=='done')return out;
        try{return {...out,report:await readHostReport(file)};}
        catch{return {...out,status:'failed',report:'',reportFailure:'Could not read the regular Slither JSON report within the 8 MiB file limit.'};}
        finally{await fs.rm(file,{force:true});}
      }
      const out=await capture(['run','--rm','--pull=never','--http-proxy=false','--name',name,'--network=none','--pid=private','--ipc=private','--read-only',
        '--cap-drop=all','--security-opt=no-new-privileges','--userns=keep-id','--pids-limit=128','--memory=768m','--cpus=1',
        '--timeout='+Math.ceil(left/1000),'--tmpfs','/tmp:rw,nosuid,nodev,size=64m','--env','HOME=/tmp','--env','LANG=C.UTF-8',
        '--env','PYTHONDONTWRITEBYTECODE=1','--workdir','/src','--volume',dir+':/src:ro,nosuid,nodev',
        '--entrypoint','slither',image,...args],left,signal);
      if(out.status!=='done')await capture(['rm','--force','--time=0',name],4000);
      return out;
    };
    const ver=await invoke(['--version']);
    if(ver.status==='cancelled'||ver.status==='timeout')return {...result,status:ver.status,error:'Slither version check interrupted.'};
    if(ver.code!==0|| !/^\d+\.\d+\.\d+[\w.+-]*$/.test(ver.stdout.trim())){
      const reason=diagnostic(ver.stderr,sourceRoot);
      return {...result,status:'failed',error:(host?'Host Slither failed its version check.':'Pinned Slither toolchain failed version check.')+(reason?' '+reason:'')};
    }
    result.toolVersion=ver.stdout.trim();result.exitCodes=[];let valid=0;
    const checked=[];
    const details=[];
    for(const rel of targets){
      const file=host?path.join(reports,'report-'+n+'.json'):null;
      const output=await invoke(compileArgs(rel,compilation,{sourceRoot,compiler,jsonOutput:file??'-'}),file);
      const raw=host?output.report:output.stdout;
      const recordDiagnostic=()=>{
        if(details.length>=8)return;
        let reportError;
        try{const wire=JSON.parse(raw);if(wire?.success===false && typeof wire.error==='string')reportError=wire.error;}catch{}
        const message=diagnostic(reportError||'',sourceRoot)||diagnostic(output.stderr,sourceRoot)||output.reportFailure;
        if(message)details.push({file:rel,message});
      };
      if(output.status==='timeout'||output.status==='cancelled')return {...result,status:output.status,observations:[],error:'Slither interrupted before completion.'};
      result.exitCodes.push({file:rel,code:output.code??null});
      if(output.status!=='done'){recordDiagnostic();errors.push('output/resource limit');continue;}
      try {
        const p=parse(raw,manifest,revision,sourceRoot);
        if(output.code!==0 && !p.totalDetectors){recordDiagnostic();errors.push('nonzero exit without detector results');continue;}
        parsed.push(...p.observations);result.totalDetectors+=p.totalDetectors;result.rejected+=p.rejected;
        result.rawReportDigests??=[];result.rawReportDigests.push(hash(raw));valid++;checked.push(rel);
        if(output.code!==0)errors.push('nonzero exit with report');
      } catch {recordDiagnostic();errors.push('unusable report');}
    }
    if(manifest.size>40)errors.push('entrypoint limit');
    result.exitCode=result.exitCodes.length===1?result.exitCodes[0].code:null;
    if(parsed.length>5000) return {...result,status:'failed',error:'Observation budget exceeded.'};
    result.checkedFiles=checked;
    result.coverage=valid===targets.length&&targets.length>0&&errors.length===0?'complete':valid>0?'partial':'unknown';
    return {...result,status:!valid?'failed':errors.length?'partial':'success',
      observations:parsed,matched:parsed.length,...(details.length?{diagnostics:details}:{}),
      error:errors.length?(details[0]?details[0].file+': '+details[0].message:valid?'One or more inputs were omitted or did not complete cleanly.':'Slither returned no usable detector report. Check the compiler and exit codes.'):null};
  } finally {
    await Promise.all([fs.rm(dir,{recursive:true,force:true}),...(reports?[fs.rm(reports,{recursive:true,force:true})]:[])]);
  }
}
module.exports={parse,run,compileArgs,prepareWorkspace,localConfig};
