'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {spawn}=require('node:child_process');
const {createCodexSource,digest,validateSet}=require('./codex-source.cjs');
const {createPluginsHost}=require('./plugins-host.cjs');
const revision='a'.repeat(40), raw='https://raw.githubusercontent.com/openai/plugins/'+revision+'/';
const doc='---\nname: fixture-skill\ndescription: A synthetic adoption test skill.\n---\nNothing is executed.\n';
function fixture() {
  const entry=id=>({name:id,category:'Tools',source:{source:'local',path:'./plugins/'+id},policy:{installation:'AVAILABLE'}});
  const manifest={name:'openai-curated',plugins:[entry('demo'),entry('private-app'),entry('../escape'),{...entry('hidden'),policy:{installation:'NOT_AVAILABLE'}}]};
  const content={
    '.agents/plugins/marketplace.json':Buffer.from(JSON.stringify(manifest)),
    'plugins/demo/LICENSE':Buffer.from('MIT License\nCopyright Test Fixture\n'),
    'plugins/demo/skills/fixture-skill/SKILL.md':Buffer.from(doc),
  };
  const fixturePin={revision,catalogBlob:digest(content['.agents/plugins/marketplace.json']),surfaces:{demo:['Skills','MCP servers'],'private-app':['Codex apps']},recipes:{
    demo:Object.fromEntries(Object.entries(content).filter(([k])=>k.startsWith('plugins/demo/')).map(([k,b])=>[k.slice(13),digest(b)]))
  }};
  let calls=[];
  return {content,calls,fixturePin,source:createCodexSource({fixturePin,fetchBytes:async url=>{
    assert.ok(url.startsWith(raw)); const p=url.slice(raw.length);calls.push(p);
    assert.ok(Object.hasOwn(content,p));return content[p];
  }})};
}
test('pinned catalog is bounded and restrictive; support is per reviewed subset, not per upstream brand',async()=>{
  const f=fixture(), c=await f.source.catalog();
  assert.deepEqual(c.plugins.map(p=>[p.id,p.supported]),[['demo',true],['private-app',false]]);
  assert.equal((await f.source.inspect('private-app',c)).portable,false);assert.equal(f.calls.length,1);
  await assert.rejects(f.source.inspect('../escape',c));const plan=await f.source.inspect('demo',c);
  assert.ok(validateSet(plan));assert.equal(plan.files.length,2);
  f.content['plugins/demo/skills/fixture-skill/SKILL.md']=Buffer.from('changed');await assert.rejects(f.source.inspect('demo',c));
  f.content['.agents/plugins/marketplace.json']=Buffer.from('{}');await assert.rejects(f.source.catalog());
  for(const bad of ['skills/a/../../escape.md','skills/a/scripts/run.js','skills/a/agents/openai.yaml','.mcp.json','LICENSE\0','/skills/a/SKILL.md'])
    assert.equal(validateSet({files:[...plan.files,{path:bad,text:'bad'}]}),false);
});
test('install binds explicit preview to current entry, scope, revision, approved bytes and native confirmation',async()=>{
  const src=fixture().source;let token='one',choice=false,calls=[];
  const scope=()=>({token,home:'/fake-home',cwd:'/fake-project'});
  const host=createPluginsHost({resolveScope:async()=>scope(),confirm:async details=>{assert.equal(details.action,'codex');assert.ok(details.files.includes('LICENSE'));return choice;},codexSource:src,
    run:async(s,a,p)=>{calls.push([a,p]);return {status:'saved'};}});
  const input={id:'demo',scope:'project'},ins={...input,revision};
  await host.codexCatalog({});assert.equal((await host.codexInstall({},ins)).status,'stale');
  for(const change of [{id:'private-app'},{scope:'user'},{revision:'b'.repeat(40)}]){
    await host.codexPreview({},input);assert.equal((await host.codexInstall({},{...ins,...change})).status,'stale');
  }
  await host.codexPreview({},input);token='two';assert.equal((await host.codexInstall({},ins)).status,'stale');
  await host.codexCatalog({});await host.codexPreview({},input);assert.equal((await host.codexInstall({},ins)).status,'cancelled');assert.equal(calls.length,0);
  await host.codexPreview({},input);choice=true;assert.equal((await host.codexInstall({},ins)).status,'saved');
  assert.equal(calls.length,1);assert.equal(calls[0][0],'codex-install');assert.equal(calls[0][1].files[1].text,doc);
  assert.equal((await host.codexInstall({},ins)).status,'stale');
});
async function checkNativeSkills(cli,scope,root) {
  const opts={cwd:scope.cwd,env:{HOME:scope.home,PATH:process.env.PATH,PI_CONFIG_DIR:'.omp',PI_CODING_AGENT_DIR:scope.agentDir,
    XDG_CONFIG_HOME:path.join(root,'config'),XDG_CACHE_HOME:path.join(root,'cache'),XDG_DATA_HOME:path.join(root,'data'),
    XDG_STATE_HOME:path.join(root,'state'),OMP_PROFILE:'default',PI_PROFILE:'default',OMP_OFFLINE:'1',OMP_SKIP_SETUP:'1',
    OMP_AUTH_ENCRYPT:'0',NO_COLOR:'1'},stdio:['pipe','pipe','pipe']};
  return new Promise((resolve,reject)=>{
    const p=spawn(cli,['--cwd',scope.cwd,'--mode','rpc','--no-session','--no-ui','--offline','--no-prewalk','--no-lsp'],opts);
    let data='',err='',done=false;p.stderr.on('data',b=>{err=(err+b).slice(-1500);});const end=(fn,v)=>{if(done)return;done=true;clearTimeout(timer);p.kill('SIGTERM');fn(v);};
    const timer=setTimeout(()=>end(reject,Error('OMP discovery timeout')),45000);
    p.on('error',e=>end(reject,e));p.on('exit',code=>end(reject,Error('Isolated OMP exited before discovery ('+code+'): '+err+' '+data.slice(-300))));p.stdin.on('error',()=>{});
    p.stdout.on('data',b=>{data+=b.toString();if(data.length>4*1024*1024)return end(reject,Error('Discovery too large'));
      let i;while((i=data.indexOf('\n'))!==-1){const line=data.slice(0,i);data=data.slice(i+1);let obj;
        try{obj=JSON.parse(line);}catch{continue;}if(obj.type==='response'&&obj.id==='fixture-list')
          end(resolve,obj.data?.commands||[]);}
    });
    p.stdin.write(JSON.stringify({id:'fixture-list',type:'get_available_commands'})+'\n');
  });
}
const cli=process.env.OMP_DESKTOP_TEST_CLI;
test('installed OMP: synthetic adoption is discoverable after restart, project only, no permanent marketplace', {
  skip:!cli||process.env.OMP_DESKTOP_UI_TEST!=='1'||process.platform!=='linux',timeout:180000
},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'omp-codex-adopt-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const home=path.join(root,'home'),agentDir=path.join(home,'.omp','agent'),cwd=path.join(root,'project');
  for(const p of [agentDir,path.join(cwd,'.omp')])await fs.mkdir(p,{recursive:true});
  const scope={token:'fixture',cwd,home,agentDir,executable:path.resolve(cli),profile:{mode:'default'},env:{PI_CODING_AGENT_DIR:agentDir,OMP_PROFILE:'default',PI_PROFILE:'default'}};
  const packaged=process.env.OMP_DESKTOP_TEST_BINARY;
  const helper=packaged?path.join(path.dirname(packaged),'resources','app.asar.unpacked','desktop','features','plugins','plugins-bridge.mjs'):path.join(__dirname,'plugins-bridge.mjs');
  const host=createPluginsHost({resolveScope:async()=>scope,codexSource:fixture().source,helper,confirm:async()=>true});
  const input={id:'demo',scope:'project'};await host.codexCatalog({});assert.equal((await host.codexPreview({},input)).portable,true);
  assert.deepEqual(await host.codexInstall({},{...input,revision}),{status:'saved'});
  const inv=await host.inventory({});assert.deepEqual(inv.marketplaces,[]);assert.ok(inv.installed.some(p=>p.id==='codex-demo@openai-portable'&&p.scope==='project'));
  assert.ok(!inv.installed.some(p=>p.scope==='user'));
  const fixtureDir=require('../../test/helpers/model-fixture.cjs').writeModelFixture(root,9);
  for(const file of ['models.yml','config.yml'])await fs.copyFile(path.join(fixtureDir,file),path.join(agentDir,file));
  const commands=await checkNativeSkills(cli,scope,root);
  assert.ok(commands.some(x=>x.source==='skill'&&x.name.endsWith('fixture-skill')),JSON.stringify(commands.filter(x=>x.source==='skill').map(x=>x.name)));
  await host.codexPreview({},input);assert.equal((await host.codexInstall({},{...input,revision})).status,'already-installed');
});

const pin=require('./codex-portable-pin.json'), {hash}=require('./plugin-projection.cjs');
test('a vendor plan is bound to the pinned declaration; unpinned external listings remain browse-only',async()=>{
  const entry=(name,source)=>({name,source,policy:{installation:'AVAILABLE'}});
  const cat=Buffer.from(JSON.stringify({name:'openai-curated',plugins:[
    entry('notion',{source:'local',path:'./plugins/notion'}),entry('qodo',{source:'git-subdir',url:'https://example.invalid/repo.git'})]}));
  const declaration=Buffer.from(JSON.stringify({mcpServers:{notion:{url:pin.connections.notion.url,type:'http',oauth_resource:'not imported'}}}));
  const testPin={...pin,catalogBlob:digest(cat),connections:{notion:{...pin.connections.notion,blob:digest(declaration)}}};
  let mcp=declaration, paths=[];
  const source=createCodexSource({fixturePin:testPin,fetchBytes:async url=>{
    paths.push(new URL(url).pathname);return url.endsWith('marketplace.json')?cat:mcp;
  }});
  const catalog=await source.catalog();assert.deepEqual(catalog.plugins.map(x=>x.supported),[true,false]);
  assert.equal((await source.inspect('qodo',catalog)).compatibility,'External source');assert.equal(paths.length,1);
  const plan=await source.inspect('notion',catalog);
  assert.equal(plan.kind,'public-mcp');assert.equal(plan.endpoint,pin.connections.notion.url);assert.deepEqual(plan.files,[]);
  assert.equal(Object.hasOwn(plan,'oauth_resource'),false);
  mcp=Buffer.from('{}');await assert.rejects(source.inspect('notion',catalog));
  for(const unsafe of [{command:'helper'},{headers:{Authorization:'secret'}},{url:'https://example.invalid'}]){
    mcp=Buffer.from(JSON.stringify({mcpServers:{notion:{url:plan.endpoint,...unsafe}}}));
    testPin.connections.notion.blob=digest(mcp);
    await assert.rejects(source.inspect('notion',catalog));
  }
});
test('skill licensing: allow known scoped notices only with their own complete skill sets',()=>{
  const entry=path=>({path,text:'licensed test'}), valid=['skills/first/SKILL.md','skills/first/LICENSE.txt'];
  assert.ok(validateSet({files:valid.map(entry)}));
  for(const extra of ['skills/second/SKILL.md','skills/second/LICENSE.txt','skills/first/LICENSE.js']){
    assert.equal(validateSet({files:[...valid,extra].map(entry)}),false);
  }
  for(const [id,files] of Object.entries(pin.recipes))assert.ok(validateSet({files:Object.keys(files).map(entry)}),id);
});
test('vendor additions require the exact host-owned endpoint, current scope and native approval',async()=>{
  const id='higgsfield', endpoint=pin.connections[id].url;let allowed=false,token='1',writes=0;
  const host=createPluginsHost({resolveScope:async()=>({token,cwd:'/fixture/project',home:'/fixture/home'}),
    confirm:async d=>{assert.equal(d.action,'codex-mcp');assert.equal(d.endpoint,endpoint);return allowed;},
    codexSource:{catalog:async()=>({revision:pin.revision,plugins:[{id}]}),inspect:async()=>({id,revision:pin.revision,kind:'public-mcp',
      authNote:pin.connections[id].note,endpoint,files:[],portable:false})},
    run:async(_,action,p)=>{assert.equal(action,'codex-install');assert.equal(p.endpoint,endpoint);assert.equal(p.kind,'public-mcp');writes++;return {status:'saved'};}});
  const input={id,scope:'project',revision:pin.revision};
  await host.codexCatalog({});await host.codexPreview({},input);
  assert.equal((await host.codexInstall({},input)).status,'cancelled');assert.equal(writes,0);
  await host.codexPreview({},input);token='2';allowed=true;assert.equal((await host.codexInstall({},input)).status,'stale');assert.equal(writes,0);
  await host.codexCatalog({});await host.codexPreview({},input);
  assert.equal((await host.codexInstall({},{...input,endpoint:'https://other.invalid'})).status,'saved');assert.equal(writes,1);
});
test('installed OMP: vendor adapter yields a disabled, independently activatable native definition in one project', {
  skip:!cli||process.env.OMP_DESKTOP_UI_TEST!=='1'||process.platform!=='linux',timeout:120000
},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'omp-disabled-mcp-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const home=path.join(root,'home'),agentDir=path.join(home,'.omp','agent'),cwd=path.join(root,'project');
  for(const dir of [agentDir,path.join(cwd,'.omp')])await fs.mkdir(dir,{recursive:true});
  const scope={token:'local',cwd,home,agentDir,executable:path.resolve(cli),profile:{mode:'default'},env:{PI_CODING_AGENT_DIR:agentDir,OMP_PROFILE:'default',PI_PROFILE:'default'}};
  const {detachedPluginOperation}=require('./plugins-host.cjs'), id='higgsfield', endpoint=pin.connections[id].url;
  const payload={id,kind:'public-mcp',endpoint,scope:'project',revision:pin.revision,files:[],fingerprint:hash([id,pin.revision,endpoint])};
  const helper=process.env.OMP_DESKTOP_TEST_BINARY?path.join(path.dirname(process.env.OMP_DESKTOP_TEST_BINARY),'resources','app.asar.unpacked','desktop','features','plugins','plugins-bridge.mjs'):path.join(__dirname,'plugins-bridge.mjs');
  const invoke=p=>detachedPluginOperation(scope,'codex-install',p,helper,async()=>true);
  assert.deepEqual(await invoke({...payload,endpoint:'https://unreviewed.invalid'}),{status:'invalid'});
  assert.deepEqual(await invoke(payload),{status:'saved'});
  assert.deepEqual(await invoke(payload),{status:'already-installed'});
  const reg=JSON.parse(await fs.readFile(path.join(cwd,'.omp/plugins/installed_plugins.json'),'utf8'));
  const dump=JSON.stringify(reg);assert.match(dump,/codex-higgsfield@openai-portable/);
  const paths=(await fs.readdir(root,{recursive:true})).filter(p=>path.basename(p)==='.mcp.json');assert.ok(paths.length>0,paths.join(','));
  const configPath=path.join(root,paths[0]), cfg=JSON.parse(await fs.readFile(configPath,'utf8'));
  assert.deepEqual(cfg,{mcpServers:{vendor:{enabled:false,type:'http',url:endpoint}}});
  // Substitute only inside fixture before starting any OMP instance in the project.
  // Neither discovery nor activation below may contact an actual vendor.
  cfg.mcpServers.vendor.url='http://127.0.0.1:9/mcp';await Promise.all(paths.map(f=>fs.writeFile(path.join(root,f),JSON.stringify(cfg))));
  const probe=path.join(root,'metadata-only.mjs');
  await fs.writeFile(probe,[
    "import fs from 'node:fs';",
    "import { loadAllMCPConfigs } from '@oh-my-pi/pi-coding-agent/mcp/config';",
    "import * as dirs from '@oh-my-pi/pi-utils/dirs';",
    "export default async function(){const {scope}=JSON.parse(fs.readFileSync(3,'utf8'));",
    "const old=dirs.getAgentDir(),cwd=dirs.getProjectDir();",
    "try {dirs.setProjectDir(scope.cwd);dirs.setAgentDir(scope.agentDir);",
    "process.env.PI_CONFIG_DIR=Bun.env.PI_CONFIG_DIR=(await import('node:path')).relative(scope.bootstrapHome,(await import('node:path')).join(scope.home,'.omp'));",
    "const name='codex-higgsfield:vendor';",
    "const disabled=await loadAllMCPConfigs(scope.cwd);const active=await loadAllMCPConfigs(scope.cwd,{activate:name});",
    "fs.writeSync(4,JSON.stringify({off:!Object.values(disabled.configs).some(s=>s.url==='http://127.0.0.1:9/mcp'),url:active.configs[name]?.url,names:Object.keys(active.configs)})+'\\n');",
    "}catch(e){fs.writeSync(4,JSON.stringify({error:String(e)})+'\\n');}finally{dirs.setProjectDir(cwd);dirs.setAgentDir(old);}}"
  ].join('\n'));
  const data=await detachedPluginOperation(scope,'probe',{},probe,async()=>true);
  assert.equal(data.off,true,JSON.stringify(data));assert.equal(data.url,cfg.mcpServers.vendor.url,JSON.stringify(data));
});
