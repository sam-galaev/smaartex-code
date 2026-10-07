// This is a fail-closed wire policy, independent of mutable project files.
const LOCAL_TOOLS = new Set(['exec_command', 'write_stdin', 'apply_patch', 'update_plan', 'view_image', 'request_user_input']);
const FORBIDDEN_FIELDS = ['background','conversation','max_output_tokens','max_tool_calls','metadata','moderation','multi_agent','prompt','prompt_cache_retention','safety_identifier','temperature','top_logprobs','top_p','truncation','user','previous_response_id'];
const LOCAL_INPUTS = new Set(['message','function_call','function_call_output','custom_tool_call','custom_tool_call_output','reasoning','compaction','additional_tools']);
const RECOGNIZABLE_CREDENTIALS = /\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
export function validateResponseRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid request');
  // Reject the request intact; never log the match or silently rewrite code.
  if (RECOGNIZABLE_CREDENTIALS.test(JSON.stringify(body))) throw new Error('Privacy policy violation: recognized GitHub credential or private key in request; remove it before retrying');
  if (body.store !== false || body.stream !== true || !Array.isArray(body.input)) throw new Error('SIWC requires store:false, stream:true and input array');
  const names = [];
  function tool(t) {
    if (!t || typeof t !== 'object') throw new Error('Invalid tool');
    if (t.type === 'namespace' && t.name === 'functions' && Array.isArray(t.tools)) return t.tools.forEach(tool);
    if (!['function','custom'].includes(t.type) || !LOCAL_TOOLS.has(t.name)) throw new Error('Privacy policy violation: unsupported tool');
    names.push(t.name);
  }
  if (!Array.isArray(body.tools ?? [])) throw new Error('Invalid tools');
  (body.tools ?? []).forEach(tool);
  for (const input of body.input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid input item');
    if (input.type !== undefined && !LOCAL_INPUTS.has(input.type)) throw new Error('Privacy policy violation: unsupported input item');
    if (input.type === undefined && !['user','assistant','developer'].includes(input.role)) throw new Error('Invalid untyped message');
    if (input.type === 'additional_tools') {
      if (!Array.isArray(input.tools)) throw new Error('Invalid additional tools');
      input.tools.forEach(tool);
    }
    if (input.role === 'system') throw new Error('SIWC does not accept system input messages');
    if (['function_call','custom_tool_call'].includes(input.type)) {
      const name = String(input.name).replace(/^functions\./, '');
      if (!LOCAL_TOOLS.has(name)) throw new Error('Privacy policy violation: unsupported historical tool');
    }
    if (['mcp_call','mcp_list_tools','mcp_approval_request','web_search_call','computer_call','image_generation_call','tool_search_call'].includes(input.type)) throw new Error('Privacy policy violation: external context');
  }
  // The pinned client can add fields not accepted by the documented SIWC route.
  const filtered = {...body};
  for (const key of FORBIDDEN_FIELDS) delete filtered[key];
  return {body: filtered, toolNames: [...new Set(names)].sort()};
}
