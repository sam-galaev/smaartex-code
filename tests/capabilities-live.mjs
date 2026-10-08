// Explicit live acceptance: creates an isolated disposable workspace. Never prints credentials.
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import WebSocket from 'ws';
const base=process.env.APP_PUBLIC_URL||'http://127.0.0.1:8080';
const fixture=await (await import('./live-account.mjs')).createAccount();
let cookie='',csrf='',workspace,socket;
async function api(url,method='GET',body){const r=await fetch(base+url,{method,headers:{origin:new URL(base).origin,cookie,'x-csrf-token':csrf,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});const d=await r.json();if(!r.ok)throw Error(`${url}: ${r.status}: ${d.error}`);if(url==='/api/auth/login'){cookie=r.headers.get('set-cookie').split(';')[0];csrf=d.csrfToken;}return d;}
const results={date:new Date().toISOString(),results:[]};
try{
 await api('/api/auth/login','POST',{username:fixture.username,password:fixture.password});
 const status=await api('/api/admin/openai/status');assert.equal(status.status,'connected');
 workspace=(await api('/api/workspaces','POST',{name:'Codex capabilities acceptance'})).workspace;
 await api(`/api/workspaces/${workspace.id}/start`,'POST',{});
 const catalog=await api(`/api/workspaces/${workspace.id}/codex/models`);assert.ok(catalog.models.length>2);
 results.models=catalog.models.map(m=>m.model);results.version=catalog.codexVersion;
 const model=process.env.LIVE_CODEX_MODEL||catalog.models.find(m=>m.isDefault)?.model||catalog.models[0].model;
 const thread=(await api(`/api/workspaces/${workspace.id}/codex/threads`,'POST',{model,title:'Capabilities verification'})).thread;
 socket=new WebSocket(base.replace(/^http/,'ws')+`/ws/workspaces/${workspace.id}/codex`,{headers:{cookie,origin:new URL(base).origin}});
 const events=[];let resolveDone,rejectDone;const done=new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject;});done.catch(()=>{});
 socket.on('message',raw=>{const e=JSON.parse(raw);events.push(e);if(e.method==='turn/completed'&&e.params.threadId===thread.codex_thread_id)resolveDone(e.params.turn);});
 socket.on('error',rejectDone);
 await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
 const marker='CAPABILITIES_'+randomUUID();
 await api(`/api/workspaces/${workspace.id}/codex/threads/${thread.id}/turn`,'POST',{requestId:randomUUID(),model,text:`Run this authorized integration test in /workspace. Use your local execution tool to write check.mjs that prints ${marker}, run it with Node, and verify it. Spawn exactly one local subagent with fork_turns="none" and the explicit message "Compute 17*19 and reply with the number only"; wait for its answer. Use the web search tool to find the official OpenAI Codex documentation and include its URL. Do not use curl as a substitute for web search. Do not use plugins or personal accounts. Final answer must include ${marker}, 323, and the URL.`});
 const timer=setTimeout(()=>rejectDone(Error('Live capability test timed out')),240000);
 let turn;try{turn=await done;}finally{clearTimeout(timer);}
 const messages=events.filter(e=>e.method==='item/agentMessage/delta').map(e=>e.params.delta||'').join('');
 const types=[...new Set(events.flatMap(e=>e.params?.item?.type?[e.params.item.type]:[]))];
 results.turn={status:turn.status,error:turn.error||null,itemTypes:types};
 if(turn.status!=='completed')throw Error('Model turn failed: '+JSON.stringify(turn.error));
 assert.ok(messages.includes(marker));assert.ok(messages.includes('323'));
 const file=await api(`/api/workspaces/${workspace.id}/files?type=read&path=check.mjs`);assert.ok(file.content.includes(marker));
 assert.ok(types.some(t=>t.startsWith('collabAgent')||t==='subAgentActivity'),'Subagent event required');
 assert.ok(types.includes('webSearch'),'Native web search event required');
 const home=`/srv/smaartex-code/workspaces/${workspace.id}/codex-home/sessions`;
 const files=await fs.readdir(home,{recursive:true});let childAnswer=false,unforked=false;
 for(const file of files.filter(f=>f.endsWith('.jsonl'))){const records=(await fs.readFile(home+'/'+file,'utf8')).trim().split('\n').map(l=>JSON.parse(l));
   const isChild=records.some(r=>r.type==='session_meta'&&JSON.stringify(r.payload?.source||{}).includes('subagent'));
   for(const r of records){const p=r.payload||{};
    if(r.type==='response_item'&&p.type==='function_call'&&p.name==='spawn_agent'){const a=JSON.parse(p.arguments);if(a.fork_turns==='none'&&a.message.includes('17'))unforked=true;}
    if(isChild&&r.type==='event_msg'&&p.type==='task_complete'&&/\b323\b/.test(p.last_agent_message||''))childAnswer=true;
   }
 }
 assert.ok(unforked,'Child must receive an explicit plaintext task without inherited context');assert.ok(childAnswer,'The child itself must independently return 323');
 results.results.push({model,localExecution:true,subagent:true,webSearch:true});
 console.log(JSON.stringify(results));
} finally {
 socket?.close();
 if(workspace){await api(`/api/workspaces/${workspace.id}/stop`,'POST',{}).catch(()=>{});await api(`/api/workspaces/${workspace.id}`,'DELETE',{confirm:workspace.name}).catch(()=>{});}
 await api('/api/auth/logout','POST',{}).catch(()=>{});
 await fixture.cleanup().catch(e=>console.error(e.message));
 await fs.writeFile(new URL(process.env.LIVE_CODEX_MODEL?'./capabilities-'+process.env.LIVE_CODEX_MODEL+'-live-evidence.json':'./capabilities-live-evidence.json',import.meta.url),JSON.stringify(results,null,2)+'\n');
}
