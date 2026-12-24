'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPluginsHost } = require('./plugins-host.cjs');
const { validSource, validId, projectInventory, hash } = require('./plugin-projection.cjs');

const plugin = {name:'review',source:'./review',version:'1.2.3',description:'<img onerror=oops>'};
const entry = {name:'local',sourceType:'local',sourceUri:'/private/catalog',catalogPath:'/secret/file'};
const makeData = () => projectInventory([{name:'npm-fixture',version:'2',enabled:false,manifest:{description:'plug',secrets:'PRIVATE'}}],
  [{id:'review@other',scope:'project',entries:[{version:'1',enabled:true,installPath:'/private/cache'}]},
   {id:'review@other',scope:'user',shadowedBy:'project',entries:[{version:'2'}]}],
  [{entry,plugins:[plugin]},{entry:{...entry,name:'remote',sourceUri:'https://invalid.example/private?token=PRIVATE'},plugins:[plugin]},
   {entry:{...entry,name:'broken'},error:true}]);

test('project native metadata without config, cache paths, source credentials or cross-catalog identity collision',()=>{
  const data=makeData();
  assert.equal(data.installed[0].enabled,false);
  assert.equal(data.installed[1].scope,'project');
  assert.equal(data.installed[2].shadowed,true);
  assert.equal(data.marketplaces[0].plugins[0].id,'review@local');
  assert.equal(data.marketplaces[1].plugins[0].id,'review@remote');
  assert.notEqual(data.marketplaces[0].plugins[0].fingerprint,data.marketplaces[1].plugins[0].fingerprint);
  assert.equal(data.marketplaces[2].unavailable,true);
  assert.equal(data.marketplaces[0].plugins[0].fingerprint,hash([entry.name,entry.sourceType,entry.sourceUri,plugin]));
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE|private\/cache|secret\/file|private\/catalog/);
  assert.deepEqual(projectInventory([],[],[]),{status:'ready',installed:[],marketplaces:[],truncated:false});
});

test('valid source refuses options, credentials, ambiguous ids and command shell syntax',()=>{
  for(const input of ['--force','https://user:password@host/a','https://host/a?token=bad','http://host/a','owner/repo;cmd','owner/../x','/x\n/bin/sh','//host/x','file:///etc/passwd'])
    assert.equal(validSource(input),false,input);
  for(const input of ['owner/repo','https://github.com/owner/repo','/tmp/catalog']) assert.equal(validSource(input),true);
  for(const input of ['review','@scope/pkg','name@missing@third','../x@store','name@--force']) assert.equal(validId(input),false);
  assert.equal(validId('review@local'),true);
});

function fixture({approved=true,preview={status:'ready'}}={}){
  let token='scope-a', operations=[], confirms=[];
  const host=createPluginsHost({resolveScope:async()=>({token,cwd:'/repo',home:'/home'}),
    helper:'/trusted/bridge.mjs',
    run:async(scope,action,payload,helper,current)=>{
      operations.push({action,payload,scope:scope.token});
      assert.equal(await current(),true);
      if(action==='inventory')return makeData();
      if(action==='preview')return preview;
      if(action==='install'||action==='add')return {status:'saved'};
      assert.fail('unexpected operation');
    },
    confirm:async details=>{confirms.push(details);return typeof approved==='function'?approved(()=>{token='scope-b'}):approved;}});
  return {host,operations,confirms,switchScope:()=>{token='scope-b'}};
}

test('typed native install requires exact inventory entry, scope, preview and owner confirmation',async()=>{
  const f=fixture();
  assert.deepEqual(await f.host.mutate({},'install',{id:'review@local',scope:'user'}),{status:'stale'});
  assert.equal((await f.host.inventory({})).status,'ready');
  assert.deepEqual(await f.host.mutate({},'install',{id:'review@missing',scope:'user'}),{status:'stale'});
  assert.deepEqual(await f.host.mutate({},'install',{id:'review@other',scope:'project'}),{status:'stale'});
  assert.deepEqual(await f.host.mutate({},'install',{id:'review@local',scope:'project'}),{status:'saved'});
  assert.deepEqual(f.operations.map(o=>o.action),['inventory','preview','install']);
  assert.deepEqual(f.operations[1].payload,f.operations[2].payload);
  assert.equal(f.confirms.length,1);
  assert.equal(f.confirms[0].scope,'project');
});

test('cancel, stale scope, preview refusal and invalid add cannot mutate',async()=>{
  const f=fixture({approved:false});await f.host.inventory({});
  assert.deepEqual(await f.host.mutate({},'install',{id:'review@local',scope:'user'}),{status:'cancelled'});
  assert.deepEqual(await f.host.mutate({},'add',{source:'--force'}),{status:'invalid'});
  assert.deepEqual(await f.host.mutate({},'add',{source:'owner/repo'}),{status:'cancelled'});
  assert.deepEqual(f.operations.map(o=>o.action),['inventory','preview']);
  const g=fixture({approved:change=>{change();return true;}}); await g.host.inventory({});
  assert.deepEqual(await g.host.mutate({},'install',{id:'review@local',scope:'user'}),{status:'stale'});
  assert.deepEqual(g.operations.map(o=>o.action),['inventory','preview']);
  const p=fixture({preview:{status:'stale'}});await p.host.inventory({});
  assert.deepEqual(await p.host.mutate({},'install',{id:'review@local',scope:'user'}),{status:'stale'});
  assert.equal(p.confirms.length,0);
});

test('scope-specific install receipt and add remain distinct; no auto retry or reload',async()=>{
  const f=fixture(); assert.deepEqual(await f.host.mutate({},'add',{source:'/tmp/catalog'}),{status:'saved'});
  await f.host.inventory({}); assert.deepEqual(await f.host.mutate({},'install',{id:'review@remote',scope:'project'}),{status:'saved'});
  const install=f.operations.at(-1);
  assert.deepEqual(install.payload,{id:'review@remote',scope:'project',fingerprint:makeData().marketplaces[1].plugins[0].fingerprint});
  assert.deepEqual(f.operations.map(o=>o.action),['add','inventory','preview','install']);
});

test('store details project bounded author, license, category and tags; never remote icon or author email',()=>{
  const row=projectInventory([],[],[{entry,plugins:[{...plugin,author:{name:'Alice',email:'PRIVATE'},license:'MIT',category:'Development',tags:['one',null,'two'],homepage:'https://example.org/page',icon:'https://example.org/PRIVATE'}]}]).marketplaces[0].plugins[0];
  assert.equal(row.publisher,'Alice');
  assert.equal(row.license,'MIT');
  assert.equal(row.category,'Development');
  assert.deepEqual(row.tags,['one','two']);
  assert.equal(row.homepage,'example.org/page');
  assert.doesNotMatch(JSON.stringify(row),/PRIVATE/);
});
