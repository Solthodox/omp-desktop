'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { dictationProviders, FISH_SETUP } = require('./dictation-provider.cjs');
const fish = { provider:'openrouter', id:'fish-audio/transcribe-2-pro:free', kind:'stt', api:'openai-transcriptions', baseUrl:'https://openrouter.ai/api/v1' };
const local = { provider:'local', id:'whisper-tiny', kind:'stt', api:'local-inference' };
test('a catalog entry is not proof of a working or authenticated endpoint', async () => {
  const p = await dictationProviders({ all:[fish] });
  assert.equal(p.choices[0].state,'not-eligible'); assert.equal(p.choices[0].selectable,false);
  assert.equal(p.codex.model,'omp-codex-dictation/codex-dictation');
  assert.match(p.codex.message,/experimental/i);
  const ready = await dictationProviders({ all:[{...fish, headers:{Authorization:'sentinel'}}], available:[fish] });
  assert.equal(ready.choices[0].state,'credential-configured');
  assert.doesNotMatch(JSON.stringify(ready),/sentinel/);
});
test('mislabeled task, runner or endpoint cannot impersonate the native or free provider', async () => {
  for (const wrong of [{...fish,api:'openai-completions'},{...fish,kind:'chat'},{...fish,baseUrl:'https://elsewhere.example/v1'},{...local,api:'openai-transcriptions'},{provider:'omp-codex-dictation',id:'codex-dictation',kind:'stt',api:'openai-transcriptions',baseUrl:'https://elsewhere.example/v1'}]) {
    const p = await dictationProviders({ all:[wrong], available:[wrong] });
    assert.equal(p.choices.length,1); assert.equal(p.choices[0].state,'not-listed');
  }
});
test('model cache is independent of eligibility; no autodownload or secrets', async () => {
  for (const [result,state] of [[true,'cached'],[false,'not-downloaded'],[undefined,'cache-unknown']]) {
    const p = await dictationProviders({ all:[local,local], available:[local], cache:async id => { assert.equal(id,local.id); return result; } });
    assert.equal(p.choices.filter(c=>c.provider==='local').length,1);
    assert.equal(p.choices.find(c=>c.provider==='local').state,state);
  }
  const p = await dictationProviders({all:[local],available:[local],cache:()=>{throw Error('private-path');}});
  assert.equal(p.choices.find(c=>c.provider==='local').state,'cache-unknown');
  assert.ok(!JSON.stringify(p).includes('private-path'));
});
test('cold registry is never treated as the target and advice does not overwrite models.yml', async () => {
  const p = await dictationProviders({ all:[fish], available:[fish], active:false });
  assert.equal(p.choices[0].state,'needs-writer'); assert.equal(p.choices[0].selectable,false);
  assert.match(FISH_SETUP,/merge this entry/); assert.match(FISH_SETUP,/api: openai-transcriptions/);
});

test('Codex bridge model is allowed only on the fixed loopback provider/id/API', async () => {
  const codex={provider:'omp-codex-dictation',id:'codex-dictation',kind:'stt',api:'openai-transcriptions',baseUrl:'http://127.0.0.1:45678/v1'};
  const p=await dictationProviders({all:[codex],available:[codex]});
  const c=p.choices.find(x=>x.provider==='omp-codex-dictation');
  assert.ok(c); assert.equal(c.selectable,true); assert.equal(c.state,'credential-configured');
});
