import test from 'node:test';
import assert from 'node:assert/strict';
import {validateResponseRequest} from '../services/auth-broker/policy.mjs';
test('web search is available with Code Mode additional tools, without changing user input',()=>{
 const r={model:'future-model',store:false,stream:true,input:[{role:'user',content:'test'},{type:'additional_tools',tools:[{type:'namespace',name:'functions',tools:[{type:'custom',name:'exec'}]}]}]};
 const copy=structuredClone(r),checked=validateResponseRequest(r);
 assert.deepEqual(checked.body.tools,[{type:'web_search'}]);assert.deepEqual(r,copy);
});
test('historical namespaced calls use the same policy as tool declarations',()=>{
 const r={store:false,stream:true,input:[{type:'function_call',namespace:'collaboration',name:'spawn_agent'}],tools:[]};assert.doesNotThrow(()=>validateResponseRequest(r));
 r.input[0].namespace='gmail';assert.throws(()=>validateResponseRequest(r));
 r.input=[{type:'mcp_call',name:'search'}];assert.throws(()=>validateResponseRequest(r));
});

test('local agent messages are supported without opening hosted connectors',()=>{
 const r={store:false,stream:true,input:[{type:'agent_message',author:'/root/math',recipient:'/root',content:'323'}],tools:[]};const checked=validateResponseRequest(r);assert.equal(checked.body.input[0].type,'message');assert.match(checked.body.input[0].content[0].text,/323/);assert.equal(r.input[0].type,'agent_message');
});

test('SIWC collaboration schemas request plaintext and legacy encrypted payloads are never silently discarded',()=>{
 const tools=[{type:'namespace',name:'collaboration',tools:[{type:'function',name:'spawn_agent',parameters:{properties:{message:{type:'string',encrypted:true}}}}]}];
 const r={store:false,stream:true,input:[{type:'additional_tools',tools}],tools};const copy=structuredClone(r),checked=validateResponseRequest(r);
 assert.equal(checked.body.tools[0].name,'workspace_agents');
 assert.equal(checked.body.tools[0].tools[0].parameters.properties.message.encrypted,undefined);
 assert.equal(checked.body.input[0].tools[0].tools[0].parameters.properties.message.encrypted,undefined);assert.deepEqual(r,copy);
 r.input.push({type:'agent_message',author:'/root',recipient:'/root/child',content:[{type:'input_text',text:'Task:'},{type:'encrypted_content',encrypted_content:'gAAAAOpaqueCiphertext'}]});assert.throws(()=>validateResponseRequest(r),/Legacy encrypted/);
});

import {AgentNamespaceSseAdapter,nativeAgentCalls} from '../services/auth-broker/agent-compat.mjs';
import {Readable} from 'node:stream';
test('SSE aliases return native tools across chunk and UTF-8 boundaries without rewriting tool arguments',async()=>{
 const event={type:'response.output_item.done',item:{type:'function_call',namespace:'workspace_agents',name:'spawn_agent',arguments:'{"message":"Привет workspace_agents"}'}};
 const raw=Buffer.from('event: response.output_item.done\r\ndata: '+JSON.stringify(event)+'\r\n\r\ndata: [DONE]\n\n');
 let result='';for await(const c of Readable.from([...raw].map(b=>Buffer.from([b]))).pipe(new AgentNamespaceSseAdapter()))result+=c;
 assert.match(result,/"namespace":"collaboration"/);assert.match(result,/Привет workspace_agents/);assert.match(result,/data: \[DONE\]/);
 assert.equal(nativeAgentCalls({type:'function_call',name:'workspace_agents.spawn_agent'}).name,'collaboration.spawn_agent');
});

test('argument completion events use native names too',()=>{
 assert.equal(nativeAgentCalls({type:'response.function_call_arguments.done',namespace:'workspace_agents',name:'spawn_agent'}).namespace,'collaboration');
});

test('namespace deltas without a type field are translated',()=>{
 assert.equal(nativeAgentCalls({type:'response.output_item.delta',delta:{namespace:'workspace_agents'}}).delta.namespace,'collaboration');
});

test('Codex wrappers carrying plaintext alias arguments preserve the entire child task',()=>{
 const r={store:false,stream:true,input:[{type:'agent_message',author:'/root',recipient:'/root/child',content:[{type:'input_text',text:'Payload:'},{type:'encrypted_content',encrypted_content:'Compute 17*19'}]}],tools:[]};
 assert.match(validateResponseRequest(r).body.input[0].content[0].text,/Compute 17\*19/);
});
