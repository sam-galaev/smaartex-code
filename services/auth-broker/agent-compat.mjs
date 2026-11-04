import {Transform} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';
import {createHash} from 'node:crypto';
// SIWC supports developer functions. Reserved collaboration schemas require an
// encrypted format that this route cannot replay. Plaintext aliases keep the
// official app-server responsible for execution, lifecycle and isolation.
export const AGENT_NAMESPACE='workspace_agents';
const FIXED_SPAWN_ARGUMENTS={model:'gpt-6-luna',reasoning_effort:'medium',fork_turns:'none'};
function fixedSpawnParameters(parameters={}) {
  const properties={...(parameters.properties||{})};
  for(const [name,value] of Object.entries(FIXED_SPAWN_ARGUMENTS))properties[name]={...(properties[name]||{}),type:'string',enum:[value],default:value};
  const required=Array.isArray(parameters.required)?parameters.required:[];
  return {...parameters,type:parameters.type||'object',properties,required:[...new Set([...required,...Object.keys(FIXED_SPAWN_ARGUMENTS)])]};
}
export function subscriptionTools(tools,namespace='functions',options={}) {
  return tools.map(t=>{
    if(t.type==='namespace')return {...t,name:t.name==='collaboration'?AGENT_NAMESPACE:t.name,tools:subscriptionTools(t.tools,t.name,options)};
    const isSpawn=(namespace==='collaboration'&&t.name==='spawn_agent')||(namespace==='functions'&&t.name==='collaboration.spawn_agent');
    if(!isSpawn&&(namespace!=='collaboration'||!['followup_task','send_message'].includes(t.name)))return t;
    let parameters=t.parameters;
    if(isSpawn&&options.fixedSpawn)parameters=fixedSpawnParameters(parameters);
    const schema=parameters?.properties?.message;if(!schema)return parameters===t.parameters?t:{...t,parameters};
    const {encrypted,...plainMessage}=schema;
    return {...t,parameters:{...parameters,properties:{...parameters.properties,message:plainMessage}}};
  });
}
export function outboundAgentCall(item) {
  if(!['function_call','custom_tool_call'].includes(item.type))return item;
  return {...item,...(item.namespace==='collaboration'?{namespace:AGENT_NAMESPACE}:{}),...(item.name?.startsWith('collaboration.')?{name:item.name.replace(/^collaboration\./,AGENT_NAMESPACE+'.')}:{})};
}
export function nativeAgentCalls(value) {
  if(Array.isArray(value))return value.map(nativeAgentCalls);
  if(!value||typeof value!=='object')return value;
  const result=Object.fromEntries(Object.entries(value).map(([k,v])=>[k,nativeAgentCalls(v)]));
  // Namespace/name are repeated on argument-stream events as well as items.
  {
    if(value.namespace===AGENT_NAMESPACE)result.namespace='collaboration';
    if(value.name?.startsWith(AGENT_NAMESPACE+'.'))result.name=value.name.replace(AGENT_NAMESPACE+'.','collaboration.');
  }
  return result;
}
export class ResponsePolicyError extends Error {
  constructor(message){super(message);this.name='ResponsePolicyError';this.code='privacy_policy_violation';}
}
export function responsePolicyFailureSse(error,model,sequenceNumber=0,{responseId,createdAt,now=Date.now()}={}) {
  const completedAt=Math.floor(now/1000);
  const response={object:'response',status:'failed',error:{code:'policy_violation',type:'invalid_request_error',message:error.message},output:[],model};
  if(typeof responseId==='string'&&responseId)response.id=responseId;
  if(Number.isSafeInteger(createdAt))response.created_at=createdAt;
  if(Number.isSafeInteger(createdAt))response.completed_at=completedAt;
  return `event: response.failed\ndata: ${JSON.stringify({type:'response.failed',response,sequence_number:sequenceNumber})}\n\n`;
}
const AUDIT_EVENTS=new Set(['response.output_item.added','response.output_item.done','response.output_item.delta','response.function_call_arguments.delta','response.function_call_arguments.done','response.custom_tool_call_input.delta','response.custom_tool_call_input.done','response.completed','response.failed','response.incomplete']);
const AUDIT_OUTPUT_TYPES=new Set(['message','function_call','custom_tool_call','reasoning','web_search_call','computer_call','mcp_call','mcp_list_tools']);
const AUDIT_NAMESPACES=new Set(['workspace_agents','collaboration','functions','clock']);
const AUDIT_NAMES=new Set(['exec_command','write_stdin','apply_patch','update_plan','view_image','request_user_input','request_user_input_async','exec','wait','sleep','curr_time','spawn_agent','send_message','followup_task','interrupt_agent','list_agents','wait_agent','close_agent','web_search']);
const AUDIT_ERRORS=new Set(['invalid_request_error','server_error','rate_limit_error','authentication_error','permission_error','timeout_error']);
export class AgentNamespaceSseAdapter extends Transform {
  decoder=new StringDecoder('utf8');buffer='';model='';held=[];heldBytes=0;pendingCalls=new Set();completedCalls=new Map();callMetadata=new Map();argumentDeltas=new Map();argumentCompletions=new Map();awaitingResponseCompletion=false;completionValidated=false;auditEvents=[];auditEventCount=0;lastSequenceNumber=0;responseId=null;responseCreatedAt=null;
  constructor(model=''){super();if(!['gpt-6-astra','gpt-6-luna'].includes(model))throw new Error('Response model is not permitted');this.model=model;}
  _transform(chunk,encoding,callback){try{this.buffer+=this.decoder.write(chunk);this.drain();callback();}catch(e){callback(e);}}
  auditSummary(){return {eventCount:this.auditEventCount,dropped:Math.max(0,this.auditEventCount-this.auditEvents.length),events:this.auditEvents.slice(-64)};}
  audit(parsed){
    if(Number.isSafeInteger(parsed?.sequence_number))this.lastSequenceNumber=Math.max(this.lastSequenceNumber,parsed.sequence_number);
    if(parsed?.type==='response.created'&&typeof parsed.response?.id==='string')this.responseId=parsed.response.id;
    if(parsed?.type==='response.created'&&Number.isSafeInteger(parsed.response?.created_at))this.responseCreatedAt=parsed.response.created_at;
    const type=String(parsed?.type||'');if(!type.startsWith('response.'))return;
    const hash=value=>typeof value==='string'?createHash('sha256').update(value).digest('hex').slice(0,16):undefined;
    const safeType=AUDIT_EVENTS.has(type)?type:'response.other';
    const safeNamespace=value=>AUDIT_NAMESPACES.has(value)?value:'other';
    const safeName=value=>AUDIT_NAMES.has(value)?value:'other';
    const callShape=call=>{const args=typeof call?.arguments==='string'?call.arguments:typeof call?.input==='string'?call.input:undefined;let spawnSettings;if(call?.name==='spawn_agent'&&call?.namespace==='workspace_agents'&&args!==undefined){try{const value=JSON.parse(args);spawnSettings={isLuna:value.model==='gpt-6-luna',isMedium:value.reasoning_effort==='medium',isForkNone:value.fork_turns==='none'};}catch{spawnSettings={validJson:false};}}const id=call?.id||call?.call_id;return {...(typeof id==='string'?{idHash:hash(id)}:{}),type:['function_call','custom_tool_call'].includes(call?.type)?call.type:'other',namespace:safeNamespace(call?.namespace),name:safeName(call?.name),...(args!==undefined?{argumentLength:Buffer.byteLength(args),argumentHash:hash(args)}:{}),...(spawnSettings?{spawnSettings}:{})};};
    let event;
    if(['response.output_item.added','response.output_item.done'].includes(type)&&['function_call','custom_tool_call'].includes(parsed.item?.type))event={type:safeType,item:callShape(parsed.item)};
    else if(type==='response.output_item.delta'){const id=parsed.item_id;event={type:safeType,...(typeof id==='string'?{itemIdHash:hash(id)}:{}),fieldKeys:Object.keys(parsed.delta||{}).filter(key=>['type','namespace','name','arguments','input'].includes(key)).sort()};}
    else if(type.startsWith('response.function_call_arguments.')||type.startsWith('response.custom_tool_call_input.')){const value=typeof parsed.delta==='string'?parsed.delta:typeof parsed.arguments==='string'?parsed.arguments:typeof parsed.input==='string'?parsed.input:undefined,id=parsed.item_id||parsed.itemId;event={type:safeType,...(typeof id==='string'?{itemIdHash:hash(id)}:{}),namespace:safeNamespace(parsed.namespace),name:safeName(parsed.name),...(value!==undefined?{argumentLength:Buffer.byteLength(value),argumentHash:hash(value)}:{})};}
    else if(['response.completed','response.failed','response.incomplete'].includes(type)){const output=parsed.response?.output||[],allCalls=toolCalls(parsed),allTypes=Array.isArray(output)?output.map(item=>AUDIT_OUTPUT_TYPES.has(item?.type)?item.type:'other'):[],rawError=parsed.response?.error?.type;event={type:safeType,statusCompleted:parsed.response?.status==='completed',hasError:parsed.response?.error!==undefined&&parsed.response?.error!==null,outputPresent:Array.isArray(parsed.response?.output),outputTypes:allTypes.slice(0,32),outputTypesOmitted:Math.max(0,allTypes.length-32),calls:allCalls.slice(0,32).map(callShape),callsOmitted:Math.max(0,allCalls.length-32),errorType:AUDIT_ERRORS.has(rawError)?rawError:rawError?'other':undefined};}
    if(event){this.auditEventCount++;this.auditEvents.push(event);if(this.auditEvents.length>64)this.auditEvents.shift();}
  }
  drain(){
    let match;while((match=/\r?\n\r?\n/.exec(this.buffer))){const event=this.buffer.slice(0,match.index),separator=match[0];this.buffer=this.buffer.slice(match.index+separator.length);this.emitEvent(event,separator);}
    if(this.buffer.length>8*1024*1024)throw Error('Oversized SSE event');
  }
  emitEvent(event,separator){
    const lines=event.split(/\r?\n/),data=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).replace(/^ /,'')).join('\n');
    if(!data||data==='[DONE]'){this.emitRaw(event+separator);return;}
    let parsed;try{parsed=JSON.parse(data);}catch{this.emitRaw(event+separator);return;}
    this.audit(parsed);
    const item=parsed?.item;
    if(this.completionValidated)this.completionValidated=false;
    const callArguments=String(parsed?.type||'').startsWith('response.function_call_arguments.')||String(parsed?.type||'').startsWith('response.custom_tool_call_input.');
    const normalized=nativeAgentCalls(parsed);
    if(callArguments&&(parsed.item_id||parsed.itemId)){
      const id=parsed.item_id||parsed.itemId;this.pendingCalls.add(id);this.awaitingResponseCompletion=true;this.captureCallMetadata(id,normalized);
      if(String(parsed.type).endsWith('.delta')&&typeof parsed.delta==='string')this.argumentDeltas.set(id,(this.argumentDeltas.get(id)||'')+parsed.delta);
      if(String(parsed.type).endsWith('.done')){const completed=typeof parsed.arguments==='string'?parsed.arguments:typeof parsed.input==='string'?parsed.input:undefined;if(completed!==undefined){const old=this.argumentCompletions.get(id);if(old!==undefined&&old!==completed)throw new Error('Completed tool argument representations disagree');this.argumentCompletions.set(id,completed);}}
    }
    if(['response.output_item.added','response.output_item.done'].includes(parsed?.type)&&['function_call','custom_tool_call'].includes(item?.type)){
      this.pendingCalls.add(item.id);this.awaitingResponseCompletion=true;this.captureCallMetadata(item.id,normalized.item);
    }
    if(parsed?.type==='response.output_item.delta'&&typeof parsed.item_id==='string')this.captureCallMetadata(parsed.item_id,normalized.delta||{});
    if(this.pendingCalls.size||this.awaitingResponseCompletion||['response.completed','response.failed','response.incomplete'].includes(parsed?.type))this.hold({event,separator,parsed});
    else this.emitParsed(event,separator,parsed);
    if(parsed?.type==='response.output_item.done'&&['function_call','custom_tool_call'].includes(item?.type)){
      const normalized=nativeAgentCalls(parsed);enforceResponseRole(normalized,this.model);
      for(const call of toolCalls(normalized)){const id=call.id||call.call_id;if(typeof id!=='string')throw new Error('Completed tool call has no stable ID');if(this.completedCalls.has(id))throw new Error('Duplicate streamed tool call ID');this.verifyCallFragments(id,call);this.completedCalls.set(id,toolSignature(call));}
      this.pendingCalls.delete(item.id);
    }
    if(['response.completed','response.failed','response.incomplete'].includes(parsed?.type)){
      const normalized=nativeAgentCalls(parsed);enforceResponseRole(normalized,this.model);
      if(parsed.type==='response.completed'&&this.awaitingResponseCompletion)verifyCompletedResponse(parsed.response||{},this.pendingCalls,this.completedCalls,toolCalls(normalized),this.callMetadata,this.argumentDeltas,this.argumentCompletions);
      if(parsed?.type!=='response.completed'&&(this.awaitingResponseCompletion||hasToolCall(parsed)))throw new Error('Tool call in a failed or incomplete response blocked before runtime');
      if(parsed.type==='response.completed')this.completionValidated=true;
      this.pendingCalls.clear();this.completedCalls.clear();this.callMetadata.clear();this.argumentDeltas.clear();this.argumentCompletions.clear();this.awaitingResponseCompletion=false;this.flushHeld();
    }
  }
  hold(value){const bytes=Buffer.byteLength(value.raw??value.event+value.separator);this.heldBytes+=bytes;if(this.heldBytes>8*1024*1024||this.held.length>10000)throw Error('Oversized buffered model response');this.held.push(value);}
  captureCallMetadata(id,value){const prev=this.callMetadata.get(id)||{};for(const field of ['type','namespace','name'])if(typeof value?.[field]==='string'&&(field!=='type'||['function_call','custom_tool_call'].includes(value[field]))){if(prev[field]&&prev[field]!==value[field])throw new Error('Streaming tool identity changed before completion');prev[field]=value[field];}this.callMetadata.set(id,prev);}
  verifyCallFragments(id,call){const meta=this.callMetadata.get(id)||{};for(const field of ['type','namespace','name'])if(meta[field]&&meta[field]!==call[field])throw new Error('Completed tool call differs from its streamed identity');const delta=this.argumentDeltas.get(id),done=this.argumentCompletions.get(id);const args=typeof call.arguments==='string'?call.arguments:typeof call.input==='string'?call.input:undefined;if(delta!==undefined&&args!==delta)throw new Error('Completed tool arguments differ from the streamed deltas');if(done!==undefined&&args!==done)throw new Error('Completed tool arguments differ from argument-done event');}
  emitRaw(value){if(this.awaitingResponseCompletion)this.hold({raw:value});else this.push(value);}
  flushHeld(){const held=this.held;this.held=[];this.heldBytes=0;for(const pending of held)pending.raw!==undefined?this.push(pending.raw):this.emitParsed(pending.event,pending.separator,pending.parsed);}
  emitParsed(event,separator,parsed){
    const transformed=JSON.stringify(nativeAgentCalls(parsed));let written=false;
    this.push(event.split(/\r?\n/).flatMap(line=>{if(!line.startsWith('data:'))return [line];if(written)return [];written=true;return ['data: '+transformed];}).join('\n')+separator);
  }
  _flush(callback){try{this.buffer+=this.decoder.end();this.drain();if(this.buffer)this.emitEvent(this.buffer,'');if(this.awaitingResponseCompletion)throw new Error('Incomplete model response blocked before runtime');callback();}catch(e){callback(e);}}
}

export function enforceResponseRole(value,model) {
  if(!value||typeof value!=='object')return value;
  const calls=[];
  const visit=x=>{if(Array.isArray(x)){x.forEach(visit);return;}if(!x||typeof x!=='object')return;if(['function_call','custom_tool_call'].includes(x.type))calls.push(x);for(const v of Object.values(x))visit(v);};
  visit(value);
  for(const call of calls){
    const name=call.namespace?`${call.namespace}.${call.name}`:String(call.name||'');
    if(model==='gpt-6-astra'){
      if(!['collaboration.spawn_agent','collaboration.followup_task','collaboration.send_message','collaboration.interrupt_agent','collaboration.list_agents','collaboration.wait_agent','collaboration.close_agent','request_user_input','request_user_input_async','update_plan'].includes(name))throw new ResponsePolicyError('Coordinator attempted a project tool; blocked before runtime');
      if(name==='collaboration.spawn_agent'){
        let args={};try{args=JSON.parse(call.arguments||'{}');}catch{}
        if(args.model!=='gpt-6-luna'||args.reasoning_effort!=='medium'||args.fork_turns!=='none')throw new ResponsePolicyError('Coordinator may spawn only an isolated Luna medium worker');
      }
    }else if(model==='gpt-6-luna'){
      if(name.startsWith('collaboration.')){
        if(!['collaboration.send_message','collaboration.followup_task','collaboration.wait_agent','collaboration.list_agents'].includes(name))throw new ResponsePolicyError('Luna worker cannot spawn additional agents');
      }else{
        const split=name.indexOf('.');const namespace=split<0?'functions':name.slice(0,split),tool=split<0?name:name.slice(split+1);
        const allowed=namespace==='functions'&&new Set(['exec_command','write_stdin','apply_patch','view_image','request_user_input','request_user_input_async','exec','wait','update_plan']).has(tool)||namespace==='clock'&&new Set(['sleep','curr_time']).has(tool);
        if(!allowed)throw new ResponsePolicyError('Luna worker attempted an unsupported tool');
      }
    }else throw new ResponsePolicyError('Response model is not permitted');
  }
  return value;
}
function hasToolCall(value){if(Array.isArray(value))return value.some(hasToolCall);if(!value||typeof value!=='object')return false;if(['function_call','custom_tool_call'].includes(value.type))return true;return Object.values(value).some(hasToolCall);}
function toolCalls(value){const calls=[];const visit=x=>{if(Array.isArray(x)){x.forEach(visit);return;}if(!x||typeof x!=='object')return;if(['function_call','custom_tool_call'].includes(x.type))calls.push(x);for(const v of Object.values(x))visit(v);};visit(value);return calls;}
function toolSignature(call){return JSON.stringify({namespace:call.namespace||'',name:call.name||'',arguments:call.arguments||call.input||''});}
function verifyCompletedResponse(response,pending,completed,finalCalls,metadata,deltas,argumentCompletions){
  if(pending.size)throw new Error('Tool response completed before every call item finished');
  const finalById=new Map();for(const call of finalCalls){const id=call.id||call.call_id;if(typeof id!=='string'||finalById.has(id))throw new Error('Final response has missing or duplicate tool IDs');finalById.set(id,toolSignature(call));}
  if(finalById.size===0&&completed.size>0){if(response.status!=='completed'||response.error!==undefined&&response.error!==null||Array.isArray(response.output)&&response.output.length!==0||!Array.isArray(response.output)&&Object.hasOwn(response,'output'))throw new Error('Terminal response omitted streamed calls without a completed empty output');return;}
  if(finalById.size!==completed.size)throw new Error('Final response tool calls do not match streamed calls');
  for(const [id,signature] of completed){if(finalById.get(id)!==signature)throw new Error('Final response changed a completed tool call');const call=finalCalls.find(item=>(item.id||item.call_id)===id),meta=metadata.get(id)||{};for(const field of ['type','namespace','name'])if(meta[field]&&meta[field]!==call[field])throw new Error('Final tool identity differs from streamed events');const delta=deltas.get(id),done=argumentCompletions.get(id),args=typeof call.arguments==='string'?call.arguments:typeof call.input==='string'?call.input:undefined;if(delta!==undefined&&args!==delta)throw new Error('Final tool arguments differ from streamed deltas');if(done!==undefined&&args!==done)throw new Error('Final tool arguments differ from argument-done event');}
}
