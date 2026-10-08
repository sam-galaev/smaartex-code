import {subscriptionTools,outboundAgentCall} from './agent-compat.mjs';
// This is a fail-closed wire policy, independent of mutable project files.
export class WirePolicyError extends Error {
  constructor(message) { super(message); this.name = 'WirePolicyError'; }
}
const SKILL_CATALOG = /<skills_instructions(?:\s|>)/;
function instructionText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('\n') : '';
}
const TOOLS = {
  functions: new Set(['exec_command','write_stdin','apply_patch','update_plan','view_image','request_user_input','request_user_input_async','exec','wait']),
  clock: new Set(['sleep','curr_time']),
  collaboration: new Set(['spawn_agent','send_message','followup_task','interrupt_agent','list_agents','wait_agent','close_agent']),
};
function allowedName(name) {
  if(typeof name!=='string')return false;
  const parts=name.split('.');
  if(parts.length===1)return TOOLS.functions.has(name);
  return parts.length===2&&TOOLS[parts[0]]?.has(parts[1]);
}
const FORBIDDEN_FIELDS = ['background','conversation','max_output_tokens','max_tool_calls','metadata','moderation','multi_agent','prompt','prompt_cache_retention','safety_identifier','temperature','top_logprobs','top_p','truncation','user','previous_response_id'];
const LOCAL_INPUTS = new Set(['message','function_call','function_call_output','custom_tool_call','custom_tool_call_output','reasoning','compaction','additional_tools','web_search_call','agent_message']);
const RECOGNIZABLE_CREDENTIALS = /\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
export function validateResponseRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new WirePolicyError('Invalid request');
  // Reject the request intact; never log the match or silently rewrite code.
  if (RECOGNIZABLE_CREDENTIALS.test(JSON.stringify(body))) throw new WirePolicyError('Privacy policy violation: recognized GitHub credential or private key in request; remove it before retrying');
  if (body.store !== false || body.stream !== true || !Array.isArray(body.input)) throw new WirePolicyError('SIWC requires store:false, stream:true and input array');
  if (SKILL_CATALOG.test(instructionText(body.instructions))) throw new WirePolicyError('Privacy policy violation: automatic skills instructions');
  const names = [];
  function tool(t, namespace='functions') {
    if (!t || typeof t !== 'object') throw new WirePolicyError('Invalid tool');
    if(t.type==='namespace') {
      if(namespace!=='functions'||!Object.hasOwn(TOOLS,t.name)||!Array.isArray(t.tools))throw new WirePolicyError('Privacy policy violation: unsupported tool namespace');
      return t.tools.forEach(child=>{if(child.type==='namespace')throw new WirePolicyError('Nested tool namespace');tool(child,t.name);});
    }
    if(t.type==='web_search'||t.type==='web_search_preview'){names.push('web_search');return;}
    if (!['function','custom'].includes(t.type) || !TOOLS[namespace]?.has(t.name)) throw new WirePolicyError('Privacy policy violation: unsupported tool '+String(t.name||t.type));
    names.push(namespace==='functions'?t.name:namespace+'.'+t.name);
  }
  if (!Array.isArray(body.tools ?? [])) throw new WirePolicyError('Invalid tools');
  (body.tools ?? []).forEach(t=>tool(t));
  for (const input of body.input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new WirePolicyError('Invalid input item');
    if (input.type !== undefined && !LOCAL_INPUTS.has(input.type)) throw new WirePolicyError('Privacy policy violation: unsupported input item');
    if (input.type === undefined && !['user','assistant','developer'].includes(input.role)) throw new WirePolicyError('Invalid untyped message');
    if (input.type === 'additional_tools') {
      if (!Array.isArray(input.tools)) throw new WirePolicyError('Invalid additional tools');
      input.tools.forEach(t=>tool(t));
    }
    if (input.role === 'developer' && SKILL_CATALOG.test(instructionText(input.content))) throw new WirePolicyError('Privacy policy violation: automatic skills instructions');
    if (input.role === 'system') throw new WirePolicyError('SIWC does not accept system input messages');
    if (['function_call','custom_tool_call'].includes(input.type)) {
      const name = input.namespace ? input.namespace+"."+input.name : input.name;
      if (!allowedName(name)) throw new WirePolicyError('Privacy policy violation: unsupported historical tool');
    }
    if (['mcp_call','mcp_list_tools','mcp_approval_request','computer_call','image_generation_call','tool_search_call'].includes(input.type)) throw new WirePolicyError('Privacy policy violation: external context');
  }
  // The pinned client can add fields not accepted by the documented SIWC route.
  // Code Mode model metadata can omit hosted search even with web_search=live.
  // Supply the documented Responses tool on this SIWC route, never an internal
  // ChatGPT search endpoint. Account/model capability errors remain visible.
  // app-server persists V2 inter-agent messages, but SIWC accepts these only
  // as ordinary text messages. Preserve both participants and the full text;
  // never forward the internal metadata passthrough field to Responses.
  const filtered = {...body,input:body.input.map(item=>{
    if(item.type==='additional_tools')return {...item,tools:subscriptionTools(item.tools)};
    if(item.type!=='agent_message')return outboundAgentCall(item);
    // Codex wraps message parameters using its original encrypted schema even
    // when our developer-function alias returned plaintext. Unwrap that text;
    // real opaque encrypted values cannot be decoded by this broker.
    const content=typeof item.content==='string'?item.content:Array.isArray(item.content)?item.content.map(part=>{
      if(part.type==='input_text'&&typeof part.text==='string')return part.text;
      if(part.type==='encrypted_content'&&typeof part.encrypted_content==='string'&&!/^\s*gAAAA/.test(part.encrypted_content))return part.encrypted_content;
      throw new WirePolicyError('Legacy encrypted subagent messages cannot be replayed through SIWC. Start a new session; saved history is preserved.');
    }).join('\n'):'';
    if(!content||typeof item.author!=='string'||typeof item.recipient!=='string')throw new WirePolicyError('Invalid local agent message');
    return {type:'message',role:'user',content:[{type:'input_text',text:`Local agent message from ${item.author} to ${item.recipient}:\n${content}`}]};
  })};
  if(body.tools)filtered.tools=subscriptionTools(body.tools);
  if(names.some(name=>name.startsWith('collaboration.')))filtered.input.push({role:'developer',content:'Local agent tools are exposed as workspace_agents. Use workspace_agents for spawning, messaging and waiting for local subagents. All message parameters are ordinary plaintext. These tools have the same workspace isolation and limits as the local Codex collaboration tools.'});
  if(!names.includes('web_search')){filtered.tools=[...(filtered.tools||[]),{type:'web_search'}];names.push('web_search');}
  for (const key of FORBIDDEN_FIELDS) delete filtered[key];
  return {body: filtered, toolNames: [...new Set(names)].sort()};
}
