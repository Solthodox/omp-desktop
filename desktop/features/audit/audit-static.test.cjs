'use strict';

const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {readScope,writeScope,readFindings,postLead}=require('./audit-schema.cjs');
const {computeSourceRevision}=require('./audit-recon.cjs'),store=require('./audit-store.cjs');
const {runStatic,runSlitherCompat,importAderynArtifact,getStaticView,manifestDigestFor}=require('./audit-static.cjs');
const ad=require('./static-adapters/aderyn.cjs'),sl=require('./static-adapters/slither.cjs');
const {hash}=require('./static-adapters/normalize.cjs');
const source='// π\ncontract A { uint x; }\n',file='src/A.sol';
const before=source.slice(0,source.indexOf('uint'));
const start=Buffer.byteLength(before),chars=[...before].length;
const instance={contract_path:file,line_no:2,src:start+':6',src_char:chars+':6'};
function report(instances=[instance],rule='unused-state-variable'){
  return JSON.stringify({files_summary:{total_source_units:1,total_sloc:1},files_details:{files_details:[{file_path:file,n_sloc:1}]},
    issue_count:{high:0,low:instances.length?1:0},high_issues:{issues:[]},low_issues:{issues:instances.length?[{
      title:'Unused state variable',description:'Fixture only',detector_name:rule,instances}]:[]},detectors_used:[rule]});
}
async function repo(t){
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'omp-static-test-'));t.after(()=>fs.rm(cwd,{recursive:true,force:true}));
  await fs.mkdir(path.join(cwd,'src'));await fs.writeFile(path.join(cwd,file),source);
  await writeScope(cwd,{include:['src']});const scope=await readScope(cwd),info=await computeSourceRevision(cwd,scope);
  return {cwd,rev:{expectedScopeRevision:scope.scopeRevision,expectedSourceRevision:info.sourceRevision},digest:manifestDigestFor(info)};
}
async function artifact(r,raw=report()){return (await importAderynArtifact(r.cwd,{reportText:raw,...r.rev,manifestDigest:r.digest})).artifactId;}
function slReport(rule='unused-state'){
  return JSON.stringify({success:true,results:{detectors:[{id:'fixture-1',check:rule,impact:'Informational',confidence:'High',elements:[
    {source_mapping:{filename_relative:file,lines:[2],start,length:6}}]}]}});
}
test('pinned wire schema, empty result and UTF-8 byte/character and scope validation',()=>{
  const manifest=new Map([[file,{bytes:Buffer.from(source),sha256:hash(Buffer.from(source))}]]);
  const result=ad.evaluate(report([instance,{...instance,contract_path:'../A.sol'},{...instance,contract_path:'lib/A.sol'},
    {...instance,src:chars+':6'}]),'0.6.8',manifest,'fixture');
  assert.equal(result.status,'partial');assert.equal(result.rejected,3);assert.equal(result.observations[0].start,start);
  assert.equal(ad.evaluate(report([]),'0.6.8',manifest,'fixture').checkedFiles,null);
  assert.equal(ad.evaluate(report([instance],'new-rule'),'0.6.8',manifest,'fixture').observations[0].vulnClass,'aderyn:new-rule');
  assert.throws(()=>ad.parseReport('{}','0.6.8'));assert.throws(()=>ad.parseReport(report(),'1.0.0'));
  assert.throws(()=>ad.parseReport(report([{...instance,src:'junk'}]),'0.6.8'));
  assert.throws(()=>sl.parse('{"success":false,"results":{"detectors":[]}}',manifest,'fixture'));
});
test('register and replay: historical only unless separately attested, digest conflicts fail closed',async t=>{
  const r=await repo(t);
  const hist=await importAderynArtifact(r.cwd,{reportText:report()});
  const b=await runStatic(r.cwd,{...r.rev,engines:['aderyn'],reportArtifactId:hist.artifactId});
  assert.equal(b.status,'skipped');assert.equal((await getStaticView(r.cwd)).latest,null);
  await assert.rejects(importAderynArtifact(r.cwd,{reportText:report(),reportDigest:'bad'}),/digest/);
  await assert.rejects(importAderynArtifact(r.cwd,{reportText:report(),...r.rev,manifestDigest:'a'.repeat(64)}),/match/);
  const id=await artifact(r,report([instance,instance]));
  const req={...r.rev,engines:['aderyn'],reportArtifactId:id,requestId:'first'};
  const first=await runStatic(r.cwd,req);
  assert.equal(first.status,'success');assert.equal(first.engines[0].created,1);assert.equal(first.engines[0].deduplicated,1);
  assert.equal(first.engines[0].checkedFiles,null);assert.equal(first.engines[0].eligibleFiles.length,1);
  const g=(await store.readAuditState(r.cwd)).generation;
  assert.deepEqual(await runStatic(r.cwd,req),first);assert.equal((await store.readAuditState(r.cwd)).generation,g);
  await assert.rejects(runStatic(r.cwd,{...req,engines:['slither'],reportArtifactId:undefined}),/different batch/);
  await store.mutateAuditState(r.cwd,state=>{state.findings.findings[0].provenance='refuted';state.findings.findings[0].refutationReason='fixture';});
  const board=(await readFindings(r.cwd)).findings;
  await runStatic(r.cwd,{...req,requestId:'again'});
  assert.deepEqual((await readFindings(r.cwd)).findings,board);assert.equal((await getStaticView(r.cwd)).observations.length,1);
});
test('same-anchor reviewed crosswalk links observations; second tool never promotes a row',async t=>{
  const r=await repo(t),id=await artifact(r);
  const first=await runStatic(r.cwd,{...r.rev,engines:['aderyn'],reportArtifactId:id});
  const board=(await readFindings(r.cwd)).findings;
  t.mock.method(sl,'run',async(manifest,rev)=>({status:'success',...sl.parse(slReport(),manifest,rev),matched:1}));
  const second=await runSlitherCompat(r.cwd);
  assert.equal(second.status,'success');assert.equal(second.created,0);assert.equal(second.unchanged,1);
  assert.deepEqual((await readFindings(r.cwd)).findings,board);
  const v=await getStaticView(r.cwd);assert.equal(v.corroborations.length,1);assert.equal(v.observations.length,2);
  assert.ok(v.corroborations[0].observationIds.includes(first.observationIds[0]));
});
test('scope proposal never grants scan, missing tool and cancelled remain distinct from clean',async t=>{
  const r=await repo(t);const ctrl=new AbortController();ctrl.abort();
  const cancelled=await runStatic(r.cwd,{...r.rev,engines:['aderyn']},{signal:ctrl.signal});assert.equal(cancelled.status,'cancelled');
  await fs.writeFile(path.join(r.cwd,'.omp-audit/scope.json'),JSON.stringify({include:['src/A.sol']}));
  const skipped=await runSlitherCompat(r.cwd);assert.equal(skipped.receipt.status,'skipped');assert.match(skipped.error,/Confirm \.omp-audit\/scope\.json/);
  const v=await getStaticView(r.cwd);assert.equal(v.latest,null);assert.equal(v.observations.length,0);
});
test('overlap preserves newer receipt, exposes in-flight attempt, replay does not rerun, drift admits nothing',async t=>{
  const r=await repo(t);let unblock,started;
  const busy=new Promise(resolve=>{started=resolve});const wait=new Promise(resolve=>{unblock=resolve});
  t.mock.method(sl,'run',async(manifest,rev)=>{started();await wait;return {status:'success',...sl.parse(slReport(),manifest,rev),matched:1};});
  const req={...r.rev,engines:['slither'],requestId:'busy'};
  const active=runStatic(r.cwd,req);await busy;
  const retry=await runStatic(r.cwd,req);assert.equal(retry.status,'running');
  const next=await runStatic(r.cwd,{...r.rev,engines:['aderyn']});assert.equal(next.status,'skipped');unblock();
  assert.equal((await active).status,'superseded');assert.equal((await getStaticView(r.cwd)).attempt.runId,next.runId);
  sl.run.mock.mockImplementation(async(manifest,rev)=>{await fs.appendFile(path.join(r.cwd,file),'// changed\n');return {status:'success',...sl.parse(slReport(),manifest,rev),matched:1};});
  assert.equal((await runStatic(r.cwd,{...r.rev})).status,'stale');assert.equal((await getStaticView(r.cwd)).observations.length,0);
});
test('multiple Slither detectors retain their own labels when a dependency is rejected',()=>{
  const manifest=new Map([[file,{bytes:Buffer.from(source),sha256:hash(Buffer.from(source))}]]);
  const raw=JSON.parse(slReport());const second=structuredClone(raw.results.detectors[0]);second.check='reviewed-other';
  raw.results.detectors[0].elements[0].source_mapping.filename_relative='lib/Dep.sol';raw.results.detectors.push(second);
  const got=sl.parse(JSON.stringify(raw),manifest,'fixture');
  assert.equal(got.rejected,1);assert.equal(got.observations.length,1);assert.equal(got.observations[0].title,'Slither: reviewed-other');
});
test('content drift cannot replace a refuted scanner row with a new active finding',async t=>{
  const r=await repo(t);
  let id=await artifact(r);await runStatic(r.cwd,{...r.rev,engines:['aderyn'],reportArtifactId:id});
  await store.mutateAuditState(r.cwd,state=>{state.findings.findings[0].provenance='refuted';state.findings.findings[0].refutationReason='reviewed';});
  const beforeBoard=(await readFindings(r.cwd)).findings;
  await fs.appendFile(path.join(r.cwd,file),'// a harmless unrelated change\n');
  const scope=await readScope(r.cwd),info=await computeSourceRevision(r.cwd,scope);
  r.rev.expectedSourceRevision=info.sourceRevision;r.digest=manifestDigestFor(info);
  id=await artifact(r);const b=await runStatic(r.cwd,{...r.rev,engines:['aderyn'],reportArtifactId:id});
  assert.equal(b.engines[0].created,0);assert.equal(b.engines[0].unchanged,1);
  assert.deepEqual((await readFindings(r.cwd)).findings,beforeBoard);assert.equal((await getStaticView(r.cwd)).observations.length,2);
});
test('persisted interrupted attempt is not relaunched, next reservation closes it',async t=>{
  const r=await repo(t);
  const req={...r.rev,engines:['aderyn'],requestId:'interrupted'};
  const old=await runStatic(r.cwd,req);
  await store.mutateAuditState(r.cwd,s=>{const b=s.staticAnalysis.batches[0];b.status='running';b.endedAt=null;b.committedGeneration=null;});
  assert.equal((await runStatic(r.cwd,req)).status,'running');
  const next=await runStatic(r.cwd,{...r.rev,engines:['aderyn']});assert.ok(next.runSeq>old.runSeq);
  const closed=await runStatic(r.cwd,req);assert.equal(closed.status,'superseded');assert.ok(closed.committedGeneration);
  assert.equal(closed.engines[0].status,'superseded');
});
test('receipt graph validation rejects dangling observation IDs, duplicate sequences and invalid engine state',async t=>{
  const r=await repo(t),id=await artifact(r);
  await runStatic(r.cwd,{...r.rev,engines:['aderyn'],reportArtifactId:id});
  const {validateStaticState}=require('./audit-static.cjs');
  const a=(await store.readAuditState(r.cwd)).staticAnalysis;assert.equal(validateStaticState(a),true);
  const bad=structuredClone(a);bad.batches[0].engines[0].status='verified';assert.equal(validateStaticState(bad),false);
  const missing=structuredClone(a);missing.observations=[];assert.equal(validateStaticState(missing),false);
  const dupe=structuredClone(a);dupe.batches.push(dupe.batches[0]);assert.equal(validateStaticState(dupe),false);
});
test('Aderyn rejects a declared issue missing its instances, but empty issue buckets are valid',()=>{
  const malformed=JSON.parse(report());malformed.low_issues.issues[0].instances=[];
  assert.throws(()=>ad.parseReport(JSON.stringify(malformed),'0.6.8'),/malformed/i);
  assert.deepEqual(ad.parseReport(report([]),'0.6.8'),[]);
});
test('public refutation of a namespaced scanner rule survives re-import after digest drift',async t=>{
  const r=await repo(t);
  const rule='unmapped-static-rule';
  t.mock.method(sl,'run',async(manifest,rev)=>({status:'success',...sl.parse(slReport(rule),manifest,rev),matched:1}));
  const first=await runSlitherCompat(r.cwd);assert.equal(first.created,1);
  const [finding]=(await readFindings(r.cwd)).findings;
  assert.equal(finding.vulnClass,'slither-unmapped-static-rule');
  const triage=await postLead(r.cwd,{id:finding.id,file:finding.file,line:finding.line,vulnClass:'slither:'+rule,
    provenance:'refuted',refutationReason:'Synthetic review',expectedRowVersion:finding.rowVersion});
  assert.equal(triage.finding.vulnClass,'slither-unmapped-static-rule');
  assert.equal(triage.finding.provenance,'refuted');
  await fs.appendFile(path.join(r.cwd,file),'// unrelated edit after refutation\n');
  const again=await runSlitherCompat(r.cwd);
  assert.equal(again.created,0);assert.equal(again.unchanged,1);
  assert.notEqual(first.receipt.sourceRevision,again.receipt.sourceRevision);
  assert.deepEqual((await readFindings(r.cwd)).findings,[triage.finding]);
});
test('compile boundary stages verified relative, remapped and package inputs without admitting them',async t=>{
  const r=await repo(t),scratch=await fs.mkdtemp(path.join(os.tmpdir(),'omp-audit-compile-fixture-'));
  t.after(()=>fs.rm(scratch,{recursive:true,force:true}));
  const files={
    'lib/Local.sol':'contract Local {}\n',
    'lib/alias/Alias.sol':'contract Alias {}\n',
    'node_modules/@fixture/pkg/Package.sol':'contract Package {}\n',
    'remappings.txt':'@alias/=lib/alias/\n@soldeer/=dependencies/soldeer-fixture/src/\n',
    'hardhat.config.js':'throw new Error("must remain inert");\n',
    'foundry.toml':'[profile.default]\nsolc_version = "0.8.34"\nlibs = ["dependencies"]\n',
    'dependencies/soldeer-fixture/src/Fixture.sol':'contract NestedFixture {}\n',
  };
  for(const [name,bytes] of Object.entries(files)){
    const full=path.join(r.cwd,name);await fs.mkdir(path.dirname(full),{recursive:true});await fs.writeFile(full,bytes);
  }
  await fs.appendFile(path.join(r.cwd,file),'import "../lib/Local.sol";\nimport "@alias/Alias.sol";\nimport "@fixture/pkg/Package.sol";\nimport "@soldeer/Fixture.sol";\n');
  const scope=await readScope(r.cwd),info=await computeSourceRevision(r.cwd,scope);
  const raw=JSON.parse(slReport());
  for(const dep of Object.keys(files).filter(name=>name.endsWith('.sol'))){
    const extra=structuredClone(raw.results.detectors[0]);extra.elements[0].source_mapping.filename_relative=dep;raw.results.detectors.push(extra);
  }
  t.mock.method(sl,'run',async(assessment,revision,opts)=>{
    await sl.prepareWorkspace(scratch,assessment,opts.compilation);
    const args=sl.compileArgs(file,opts.compilation);
    assert.equal(args[0],'./src/A.sol');assert.equal(args[args.indexOf('--compile-force-framework')+1],'solc');
    assert.equal(args[args.indexOf('--config-file')+1],'/src/.omp-audit-slither.json');
    assert.equal(args[args.indexOf('--solc-remaps')+1],'@soldeer/=dependencies/soldeer-fixture/src/ @alias/=lib/alias/');
    assert.equal(args[args.indexOf('--solc-args')+1],'--base-path /src --include-path /src/node_modules');
    assert.equal(await fs.readFile(path.join(scratch,'.omp-audit-slither.json'),'utf8'),'{}');
    for(const [name,bytes] of Object.entries(files)){
      if(name.endsWith('.sol'))assert.equal(await fs.readFile(path.join(scratch,name),'utf8'),bytes);
      else await assert.rejects(fs.access(path.join(scratch,name)),{code:'ENOENT'});
    }
    const out=sl.parse(JSON.stringify(raw),assessment,revision);
    return {status:'partial',...out,matched:out.observations.length};
  });
  const result=await runStatic(r.cwd,{...r.rev,expectedSourceRevision:info.sourceRevision});
  assert.equal(result.status,'partial');assert.deepEqual(result.engines[0].eligibleFiles,[file]);
  assert.equal(result.engines[0].rejected,4);assert.equal(result.engines[0].created,1);
  await fs.appendFile(path.join(r.cwd,'foundry.toml'),'# changed build input\n');
  const drift=await computeSourceRevision(r.cwd,scope);
  assert.notEqual(drift.sourceRevision,info.sourceRevision);
  assert.notEqual(manifestDigestFor(drift),manifestDigestFor(info));
  assert.throws(()=>sl.compileArgs(file,{remappings:['a/=../outside']}),/remapping/);
  assert.throws(()=>sl.compileArgs(file,{remappings:['a/=lib --allow-paths /']}),/remapping/);
});
test('an edit to a resolved package dependency invalidates an old Aderyn attestation',async t=>{
  const r=await repo(t), dep=path.join(r.cwd,'node_modules','@fixture/pkg/Dep.sol');
  await fs.mkdir(path.dirname(dep),{recursive:true});await fs.writeFile(dep,'contract Dep {}\n');
  await fs.appendFile(path.join(r.cwd,file),'import "@fixture/pkg/Dep.sol";\n');
  const scope=await readScope(r.cwd),before=await computeSourceRevision(r.cwd,scope);
  r.rev.expectedSourceRevision=before.sourceRevision;r.digest=manifestDigestFor(before);
  const id=await artifact(r);
  await fs.appendFile(dep,'// input drift\n');
  const after=await computeSourceRevision(r.cwd,scope);
  assert.notEqual(after.sourceRevision,before.sourceRevision);
  assert.notEqual(manifestDigestFor(after),r.digest);
  r.rev.expectedSourceRevision=after.sourceRevision;
  const result=await runStatic(r.cwd,{...r.rev,engines:['aderyn'],reportArtifactId:id});
  assert.equal(result.status,'stale');assert.equal(result.observationIds.length,0);
  assert.match(result.engines[0].error,/Report inputs differ/);
});

test('host opt-in scans the sealed copy, reports version and revisions, and never falls back', async t=>{
  const r=await repo(t),slither=path.join(r.cwd,'fake-slither'),compiler=path.join(r.cwd,'fake-solc');
  const stub=(body)=>fs.writeFile(slither,'#!'+process.execPath+'\n'+body,{mode:0o700});
  await fs.writeFile(compiler,'#!/bin/sh\nexit 0\n',{mode:0o700});
  const checks='if(process.argv[2]==="--version"){console.log("0.11.6");process.exit(0)}\n'+
    'const f=require("node:fs"); const a=process.argv.slice(2);const value=k=>a[a.indexOf(k)+1];\n'+
    'if(process.cwd()==='+JSON.stringify(r.cwd)+'|| !f.existsSync(a[0]) || process.env.HOME!==process.cwd() || process.env.OMP_HOST_TEST_SECRET || '+
    'value("--solc")!=='+JSON.stringify(compiler)+' || value("--compile-force-framework")!=="solc" || '+
    'value("--solc-args")!=="--base-path ." || !a.includes("--fail-none") || f.readFileSync(value("--config-file"),"utf8")!=="{}")process.exit(71);\n';
  const writeReport=raw=>'f.writeFileSync(value("--json"),'+JSON.stringify(raw)+');\n';
  const hostReport=JSON.parse(slReport());
  hostReport.results.detectors.push({id:'outside-1',check:'outside-scope',impact:'Low',confidence:'High',elements:[
    {source_mapping:{filename_relative:'lib/Outside.sol',lines:[1],start:0,length:1}}]});
  await stub(checks+writeReport(JSON.stringify(hostReport)));
  t.mock.method(sl,'localConfig',()=>({mode:'host-local',origin:'host-local',pin:null,binary:slither,compiler}));
  t.after(()=>t.mock.restoreAll());
  process.env.OMP_HOST_TEST_SECRET='must-not-leak';
  t.after(()=>{delete process.env.OMP_HOST_TEST_SECRET;});
  const batch=await runStatic(r.cwd,{...r.rev,requestId:'host-scan'});
  const e=batch.engines[0];
  assert.equal(e.status,'success');assert.equal(e.origin,'host-local');assert.equal(e.mode,'host-local');
  assert.equal(e.toolVersion,'0.11.6');assert.equal(e.exitCode,0);assert.equal(e.coverage,'complete');
  assert.deepEqual(e.eligibleFiles,[file]);assert.deepEqual(e.checkedFiles,[file]);assert.equal(e.rejected,1);assert.equal(e.created,1);
  assert.equal(e.scopeRevision,r.rev.expectedScopeRevision);assert.equal(e.sourceRevision,r.rev.expectedSourceRevision);
  const legacy=await require('./audit-recon.cjs').readSlitherReceipt(r.cwd);
  assert.equal(legacy.receipt.origin,'host-local');assert.equal(legacy.receipt.coverage,'complete');
  assert.deepEqual(legacy.receipt.checkedFiles,[file]);
  await stub(checks+writeReport(slReport())+'process.exitCode=255;\n');
  const partial=await runSlitherCompat(r.cwd);
  assert.equal(partial.status,'partial');assert.equal(partial.receipt.exitCode,255);
  assert.equal(partial.receipt.coverage,'partial');assert.deepEqual(partial.receipt.checkedFiles,[file]);
  assert.equal(partial.created,0);assert.equal(partial.unchanged,1);
  await stub(checks+writeReport(JSON.stringify({success:true,error:null,results:{}})));
  const clean=await runSlitherCompat(r.cwd);assert.equal(clean.status,'success');assert.equal(clean.receipt.totalDetectors,0);
  assert.equal(clean.receipt.coverage,'complete');assert.deepEqual(clean.receipt.checkedFiles,[file]);
  const rawError="\\x1b[31mParserError: Source dependency.sol not found at '/home/example/private key' https://example.invalid/a token=fake-secret\\x1b[0m";
  await stub(checks+'console.log("not a report");console.error("private source excerpt");console.error("'+rawError+'");process.exitCode=1;\n');
  const failed=await runSlitherCompat(r.cwd);assert.equal(failed.status,'failed');assert.equal(failed.receipt.exitCode,1);
  assert.match(failed.receipt.error,/ParserError: Source dependency\.sol not found/);
  assert.doesNotMatch(failed.receipt.error,/\x1b|home\/example|private key|example\.invalid|fake-secret|private source excerpt/);
  const persisted=(await getStaticView(r.cwd)).attempt.engines[0];
  assert.deepEqual(persisted.diagnostics,[{file,message:'ParserError: Source dependency.sol not found at [path] [url] [redacted]'}]);
  await stub(checks+'f.writeFileSync(value("--json"),Buffer.alloc(9*1024*1024));\n');
  const oversized=await runSlitherCompat(r.cwd);assert.equal(oversized.status,'failed');assert.equal(oversized.created,0);
  sl.localConfig.mock.mockImplementation(()=>({mode:'host-local',origin:'host-local',pin:null,binary:slither+'-missing',compiler}));
  const skipped=await runSlitherCompat(r.cwd);assert.equal(skipped.status,'skipped');assert.match(skipped.error,/executable local file/);
  sl.localConfig.mock.mockImplementation(()=>({mode:'host-local',origin:'host-local',pin:null,binary:slither,compiler}));
  const started=path.join(r.cwd,'scanner-started');
  await stub(checks+'f.writeFileSync('+JSON.stringify(started)+',"started");setTimeout(()=>{},10000);');
  const group=require('./audit-ui-state.cjs').createStaticRunGroup();
  const active=group.run(signal=>runStatic(r.cwd,{...r.rev,requestId:'host-cancel'},{signal}));
  const deadline=Date.now()+4000;
  while(true){
    try {await fs.access(started);break;}catch{
      if(Date.now()>deadline){await group.abort();assert.fail('host scanner did not start');}
      await new Promise(resolve=>setTimeout(resolve,15));
    }
  }
  await group.abort();
  const cancelled=await active;
  assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.engines[0].origin,'host-local');
  assert.deepEqual(cancelled.observationIds,[]);

  sl.localConfig.mock.mockImplementation(()=>({mode:'confined-local',origin:'local-oci-image',pin:null,binary:slither,compiler}));
  const disabled=await runSlitherCompat(r.cwd);assert.equal(disabled.status,'skipped');assert.match(disabled.error,/No host fallback/);
  assert.equal(disabled.receipt.origin,'local-oci-image');
});
test('host Slither uses explicit configuration only, and binds absolute paths to its sealed root',()=>{
  assert.equal(sl.localConfig({OMP_AUDIT_SLITHER_HOST:'true',OMP_AUDIT_SLITHER_BIN:'/tmp/no'}).mode,'confined-local');
  assert.equal(sl.localConfig({OMP_AUDIT_SLITHER_HOST:'1'}).mode,'host-local');
  const manifest=new Map([[file,{bytes:Buffer.from(source),sha256:hash(Buffer.from(source))}]]);
  const raw=JSON.parse(slReport()), mapping=raw.results.detectors[0].elements[0].source_mapping;
  delete mapping.filename_relative;
  mapping.filename_absolute='/tmp/sealed run/'+file;
  assert.equal(sl.parse(JSON.stringify(raw),manifest,'revision','/tmp/sealed run').observations[0].file,file);
  assert.equal(sl.parse(JSON.stringify(raw),manifest,'revision','/tmp/different run').rejected,1);
});


test('installed host Slither scans a sealed Foundry/Soldeer fixture and preserves an actual compiler diagnostic', {
  skip:process.env.OMP_AUDIT_TEST_REAL_SLITHER!=='1',
},async t=>{
  const r=await repo(t);
  await fs.mkdir(path.join(r.cwd,'dependencies/soldeer-fixture/src'),{recursive:true});
  await fs.writeFile(path.join(r.cwd,'dependencies/soldeer-fixture/src/Base.sol'),'pragma solidity ^0.8.0;\ncontract Base {}\n');
  await fs.writeFile(path.join(r.cwd,'foundry.toml'),'[profile.default]\nsolc_version = "999.0.0"\nlibs = ["dependencies"]\nffi = true\n');
  await fs.writeFile(path.join(r.cwd,'remappings.txt'),'@soldeer/=dependencies/soldeer-fixture/src/\n');
  await fs.writeFile(path.join(r.cwd,file),'pragma solidity ^0.8.0;\nimport "@soldeer/Base.sol";\ncontract bad_naming is Base {}\n');
  const full=await runSlitherCompat(r.cwd);
  assert.equal(full.receipt.origin,'host-local');
  assert.ok(full.ok,full.error);assert.ok(full.created>=1);
  await fs.appendFile(path.join(r.cwd,file),'contract Invalid { uint256 x = "invalid-uint"; }\n');
  const failed=await runSlitherCompat(r.cwd);
  assert.equal(failed.status,'failed');
  assert.match(failed.receipt.error,/TypeError|not implicitly convertible/i);
  assert.doesNotMatch(failed.receipt.error,/omp-audit-sources-|contract Invalid|Traceback/);
});

