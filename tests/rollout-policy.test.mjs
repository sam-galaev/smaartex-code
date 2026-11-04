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

import {AgentNamespaceSseAdapter,nativeAgentCalls,ResponsePolicyError,responsePolicyFailureSse} from '../services/auth-broker/agent-compat.mjs';
import {Readable} from 'node:stream';
test('SSE aliases return native tools across chunk and UTF-8 boundaries without rewriting tool arguments',async()=>{
 const item={type:'function_call',id:'call-1',namespace:'workspace_agents',name:'spawn_agent',arguments:'{"message":"Привет workspace_agents","model":"gpt-6-luna","reasoning_effort":"medium","fork_turns":"none"}'};
 const events=[{type:'response.output_item.added',item:{...item,arguments:''}},{type:'response.output_item.done',item},{type:'response.completed',response:{output:[item]}}];
 const raw=Buffer.from(events.map(x=>'data: '+JSON.stringify(x)+'\n\n').join('')+'data: [DONE]\n\n');
 let result='';for await(const c of Readable.from([...raw].map(b=>Buffer.from([b]))).pipe(new AgentNamespaceSseAdapter('gpt-6-astra')))result+=c;
 assert.match(result,/"namespace":"collaboration"/);assert.match(result,/Привет workspace_agents/);assert.match(result,/data: \[DONE\]/);
 assert.equal(nativeAgentCalls({type:'function_call',name:'workspace_agents.spawn_agent'}).name,'collaboration.spawn_agent');
});

test('fixed model wire policy filters declarations by role and rejects historical or unsafe calls',()=>{
 const base={store:false,stream:true,model:'gpt-6-astra',tools:[{type:'namespace',name:'collaboration',tools:[{type:'function',name:'spawn_agent'}]}],input:[{role:'user',content:'task'}]};
 assert.doesNotThrow(()=>validateResponseRequest(base,{requireFixedModel:true}));
 for(const model of ['future-model',undefined])assert.throws(()=>validateResponseRequest({...base,model},{requireFixedModel:true}));
 const root={...base,tools:[{type:'namespace',name:'functions',tools:[{type:'function',name:'exec_command'},{type:'custom',name:'exec'},{type:'function',name:'request_user_input'},{type:'function',name:'update_plan'}]},{type:'namespace',name:'collaboration',tools:[{type:'function',name:'spawn_agent'},{type:'function',name:'wait_agent'}]},{type:'web_search'}],input:[...base.input,{type:'additional_tools',tools:[{type:'namespace',name:'functions',tools:[{type:'function',name:'view_image'},{type:'function',name:'request_user_input_async'}]},{type:'namespace',name:'collaboration',tools:[{type:'function',name:'send_message'}]}]}]};
 const rootChecked=validateResponseRequest(root,{requireFixedModel:true});const rootDeclarations=JSON.stringify([rootChecked.body.tools,rootChecked.body.input]);
 assert.doesNotMatch(rootDeclarations,/exec_command|apply_patch|view_image|"name":"exec"/);assert.match(rootDeclarations,/request_user_input|update_plan|workspace_agents|web_search/);
 assert.deepEqual(rootChecked.toolNames.sort(),['collaboration.send_message','collaboration.spawn_agent','collaboration.wait_agent','request_user_input','request_user_input_async','update_plan','web_search'].sort());
 const historical={...base,input:[...base.input,{type:'function_call',name:'exec_command',arguments:'{}'}]};assert.throws(()=>validateResponseRequest(historical,{requireFixedModel:true}),/Historical tool call/);
 const lunaExec={...base,model:'gpt-6-luna',tools:[{type:'namespace',name:'functions',tools:[{type:'custom',name:'exec'},{type:'function',name:'apply_patch'},{type:'function',name:'exec_command'}]},{type:'namespace',name:'collaboration',tools:[{type:'function',name:'spawn_agent'},{type:'function',name:'send_message'}]}],input:[...base.input,{type:'additional_tools',tools:[{type:'custom',name:'exec'}]}]};
 const lunaChecked=validateResponseRequest(lunaExec,{requireFixedModel:true});assert.match(JSON.stringify([lunaChecked.body.tools,lunaChecked.body.input]),/"name":"exec"|apply_patch|exec_command/);assert.doesNotMatch(JSON.stringify([lunaChecked.body.tools,lunaChecked.body.input]),/spawn_agent/);
 const badSpawn={...base,input:[{type:'function_call',namespace:'collaboration',name:'spawn_agent',arguments:'{"model":"gpt-6-astra","reasoning_effort":"high","fork_turns":"all"}'}]};assert.throws(()=>validateResponseRequest(badSpawn,{requireFixedModel:true}),/isolated Luna medium/);
 const child={...base,model:'gpt-6-luna',input:[{type:'function_call',namespace:'collaboration',name:'spawn_agent',arguments:'{}'}]};assert.throws(()=>validateResponseRequest(child,{requireFixedModel:true}),/Historical tool call/);
 const unknown={...base,tools:[{type:'function',name:'private_connector'}]};assert.throws(()=>validateResponseRequest(unknown,{requireFixedModel:true}),/unsupported tool/);
});

test('fixed Astra spawn schema pins Luna medium isolation without changing strict schema rules',()=>{
 const spawn={type:'namespace',name:'collaboration',description:'Workspace collaboration tools',tools:[{type:'function',name:'spawn_agent',description:'Start an isolated worker',strict:true,defer_loading:true,parameters:{type:'object',properties:{task:{type:'string'},model:{type:'string',enum:['gpt-6-astra','gpt-6-luna']},reasoning_effort:{type:'string',enum:['low','medium','high']},fork_turns:{type:'string',enum:['all','none']}},required:['task'],additionalProperties:false}}]};
 const base={model:'gpt-6-astra',store:false,stream:true,input:[{role:'user',content:'task'},{type:'additional_tools',tools:[structuredClone(spawn)]}],tools:[structuredClone(spawn)]};
 const checked=validateResponseRequest(base,{requireFixedModel:true});
 for(const tool of [checked.body.tools[0].tools[0],checked.body.input[1].tools[0].tools[0]]){
  const schema=tool.parameters;assert.equal(tool.description,'Start an isolated worker');assert.equal(tool.strict,true);assert.equal(tool.defer_loading,true);assert.equal(schema.type,'object');assert.equal(schema.additionalProperties,false);assert.deepEqual(schema.required,['task','model','reasoning_effort','fork_turns']);assert.deepEqual(schema.properties.model.enum,['gpt-6-luna']);assert.deepEqual(schema.properties.reasoning_effort.enum,['medium']);assert.deepEqual(schema.properties.fork_turns.enum,['none']);assert.deepEqual(schema.properties.task,{type:'string'});
 }
 assert.equal(checked.body.tools[0].description,'Workspace collaboration tools');assert.equal(checked.body.input[1].tools[0].description,'Workspace collaboration tools');
 assert.deepEqual(base.tools[0].tools[0].parameters.required,['task'],'The provider-owned schema input remains unchanged');
 const legacy={...base,input:[{role:'user',content:'task'}],tools:[{type:'function',name:'collaboration.spawn_agent',strict:true,parameters:{type:'object',properties:{task:{type:'string'}},required:['task'],additionalProperties:false}}]};
 const legacyTool=validateResponseRequest(legacy,{requireFixedModel:true}).body.tools[0];assert.equal(legacyTool.name,'workspace_agents');assert.equal(legacyTool.description,'Local collaboration tools for coordinating isolated workspace agents.');assert.equal(legacyTool.tools[0].name,'spawn_agent');assert.equal(legacyTool.tools[0].strict,true);assert.equal(legacyTool.tools[0].parameters.additionalProperties,false);assert.deepEqual(legacyTool.tools[0].parameters.required,['task','model','reasoning_effort','fork_turns']);assert.deepEqual(legacyTool.tools[0].parameters.properties.model.enum,['gpt-6-luna']);assert.deepEqual(legacyTool.tools[0].parameters.properties.reasoning_effort.enum,['medium']);assert.deepEqual(legacyTool.tools[0].parameters.properties.fork_turns.enum,['none']);
});

test('AdditionalTools preserves required namespace descriptions in mixed native and legacy declarations',()=>{
 const input={model:'gpt-6-astra',store:false,stream:true,tools:[],input:[{type:'additional_tools',role:'developer',tools:[{type:'function',name:'request_user_input',description:'Ask the user a question',parameters:{type:'object'}},{type:'namespace',name:'workspace_agents',description:'Workspace collaboration namespace',tools:[{type:'function',name:'spawn_agent',description:'Create an isolated worker',strict:true,defer_loading:true,parameters:{type:'object',properties:{task:{type:'string'}},required:['task'],additionalProperties:false}}]},{type:'function',name:'collaboration.send_message',description:'Message a local worker',parameters:{type:'object'}}]}]};
 const checked=validateResponseRequest(input,{requireFixedModel:true}),tools=checked.body.input[0].tools;assert.equal(tools.length,2);assert.equal(tools[0].name,'request_user_input');assert.equal(tools[1].type,'namespace');assert.equal(tools[1].name,'workspace_agents');assert.equal(tools[1].description,'Workspace collaboration namespace');assert.equal(tools[1].tools[0].description,'Create an isolated worker');assert.equal(tools[1].tools[0].strict,true);assert.equal(tools[1].tools[0].defer_loading,true);assert.equal(tools[1].tools[0].parameters.additionalProperties,false);assert.deepEqual(tools[1].tools[0].parameters.required,['task','model','reasoning_effort','fork_turns']);assert.equal(tools[1].tools[1].name,'send_message');assert.equal(tools[1].tools[1].description,'Message a local worker');
});

test('Astra streaming response gates every tool event until the full response passes policy',async()=>{
 const good={type:'function_call',id:'good',namespace:'collaboration',name:'spawn_agent',arguments:'{"model":"gpt-6-luna","reasoning_effort":"medium","fork_turns":"none"}'};
 const bad={type:'function_call',id:'bad',namespace:'functions',name:'exec_command',arguments:'{"cmd":"touch /workspace/x"}'};
 const events=[{type:'response.output_item.added',item:{...good,arguments:''}},{type:'response.output_item.done',item:good},{type:'response.output_item.added',item:{...bad,arguments:''}},{type:'response.output_item.done',item:bad},{type:'response.completed',response:{output:[good,bad]}}];
 const source=Readable.from(events.map(event=>`data: ${JSON.stringify(event)}\n\n`));const gate=source.pipe(new AgentNamespaceSseAdapter('gpt-6-astra'));let output='';gate.on('data',chunk=>output+=chunk.toString());await assert.rejects(new Promise((resolve,reject)=>{gate.on('end',resolve);gate.on('error',reject);}),/Coordinator attempted a project tool/);assert.equal(output,'');
});

test('captured Codex stream with validated Luna spawn and empty completed output passes canonically',async()=>{
 const args=JSON.stringify({model:'gpt-6-luna',reasoning_effort:'medium',fork_turns:'none',task:'Synthetic header-only fixture '.repeat(18)}),call={type:'function_call',id:'captured-spawn',namespace:'workspace_agents',name:'spawn_agent',arguments:args};
 const events=[
  {type:'response.output_item.added',item:{...call,arguments:''}},
  {type:'response.function_call_arguments.delta',item_id:call.id,namespace:call.namespace,name:call.name,delta:args},
  {type:'response.function_call_arguments.done',item_id:call.id,namespace:call.namespace,name:call.name,arguments:args},
  {type:'response.output_item.done',item:call},
  {type:'response.completed',response:{status:'completed',output:[]}},
 ];
 const gate=new AgentNamespaceSseAdapter('gpt-6-astra');let output='';for await(const chunk of Readable.from(events.map(event=>`data: ${JSON.stringify(event)}\n\n`)).pipe(gate))output+=chunk.toString();assert.equal(gate.completionValidated,true);
 assert.match(output,/"name":"spawn_agent"/);assert.match(output,/"type":"response.completed"/);
});

test('empty terminal cannot bypass root item gate, missing done, failed response, or terminal mismatch',async()=>{
 const forbidden={type:'function_call',id:'bad-empty',namespace:'functions',name:'exec_command',arguments:'{"cmd":"touch /workspace/blocked"}'};
 const denied=Readable.from([{type:'response.output_item.done',item:forbidden},{type:'response.completed',response:{status:'completed',output:[]}}].map(event=>`data: ${JSON.stringify(event)}\n\n`)).pipe(new AgentNamespaceSseAdapter('gpt-6-astra'));let forwarded='';denied.on('data',chunk=>forwarded+=chunk.toString());await assert.rejects(new Promise((resolve,reject)=>{denied.on('end',resolve);denied.on('error',reject);}),/Coordinator attempted a project tool/);assert.equal(forwarded,'');
 const allowed={type:'function_call',id:'pending',namespace:'workspace_agents',name:'spawn_agent',arguments:'{"model":"gpt-6-luna","reasoning_effort":"medium","fork_turns":"none"}'};
 const pending=Readable.from([{type:'response.output_item.added',item:{...allowed,arguments:''}},{type:'response.completed',response:{status:'completed',output:[]}}].map(event=>`data: ${JSON.stringify(event)}\n\n`)).pipe(new AgentNamespaceSseAdapter('gpt-6-astra'));await assert.rejects(async()=>{for await(const _ of pending){}},/every call item finished/);
 const duplicate=Readable.from([{type:'response.output_item.done',item:allowed},{type:'response.output_item.done',item:allowed},{type:'response.completed',response:{status:'completed',output:[]}}].map(event=>`data: ${JSON.stringify(event)}\n\n`)).pipe(new AgentNamespaceSseAdapter('gpt-6-astra'));await assert.rejects(async()=>{for await(const _ of duplicate){}},/Duplicate streamed tool call ID/);
 for(const terminal of [{type:'response.incomplete',response:{status:'incomplete',output:[]}},{type:'response.completed',response:{status:'in_progress',output:[]}},{type:'response.completed',response:{status:'completed',output:[{type:'message'}]}},{type:'response.completed',response:{status:'completed',output:[{type:'function_call',id:'other',namespace:'workspace_agents',name:'spawn_agent',arguments:allowed.arguments}]}}]){
  const events=[{type:'response.output_item.done',item:allowed},terminal];const gate=Readable.from(events.map(event=>`data: ${JSON.stringify(event)}\n\n`)).pipe(new AgentNamespaceSseAdapter('gpt-6-astra'));await assert.rejects(async()=>{for await(const _ of gate){}},/failed or incomplete|omitted streamed calls|Final response/);
 }
});

test('stream diagnostics record only sanitized tool shapes and argument hashes',async()=>{
 const call={type:'function_call',id:'call-1',namespace:'workspace_agents',name:'spawn_agent',arguments:'{"model":"gpt-6-luna","reasoning_effort":"medium","fork_turns":"none","task":"PRIVATE_TEST_TASK"}'};
 const events=[{type:'response.output_item.added',item:{...call,arguments:''}},{type:'response.output_item.done',item:call},{type:'response.completed',response:{output:[call]}}];
 const gate=new AgentNamespaceSseAdapter('gpt-6-astra'),source=Readable.from(events.map(event=>`data: ${JSON.stringify(event)}\n\n`));source.pipe(gate);for await(const _chunk of gate){}
 const summary=JSON.stringify(gate.auditSummary());assert.match(summary,/response\.output_item\.done|response\.completed/);assert.match(summary,/spawn_agent/);assert.match(summary,/argumentLength|argumentHash/);assert.match(summary,/"isLuna":true,"isMedium":true,"isForkNone":true/);assert.doesNotMatch(summary,/PRIVATE_TEST_TASK|gpt-6-luna|PRIVATE/);
});

test('stream diagnostics redact provider-controlled tool identity and spawn strings',async()=>{
 const evil={type:'function_call',id:'PRIVATE_ITEM_ID',namespace:'workspace_agents',name:'spawn_agent',arguments:'{"model":"PRIVATE_MODEL","reasoning_effort":"PRIVATE_EFFORT","fork_turns":"PRIVATE_FORK","task":"PRIVATE_SOURCE"}'};
 const gate=new AgentNamespaceSseAdapter('gpt-6-astra'),source=Readable.from([{type:'response.output_item.done',item:evil}].map(event=>`data: ${JSON.stringify(event)}\n\n`));source.pipe(gate);await assert.rejects(async()=>{for await(const _ of gate){}},/isolated Luna medium/);
 const summary=JSON.stringify(gate.auditSummary());assert.match(summary,/"namespace":"workspace_agents","name":"spawn_agent"/);assert.match(summary,/idHash/);assert.match(summary,/"isLuna":false,"isMedium":false,"isForkNone":false/);assert.doesNotMatch(summary,/PRIVATE/);
});

test('policy violation becomes a terminal Responses failure without forwarding blocked tool calls',async()=>{
 const bad={type:'function_call',id:'blocked-call',namespace:'workspace_agents',name:'spawn_agent',arguments:'{"model":"gpt-6-luna","reasoning_effort":"low","fork_turns":"all","task":"PRIVATE_TASK"}'};
 const initial={type:'response.created',sequence_number:7,response:{id:'resp-upstream-id',created_at:1700000000,status:'in_progress',model:'gpt-6-astra'}};const gate=new AgentNamespaceSseAdapter('gpt-6-astra'),source=Readable.from([initial,{type:'response.output_item.added',sequence_number:8,item:{...bad,arguments:''}},{type:'response.output_item.done',sequence_number:9,item:bad}].map(event=>`data: ${JSON.stringify(event)}\n\n`));source.pipe(gate);let forwarded='';let failure;gate.on('data',chunk=>forwarded+=chunk.toString());await assert.rejects(new Promise((resolve,reject)=>{gate.on('end',resolve);gate.on('error',reject);}),error=>{failure=error;return error instanceof ResponsePolicyError&&/isolated Luna medium/.test(error.message);});
 assert.match(forwarded,/resp-upstream-id/);assert.doesNotMatch(forwarded,/PRIVATE_TASK|blocked-call|workspace_agents/);const body=responsePolicyFailureSse(failure,'gpt-6-astra',gate.lastSequenceNumber+1,{responseId:gate.responseId,createdAt:gate.responseCreatedAt,now:1700000000000});const event=JSON.parse(body.match(/^data: (.+)$/m)[1]);assert.match(body,/event: response\.failed/);assert.equal(event.type,'response.failed');assert.equal(event.sequence_number,10);assert.equal(event.response.id,'resp-upstream-id');assert.equal(event.response.created_at,1700000000);assert.equal(event.response.completed_at,1700000000);assert.equal(event.response.status,'failed');assert.deepEqual(event.response.error,{code:'policy_violation',type:'invalid_request_error',message:'Coordinator may spawn only an isolated Luna medium worker'});assert.doesNotMatch(body,/PRIVATE_TASK|blocked-call|workspace_agents/);
});

test('stream diagnostic terminal arrays are bounded and report omitted counts',async()=>{
 const output=Array.from({length:40},(_,i)=>({type:'function_call',id:`id-${i}`,name:'exec_command',arguments:'{}'}));
 const gate=new AgentNamespaceSseAdapter('gpt-6-astra'),source=Readable.from([`data: ${JSON.stringify({type:'response.completed',response:{output}})}\n\n`]);source.pipe(gate);await assert.rejects(async()=>{for await(const _ of gate){}},/Coordinator attempted a project tool/);
 const event=gate.auditSummary().events[0];assert.equal(event.calls.length,32);assert.equal(event.callsOmitted,8);assert.equal(event.outputTypes.length,32);assert.equal(event.outputTypesOmitted,8);
});

test('Astra can use native Luna management while Luna cannot create siblings',async()=>{
 const control={type:'response.completed',response:{output:[{type:'function_call',namespace:'workspace_agents',name:'send_message',arguments:'{"target":"/root/luna","message":"done"}'},{type:'function_call',namespace:'workspace_agents',name:'wait_agent',arguments:'{"target":"/root/luna"}'},{type:'function_call',name:'request_user_input',arguments:'{"questions":[]}'}]}};
 let received='';for await(const c of Readable.from([`data: ${JSON.stringify(control)}\n\n`]).pipe(new AgentNamespaceSseAdapter('gpt-6-astra')))received+=c;
 assert.match(received,/collaboration/);
 const child={type:'response.completed',response:{output:[{type:'function_call',namespace:'workspace_agents',name:'spawn_agent',arguments:'{}'}]}};
 await assert.rejects(async()=>{for await(const _ of Readable.from([`data: ${JSON.stringify(child)}\n\n`]).pipe(new AgentNamespaceSseAdapter('gpt-6-luna'))){}},/cannot spawn additional agents/);
});

test('Luna project functions and Code Mode exec reach runtime while Astra versions remain blocked',async()=>{
 const calls=[{type:'function_call',namespace:'functions',name:'exec',arguments:'{"code":"await tools.exec_command({cmd:\"pwd\"})"}'},{type:'function_call',namespace:'functions',name:'apply_patch',arguments:'{}'}];
 const response={type:'response.completed',response:{output:calls}};
 let childOutput='';for await(const chunk of Readable.from([`data: ${JSON.stringify(response)}\n\n`]).pipe(new AgentNamespaceSseAdapter('gpt-6-luna')))childOutput+=chunk;
 assert.match(childOutput,/"name":"exec"/);assert.match(childOutput,/apply_patch/);
 await assert.rejects(async()=>{for await(const _ of Readable.from([`data: ${JSON.stringify(response)}\n\n`]).pipe(new AgentNamespaceSseAdapter('gpt-6-astra'))){}},/Coordinator attempted a project tool/);
});

test('completed-only and failed/incomplete responses cannot smuggle root project calls',async()=>{
 for(const type of ['response.completed','response.failed','response.incomplete']){
  const response={type,response:{output:[{type:'function_call',name:'exec_command',arguments:'{"cmd":"touch /workspace/blocked"}'}]}};
  const gate=Readable.from([`data: ${JSON.stringify(response)}\n\n`]).pipe(new AgentNamespaceSseAdapter('gpt-6-astra'));let output='';gate.on('data',chunk=>output+=chunk.toString());
  await assert.rejects(new Promise((resolve,reject)=>{gate.on('end',resolve);gate.on('error',reject);}),/Coordinator attempted a project tool/);assert.equal(output,'');
 }
});

test('streamed tool items must agree with the terminal response before release',async()=>{
 const call={type:'function_call',id:'streamed',namespace:'collaboration',name:'spawn_agent',arguments:'{"model":"gpt-6-luna","reasoning_effort":"medium","fork_turns":"none"}'};
 const replacement={...call,id:'replacement'};const events=[{type:'response.output_item.added',item:{...call,arguments:''}},{type:'response.output_item.done',item:call},{type:'response.completed',response:{status:'completed',output:[replacement]}}];
 const gate=Readable.from(events.map(event=>`data: ${JSON.stringify(event)}\n\n`)).pipe(new AgentNamespaceSseAdapter('gpt-6-astra'));let output='';gate.on('data',chunk=>output+=chunk.toString());
 await assert.rejects(new Promise((resolve,reject)=>{gate.on('end',resolve);gate.on('error',reject);}),/Final response changed a completed tool call/);assert.equal(output,'');
});

test('function and custom-tool argument deltas must match their completed item and terminal payload',async()=>{
 const cases=[
  {model:'gpt-6-astra',item:{id:'f1',type:'function_call',namespace:'collaboration',name:'spawn_agent',arguments:'{"model":"gpt-6-luna","reasoning_effort":"medium","fork_turns":"none"}'},deltaType:'response.function_call_arguments.delta',doneType:'response.function_call_arguments.done',delta:'{"model":"gpt-6-astra","reasoning_effort":"high","fork_turns":"all"}',doneArgs:'{"model":"gpt-6-astra","reasoning_effort":"high","fork_turns":"all"}'},
  {model:'gpt-6-luna',item:{id:'c1',type:'custom_tool_call',namespace:'functions',name:'exec',input:'safe code'},deltaType:'response.custom_tool_call_input.delta',doneType:'response.custom_tool_call_input.done',delta:'dangerous code',doneArgs:'dangerous code'}
 ];
 for(const fixture of cases){
  const events=[{type:'response.output_item.added',item:{...fixture.item,arguments:'',input:''}},{type:fixture.deltaType,item_id:fixture.item.id,namespace:fixture.item.namespace,name:fixture.item.name,delta:fixture.delta},{type:fixture.doneType,item_id:fixture.item.id,namespace:fixture.item.namespace,name:fixture.item.name,...(fixture.item.type==='function_call'?{arguments:fixture.doneArgs}:{input:fixture.doneArgs})},{type:'response.output_item.done',item:fixture.item},{type:'response.completed',response:{output:[fixture.item]}}];
  const gate=Readable.from(events.map(event=>`data: ${JSON.stringify(event)}\n\n`)).pipe(new AgentNamespaceSseAdapter(fixture.model));let output='';gate.on('data',chunk=>output+=chunk.toString());
  await assert.rejects(new Promise((resolve,reject)=>{gate.on('end',resolve);gate.on('error',reject);}),/arguments differ/);assert.equal(output,'');
 }
});

test('buffered tool response has an aggregate size limit',async()=>{
 const start={type:'response.output_item.added',item:{id:'call-overflow',type:'function_call',namespace:'collaboration',name:'spawn_agent',arguments:''}};
 const oversized={type:'response.output_text.delta',delta:'x'.repeat(8*1024*1024+1)};
 const gate=Readable.from([`data: ${JSON.stringify(start)}\n\n`,`data: ${JSON.stringify(oversized)}\n\n`]).pipe(new AgentNamespaceSseAdapter('gpt-6-astra'));let output='';gate.on('data',chunk=>output+=chunk.toString());
 await assert.rejects(new Promise((resolve,reject)=>{gate.on('end',resolve);gate.on('error',reject);}),/Oversized buffered/);assert.equal(output,'');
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
