import {Transform} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';
// SIWC supports developer functions. Reserved collaboration schemas require an
// encrypted format that this route cannot replay. Plaintext aliases keep the
// official app-server responsible for execution, lifecycle and isolation.
export const AGENT_NAMESPACE='workspace_agents';
export function subscriptionTools(tools,namespace='functions') {
  return tools.map(t=>{
    if(t.type==='namespace')return {...t,name:t.name==='collaboration'?AGENT_NAMESPACE:t.name,tools:subscriptionTools(t.tools,t.name)};
    if(namespace!=='collaboration'||!['spawn_agent','followup_task','send_message'].includes(t.name))return t;
    const schema=t.parameters?.properties?.message;if(!schema)return t;
    const {encrypted,...plainMessage}=schema;
    return {...t,parameters:{...t.parameters,properties:{...t.parameters.properties,message:plainMessage}}};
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
export class AgentNamespaceSseAdapter extends Transform {
  decoder=new StringDecoder('utf8');buffer='';
  _transform(chunk,encoding,callback){try{this.buffer+=this.decoder.write(chunk);this.drain();callback();}catch(e){callback(e);}}
  drain(){
    let match;while((match=/\r?\n\r?\n/.exec(this.buffer))){const event=this.buffer.slice(0,match.index),separator=match[0];this.buffer=this.buffer.slice(match.index+separator.length);this.emitEvent(event,separator);}
    if(this.buffer.length>8*1024*1024)throw Error('Oversized SSE event');
  }
  emitEvent(event,separator){
    const lines=event.split(/\r?\n/),data=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).replace(/^ /,'')).join('\n');
    if(!data||data==='[DONE]'){this.push(event+separator);return;}
    let parsed;try{parsed=JSON.parse(data);}catch{this.push(event+separator);return;}
    const transformed=JSON.stringify(nativeAgentCalls(parsed));let written=false;
    this.push(lines.flatMap(line=>{if(!line.startsWith('data:'))return [line];if(written)return [];written=true;return ['data: '+transformed];}).join('\n')+separator);
  }
  _flush(callback){try{this.buffer+=this.decoder.end();this.drain();if(this.buffer)this.emitEvent(this.buffer,'');callback();}catch(e){callback(e);}}
}
