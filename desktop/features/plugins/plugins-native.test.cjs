'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const { createPluginsHost }=require('./plugins-host.cjs');
const cli=process.env.OMP_DESKTOP_TEST_CLI;

test('native OMP local catalog: browse, explicit add and typed project install, no user profile or network', {
  skip: !cli || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux',
  timeout:240000
},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'omp-plugins-native-fixture-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const home=path.join(root,'home'), agentDir=path.join(home,'.omp','agent');
  const cwd=path.join(root,'project'), catalog=path.join(root,'catalog'), pkg=path.join(catalog,'plugins','demo');
  for(const dir of [agentDir,cwd,path.join(cwd,'.omp'),path.join(catalog,'.omp-plugin'),path.join(pkg,'.omp-plugin')])
    await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(catalog,'.omp-plugin','marketplace.json'),JSON.stringify({
    name:'local-fixture',owner:{name:'Fixture'},plugins:[{name:'demo',description:'Fixture plugin',source:'./plugins/demo',version:'1.0.0'}]
  }));
  await fs.writeFile(path.join(pkg,'package.json'),JSON.stringify({name:'fixture-native-demo',version:'1.0.0',omp:{}}));
  await fs.writeFile(path.join(pkg,'.omp-plugin','plugin.json'),JSON.stringify({name:'demo',version:'1.0.0',description:'Local fixture'}));
  const scope={token:'native-fixture',executable:path.resolve(cli),cwd,home,agentDir,profile:{mode:'default'},
    env:{PI_CODING_AGENT_DIR:agentDir,OMP_PROFILE:'default',PI_PROFILE:'default'}};
  let confirm=false;
  const host=createPluginsHost({
    resolveScope:async()=>scope,confirm:async()=>confirm,helper:path.join(__dirname,'plugins-bridge.mjs')
  });
  assert.deepEqual(await host.inventory({}),{status:'ready',installed:[],marketplaces:[],truncated:false});
  assert.deepEqual(await host.mutate({},'add',{source:catalog}),{status:'cancelled'});
  assert.equal((await host.inventory({})).marketplaces.length,0);
  confirm=true;
  assert.deepEqual(await host.mutate({},'add',{source:catalog}),{status:'saved'});
  let data=await host.inventory({});
  assert.equal(data.status,'ready');
  assert.equal(data.marketplaces[0].name,'local-fixture');
  assert.equal(data.marketplaces[0].plugins[0].id,'demo@local-fixture');
  assert.equal(data.installed.length,0);
  assert.deepEqual(await host.mutate({},'install',{id:'demo@local-fixture',scope:'project'}),{status:'saved'});
  data=await host.inventory({});
  assert.equal(data.installed.some(row=>row.id==='demo@local-fixture'&&row.scope==='project'),true);
  assert.equal(data.installed.some(row=>row.id==='demo@local-fixture'&&row.scope==='user'),false);
});
