'use strict';
// Explicit opt-in; the caller supplies a trusted installed OMP executable.
// Only synthetic bytes and synthetic process-local auth, never a real mic/account.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { createServer } = require('node:http');
const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('OMP 19.6.1 resolves custom Fish STT and posts to a disposable loopback receiver',
  { skip: !path.isAbsolute(omp || '') && 'Set OMP_DESKTOP_TEST_CLI to an absolute trusted OMP 19.6.1 binary.', timeout: 40000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(),'omp-dictation-loop-'));
    const home=path.join(root,'home'), agent=path.join(home,'.omp','agent');
    const env = { HOME:home, PATH:'/usr/bin:/bin', USERPROFILE:home, CI:'1', OMP_SKIP_SETUP:'1',
      OMP_AUTH_ENCRYPT:'0', OMP_OFFLINE:'1', OPENROUTER_API_KEY:'fixture-key-never-use', PI_NO_TITLE:'1' };
    for (const key of ['XDG_CACHE_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_RUNTIME_DIR','TMPDIR']) {
      env[key] = path.join(root,key); await fs.mkdir(env[key],{mode:0o700});
    }
    await fs.mkdir(agent,{recursive:true});
    t.after(() => fs.rm(root,{recursive:true,force:true}));
    const version=execFileSync(omp,['--version'],{cwd:root,env,timeout:5000,encoding:'utf8'});
    if (!/(?:^|\D)19\.6\.1(?:\D|$)/.test(version)) { t.skip('Requires OMP 19.6.1.'); return; }
    const fish='fish-audio/transcribe-2-pro:free'; let requestOk=false, count=0;
    const server=createServer(async(req,res)=>{
      if (req.method !== 'POST' || req.url !== '/api/v1/audio/transcriptions') {
        res.writeHead(404).end();
        return;
      }
      try {
        count++;
        assert.equal(req.headers.authorization,'Bearer fixture-key-never-use');
        const bufs=[];let n=0;
        for await(const b of req){n+=b.length;assert.ok(n<=64*1024);bufs.push(b);}
        const form=await new Response(Buffer.concat(bufs),{headers:{'content-type':req.headers['content-type']}}).formData();
        assert.equal(form.get('model'),fish); assert.equal(form.get('response_format'),'json');
        assert.equal(form.get('file').type,'audio/wav'); assert.equal(form.get('file').size,46);
        requestOk=true;res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({text:'synthetic reply'}));
      } catch { res.writeHead(400).end(); }
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    const baseUrl='http://127.0.0.1:'+server.address().port+'/api/v1';
    const config={providers:{openrouter:{baseUrl,auth:'oauth',models:[{id:fish,name:'Fish test',api:'openai-transcriptions',kind:'stt',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}}};
    await fs.writeFile(path.join(agent,'models.yml'),JSON.stringify(config));
    await fs.writeFile(path.join(agent,'config.yml'),'stt:\n  enabled: true\nmodelRoles:\n  dictation: openrouter/'+fish+'\n');
    const ext=path.join(root,'synthetic.mjs');
    await fs.writeFile(ext,`import fs from 'node:fs';
      import { transcribeAudio } from '@oh-my-pi/pi-ai/transcription';
      import { roleCandidatePool } from '@oh-my-pi/pi-coding-agent/config/model-roles';
      import { resolveRoleChain } from '@oh-my-pi/pi-coding-agent/config/model-resolver';
      export default function(api) {
        api.on('session_start', async (_, ctx) => {
          let result='failed';
          try {
            const registry=ctx.modelRegistry, settings=ctx.settings || api.pi.settings;
            const selected=resolveRoleChain('dictation',settings,roleCandidatePool('dictation',settings,registry))[0]?.model;
            if (!selected || selected.provider!=='openrouter' || selected.id!==${JSON.stringify(fish)} || selected.baseUrl!==${JSON.stringify(baseUrl)} || selected.api!=='openai-transcriptions') throw Error();
            const wav=Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000','hex');
            const reply=await transcribeAudio(selected,{audio:wav,mimeType:'audio/wav',fileName:'fixture.wav',responseFormat:'json'},{
              apiKey:registry.resolver(selected),fetch:(url,init)=>{
                if(String(url)!==${JSON.stringify(baseUrl+'/audio/transcriptions')}) throw Error();
                return fetch(url,{...init,redirect:'error'});
              }});
            result=reply.text==='synthetic reply'?'ok':'mismatch';
          } catch {}
          fs.writeSync(3,result+'\\n');
        });
      }`);
    const child=spawn(omp,['--no-session','--offline','--mode','rpc','--no-ui','--no-prewalk','--no-skills','--no-rules','--no-context-files','--no-lsp','--trusted-extension',ext],{cwd:root,env,stdio:['pipe','ignore','ignore','pipe']});
    const closed=once(child,'close');
    const timer=setTimeout(()=>child.kill('SIGKILL'),25000);
    try {
      const result=await Promise.race([once(child.stdio[3],'data').then(([b])=>String(b).trim()),closed.then(()=> 'closed')]);
      assert.equal(result,'ok'); assert.ok(requestOk); assert.equal(count,1);
    } finally {clearTimeout(timer);child.stdin.end();if(child.exitCode===null) child.kill();await closed;}
  });
