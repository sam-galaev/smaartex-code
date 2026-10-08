import type { ClientInfo } from '../../../packages/codex-protocol/generated/ClientInfo.ts';
import type { InitializeResponse } from '../../../packages/codex-protocol/generated/InitializeResponse.ts';
import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import type { WebSocket } from 'ws';

const prohibited = ['apps','plugins','plugin_sharing','remote_plugin','memories','hooks','browser_use','browser_use_external','browser_use_full_cdp_access','in_app_browser','computer_use','goals','image_generation','skill_search','skill_mcp_dependency_install','tool_suggest','recommended_plugins','enable_mcp_apps','chronicle','external_agent_memory_import','workspace_dependencies','standalone_web_search','artifact','realtime_conversation'];

export class CodexBridge {
  docker: Docker;
  container: Docker.Container;
  onThread: (id:string)=>Promise<void>;
  stream: any;
  sequence=0;
  nextId=1;
  busy=false;
  activeTurns=new Set<string>();
  activeChildren=new Set<string>();
  version="";
  ready=false;
  closed=false;
  peers=new Set<WebSocket>();
  pending=new Map<number,{resolve:(x:any)=>void,reject:(e:Error)=>void,timer:NodeJS.Timeout}>();
  events: any[]=[];
  questions=new Map<string,any>();
  // Native thread/start has no rollout file until the first turn. Keep the actual
  // native response for that short interval; resuming it would incorrectly fail.
  freshThreads=new Map<string,any>();
  constructor(docker:Docker, container:Docker.Container,onThread:(id:string)=>Promise<void>) {
    this.docker=docker; this.container=container; this.onThread=onThread;
  }
  async start(allowInstructions:boolean) {
    const args=['codex','app-server','--strict-config','--listen','stdio://'];
    if(allowInstructions) args.push('-c','project_doc_max_bytes=32768');
    const exec=await this.container.exec({Cmd:['sh','-ec','mkdir -p /home/dev/.codex; cmp -s /etc/codex/config.toml /home/dev/.codex/config.toml || cp --remove-destination /etc/codex/config.toml /home/dev/.codex/config.toml; exec "$@"','codex',...args],AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:false,User:'1000:1000',WorkingDir:'/workspace'});
    this.stream=await exec.start({hijack:true,stdin:true});
    const out=new PassThrough(), err=new PassThrough();
    this.docker.modem.demuxStream(this.stream,out,err);
    // stderr can include private input/config: discard; diagnostics are structured RPC only.
    err.resume();
    let buffer='';
    out.on('data',(chunk)=>{
      buffer+=chunk.toString();
      if(buffer.length>16*1024*1024) {this.close();return;}
      let at;
      while((at=buffer.indexOf('\n'))>=0) {
        const line=buffer.slice(0,at);buffer=buffer.slice(at+1);
        try{this.receive(JSON.parse(line));}catch{this.close();}
      }
    });
    this.stream.on('error',()=>this.close());
    this.stream.on('end',()=>this.close());
    const clientInfo:ClientInfo={name:'smaartex-code',title:'Smaartex Code',version:'1.0.0'};
    const initialized:InitializeResponse=await this.call('initialize',{clientInfo,capabilities:{experimentalApi:true}});
    if(initialized.codexHome!=='/home/dev/.codex'||initialized.platformOs!=='linux')throw new Error('Privacy policy violation: unexpected Codex home or platform');
    this.stream.write(JSON.stringify({method:'initialized'})+'\n');
    await this.audit();
    this.ready=true;
  }
  receive(message:any) {
    if(message.id!==undefined && !message.method) {
      const waiter=this.pending.get(message.id);
      if(waiter){clearTimeout(waiter.timer);this.pending.delete(message.id);message.error?waiter.reject(new Error(message.error.message||'Codex request failed')):waiter.resolve(message.result);}
      return;
    }
    if(message.id!==undefined) {
      if(message.method==='item/tool/requestUserInput') {
        this.questions.set(String(message.id),message);
        const event={sequence:++this.sequence,method:'runtime/requestUserInput',params:{requestId:String(message.id),...message.params}};
        this.events.push(event);if(this.events.length>1000)this.events.shift();
        for(const peer of this.peers)if(peer.readyState===1)peer.send(JSON.stringify(event));
        return;
      }
      // Account login, dynamic tools, elicitation and approvals are never browser-delegated.
      this.stream.write(JSON.stringify({id:message.id,error:{code:-32601,message:'Server requests prohibited by runtime policy'}})+'\n');
      return;
    }
    if(message.method==='turn/started') {this.activeTurns.add(message.params?.turn?.id||message.params?.threadId);this.busy=true;if(message.params?.threadId)this.freshThreads.delete(message.params.threadId);}
    if(message.method==='turn/completed') {this.activeTurns.delete(message.params?.turn?.id||message.params?.threadId);this.busy=this.activeTurns.size>0||this.activeChildren.size>0;this.questions.clear();this.events=this.events.filter(x=>x.method!=='runtime/requestUserInput');}
    const item=message.params?.item;
    if((message.method==='item/started'||message.method==='item/completed')&&item?.type==='subAgentActivity'){
      if(item.kind==='started')this.activeChildren.add(item.agentThreadId);
      if(item.kind==='completed'||item.kind==='interrupted')this.activeChildren.delete(item.agentThreadId);
      this.busy=this.activeTurns.size>0||this.activeChildren.size>0;
    }
    if(message.method==='thread/started' && message.params?.thread?.id) void this.onThread(message.params.thread.id).catch(()=>this.close());
    // Account/config/analytics notifications are not a browser-facing channel.
    if(!/^(thread\/|turn\/|item\/|error$)/.test(message.method||''))return;
    const event={sequence:++this.sequence,method:message.method,params:message.params};
    this.events.push(event);if(this.events.length>1000)this.events.shift();
    const json=JSON.stringify(event);
    for(const peer of this.peers)if(peer.readyState===1)peer.send(json);
  }
  async call(method:string,params:any):Promise<any> {
    if(this.closed) return Promise.reject(new Error('Codex process disconnected'));
    if(method==='thread/resume') {
      let cursor: string|undefined;
      do {
        const loaded=await this.call('thread/loaded/list',{limit:100,...(cursor?{cursor}:{})});
        if(loaded.data?.includes(params.threadId))return this.freshThreads.get(params.threadId)||await this.call('thread/read',{threadId:params.threadId,includeTurns:true});
        cursor=loaded.nextCursor||undefined;
      }while(cursor);
    }
    if(method==='thread/read'&&this.freshThreads.has(params.threadId))return {thread:this.freshThreads.get(params.threadId).thread};
    const id=this.nextId++;
    const result:any=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('Codex RPC timeout'));},60000);
      this.pending.set(id,{resolve,reject,timer});
      this.stream.write(JSON.stringify({id,method,params})+'\n');
    });
    if(method==='thread/start'&&result.thread?.id)this.freshThreads.set(result.thread.id,result);
    if(method==='turn/start')this.freshThreads.delete(params.threadId);
    if(method==='thread/archive')this.freshThreads.delete(params.threadId);
    return result;
  }
  async audit() {
    const effective=await this.call('config/read',{cwd:'/workspace',includeLayers:false});
    const config=effective.config;
    if(!config || !['live','cached'].includes(config.web_search) || config.memories?.use_memories!==false || config.memories?.generate_memories!==false)throw new Error('Privacy policy violation: effective memory/search configuration');
    // Model metadata can enable V2 agents even with both multi-agent features off.
    // app-server's HostSkillProvider also bypasses skip_host_skill_discovery.
    if(config.agents?.enabled!==true || config.agents?.max_concurrent_threads_per_session!==4 || config.agents?.max_depth!==1 || config.skills?.include_instructions!==false || config.skills?.bundled?.enabled!==false)throw new Error('Privacy policy violation: effective agent/skill configuration');
    for(const name of prohibited)if(config.features?.[name]!==false)throw new Error('Privacy policy violation: unsupported feature '+name);
    if(config.features?.skip_host_skill_discovery!==true)throw new Error('Privacy policy violation: host skills');
    if(Object.keys(config.mcp_servers||{}).length)throw new Error('Privacy policy violation: MCP configuration');
    const mcp=await this.call('mcpServerStatus/list',{});
    if(!Array.isArray(mcp.data)||mcp.data.length)throw new Error('Privacy policy violation: active or unknown MCP server');
    const skills=await this.call('skills/list',{cwds:['/workspace'],forceReload:true});
    if(!Array.isArray(skills.data)||skills.data.length!==1||skills.data.some((entry:any)=>entry.cwd!=='/workspace'||!Array.isArray(entry.skills)||!Array.isArray(entry.errors)||entry.errors.length||entry.skills.some((skill:any)=>skill.enabled!==false)))throw new Error('Privacy policy violation: active or unknown skill registration');
    const requirements=await this.call('configRequirements/read',{});
    if(!requirements.requirements)throw new Error('Privacy policy violation: missing enforced requirements');
    const enforced=requirements.requirements;
    if(enforced.allowBrowserAndComputerUse!==false||enforced.allowAppshots!==false||enforced.allowRemoteControl!==false||enforced.modelProvider!=='smaartex_chatgpt'||!enforced.allowedWebSearchModes?.includes('live'))throw new Error('Privacy policy violation: enforced capabilities');
    const effectiveFeatures=await this.call('experimentalFeature/list',{limit:300});
    for(const name of prohibited){if(enforced.featureRequirements?.[name]!==false)throw new Error('Privacy policy violation: unmanaged feature '+name);const observed=effectiveFeatures.data?.find((x:any)=>x.name===name);if(!observed||observed.enabled!==false)throw new Error('Privacy policy violation: active or unknown feature '+name);}
    for(const name of ['multi_agent','multi_agent_v2','code_mode','code_mode_host','code_mode_only'])if(config.features?.[name]!==true||enforced.featureRequirements?.[name]!==true||effectiveFeatures.data?.find((x:any)=>x.name===name)?.enabled!==true)throw new Error('Runtime capability unavailable: '+name);
    if(effectiveFeatures.data?.find((x:any)=>x.name==='skip_host_skill_discovery')?.enabled!==true)throw new Error('Privacy policy violation: skill discovery active');
    return {verified:true,forbiddenFeatures:prohibited.length,mcpServers:0,enabledSkills:0};
  }
  respond(requestId:string,answers:any) {
    const request=this.questions.get(requestId);
    if(!request)throw new Error('Pending question not found');
    const safe:any={};
    for(const question of request.params.questions||[]){const answer=answers?.[question.id]?.answers;if(!Array.isArray(answer)||answer.length>10||answer.some((x:any)=>typeof x!=='string'||x.length>10000))throw new Error('Invalid question answer');safe[question.id]={answers:answer};}
    this.questions.delete(requestId);this.events=this.events.filter(x=>!(x.method==='runtime/requestUserInput'&&x.params.requestId===requestId));this.stream.write(JSON.stringify({id:request.id,result:{answers:safe}})+'\n');
    return {answered:true};
  }
  attach(peer:WebSocket,after=0) {
    this.peers.add(peer);
    peer.send(JSON.stringify({sequence:this.sequence,method:'runtime/connected',params:{busy:this.busy}}));
    for(const event of this.events)if(event.sequence>after)peer.send(JSON.stringify(event));
    peer.on('close',()=>this.peers.delete(peer));
    peer.on('message',(raw)=>{try{const x=JSON.parse(raw.toString());if(x.type==='replay'&&Number.isSafeInteger(x.after))for(const e of this.events)if(e.sequence>x.after)peer.send(JSON.stringify(e));}catch{peer.close(1008);}});
  }
  close(code=1012,reason='Codex process restarted') {
    if(this.closed)return;this.closed=true;this.ready=false;this.busy=false;this.activeTurns.clear();this.activeChildren.clear();
    this.stream?.destroy();
    for(const waiter of this.pending.values()){clearTimeout(waiter.timer);waiter.reject(new Error('Codex process disconnected'));}this.pending.clear();
    for(const peer of this.peers)peer.close(code,reason);this.peers.clear();
  }
}
