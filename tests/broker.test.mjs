import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {Vault} from '../services/auth-broker/vault.mjs';
import {validateResponseRequest} from '../services/auth-broker/policy.mjs';

const request=()=>({model:'test-model',store:false,stream:true,input:[{role:'user',content:'test fixture'}],tools:[{type:'namespace',name:'functions',tools:[{type:'function',name:'exec_command',parameters:{}}]}]});
test('wire privacy allowlist accepts local tool only and removes SIWC unsupported fields',()=>{
  const r=request();r.temperature=0.2;r.user='forbidden';const result=validateResponseRequest(r);
  assert.deepEqual(result.toolNames,['exec_command','web_search']);assert.equal(result.body.temperature,undefined);assert.equal(result.body.user,undefined);
});
test('wire privacy rejects remote, hosted, unknown and historical tools',()=>{
  for(const tool of [{type:'mcp',server_url:'https://example.test'},{type:'function',name:'gmail_search'},{type:'namespace',name:'mcp',tools:[]}]){const r=request();r.tools=[tool];assert.throws(()=>validateResponseRequest(r));}
  const r=request();r.input.push({type:'function_call',name:'mcp_gmail',arguments:'{}'});assert.throws(()=>validateResponseRequest(r));
  const s=request();s.input.push({type:'additional_tools',tools:[{type:'computer_use_preview'}]});assert.throws(()=>validateResponseRequest(s));
});
test('wire policy rejects storage, unstreamed calls and system message input',()=>{
  for(const change of [{store:true},{stream:false},{input:'string'},{input:[{role:'system',content:'injected'}]}])assert.throws(()=>validateResponseRequest({...request(),...change}));
});
test('wire policy rejects recognized GitHub credentials and private-key headers without disclosing matches',()=>{
  const fixtures=[...['ghp_','gho_','ghu_','ghs_','ghr_','github_pat_'].map(prefix=>prefix+'TESTONLYNOTAREALSECRET0123456789'),...['PRIVATE KEY','RSA PRIVATE KEY','OPENSSH PRIVATE KEY','ENCRYPTED PRIVATE KEY'].map(type=>'-----BEGIN '+type+'-----')];
  for(const fixture of fixtures){const r=request();r.input.push({type:'function_call_output',call_id:'fixture-call',output:fixture});assert.throws(()=>validateResponseRequest(r),err=>err.message.includes('Privacy policy violation')&&!err.message.includes(fixture));}
  const safe=request();safe.input.push({type:'function_call_output',call_id:'fixture-call',output:'gh auth status: connected; token omitted'});assert.doesNotThrow(()=>validateResponseRequest(safe));
});
test('vault encrypts atomically, preserves rotated pair, and rejects tampering',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-vault-test-'));const key=path.join(dir,'key');await fs.writeFile(key,randomBytes(32),{mode:0o600});
  try{const v=new Vault(path.join(dir,'vault'),key);await v.init();const first={access_token:'test-only-first-access',refresh_token:'test-only-first-refresh'};await v.save(first);
    const ciphertext=await fs.readFile(path.join(dir,'vault/oauth-record'),'utf8');assert.equal(ciphertext.includes(first.access_token),false);assert.deepEqual(await v.load(),first);assert.equal((await fs.stat(path.join(dir,'vault/oauth-record'))).mode&0o077,0);
    let active=0,max=0;await Promise.all([1,2].map(n=>v.withLock(async()=>{max=Math.max(max,++active);await new Promise(r=>setTimeout(r,30));await v.save({access_token:`test-access-${n}`,refresh_token:`test-refresh-${n}`});active--;})));assert.equal(max,1);const last=await v.load();assert.equal(last.access_token.split('-').at(-1),last.refresh_token.split('-').at(-1));
    const blob=JSON.parse(await fs.readFile(path.join(dir,'vault/oauth-record'),'utf8'));blob.tag=randomBytes(16).toString('base64');await fs.writeFile(path.join(dir,'vault/oauth-record'),JSON.stringify(blob));await assert.rejects(()=>v.load());
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('wire policy rejects automatic skill catalogs in privileged instructions, preserving user code',()=>{
  for(const patch of [
    {instructions:'<skills_instructions>unrequested catalog</skills_instructions>'},
    {input:[{role:'developer',content:[{type:'input_text',text:'<skills_instructions>unrequested catalog</skills_instructions>'}]}]}
  ]) assert.throws(()=>validateResponseRequest({...request(),...patch}),/automatic skills instructions/);
  const user=request();user.input=[{role:'user',content:'My source code contains <skills_instructions> as a literal.'}];
  assert.doesNotThrow(()=>validateResponseRequest(user));
});

test('wire policy accepts Code Mode, namespaced agents and hosted web search but no connector escape',()=>{
 const r=request();r.tools=[{type:'namespace',name:'functions',tools:[{type:'custom',name:'exec'}]},{type:'namespace',name:'collaboration',tools:[{type:'function',name:'spawn_agent'}]},{type:'web_search'}];
 r.input.push({type:'function_call',name:'collaboration.spawn_agent'},{type:'web_search_call',status:'completed'});
 assert.deepEqual(validateResponseRequest(r).toolNames,['collaboration.spawn_agent','exec','web_search']);
 for(const name of ['gmail.read','collaboration.gmail','functions.spawn_agent']){const q=request();q.input.push({type:'function_call',name});assert.throws(()=>validateResponseRequest(q));}
});
