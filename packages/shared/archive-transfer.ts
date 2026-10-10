export type TransferStatus = 'queued'|'preparing'|'completed'|'failed';
export type ArchiveTransfer = {workspace_id:string;request_id:string;source_thread_id:string;status:TransferStatus;new_thread_id?:string|null;error?:string|null};
export type TransferRepository = {
  findByRequest(workspaceId:string,requestId:string):Promise<ArchiveTransfer|undefined>;
  insertQueued(workspaceId:string,requestId:string,sourceThreadId:string):Promise<ArchiveTransfer|undefined>;
  findActiveBySource(workspaceId:string,sourceThreadId:string):Promise<ArchiveTransfer|undefined>;
  retryFailed(workspaceId:string,requestId:string):Promise<ArchiveTransfer|undefined>;
};

/** Idempotent API decision shared by the authenticated route and its fixture tests. */
export async function requestArchiveTransfer(repo:TransferRepository,workspaceId:string,sourceThreadId:string,requestId:string,start:(workspaceId:string,requestId:string)=>Promise<unknown>|unknown){
  let job=await repo.findByRequest(workspaceId,requestId);
  if(job&&job.source_thread_id!==sourceThreadId)throw Object.assign(new Error('Request ID уже использован для другого архива'),{statusCode:409});
  if(!job){
    job=await repo.insertQueued(workspaceId,requestId,sourceThreadId);
    if(!job)job=await repo.findByRequest(workspaceId,requestId)||await repo.findActiveBySource(workspaceId,sourceThreadId);
  }
  if(!job)throw new Error('Archive transfer claim was lost');
  if(job.source_thread_id!==sourceThreadId)throw Object.assign(new Error('Request ID уже использован для другого архива'),{statusCode:409});
  if(job.status==='failed'){
    const retry=await repo.retryFailed(workspaceId,job.request_id);
    if(retry){job=retry;void Promise.resolve(start(workspaceId,job.request_id)).catch(()=>{});return job;}
    job=await repo.findActiveBySource(workspaceId,sourceThreadId)||job;
  }else if(job.status==='queued')void Promise.resolve(start(workspaceId,job.request_id)).catch(()=>{});
  return job;
}

/** History sent to the Luna summary child excludes tool output, commands, and logs. */
export function archivedText(thread:any){
  const lines:string[]=[];
  for(const turn of thread?.turns||[])for(const item of turn.items||[]){
    if(item.type!=='userMessage'&&item.type!=='agentMessage'&&item.type!=='plan')continue;
    const text=typeof item.text==='string'?item.text:Array.isArray(item.content)?item.content.map((part:any)=>part.text||'').join('\n'):'';
    if(text.trim())lines.push(`${item.type==='userMessage'?'User':'Assistant'}:\n${text.trim()}`);
  }
  return lines.join('\n\n');
}

export function splitArchiveText(text:string,size=30000){const parts:string[]=[];let part='';for(const char of text){if(part.length+char.length>size&&part){parts.push(part);part='';}part+=char;}if(part)parts.push(part);return parts;}
export function resumedThreadId(result:any,currentId:string){return typeof result?.thread?.id==='string'?result.thread.id:currentId;}

export async function reusablePreparationTurn(turns:any[],summaryForTurn:(turn:any)=>Promise<string|null>){
  const candidates=[...(turns||[])].reverse().filter((turn:any)=>(turn.items||[]).some((item:any)=>item.type==='userMessage'&&String(item.text||'').startsWith('Archive context preparation.')));
  for(const turn of candidates){
    if(turn.status==='inProgress')return {turn,summary:null};
    if(turn.status==='completed'){const summary=await summaryForTurn(turn);if(summary)return {turn,summary};}
  }
  return null;
}

export function recoverPreparationTurn(turns:any[]){
  return [...(turns||[])].reverse().find((turn:any)=>{
    if(!(turn.items||[]).some((item:any)=>item.type==='userMessage'&&String(item.text||'').startsWith('Archive context preparation.')))return false;
    return turn.status==='inProgress'||turn.status==='completed'&&summaryFromPreparationTurn(turn)!==null;
  });
}

/** Child transcript IDs persisted by Codex in the completed native parent turn. */
export function completedChildThreadIds(turn:any):string[]{
  if(!turn||turn.status!=='completed')return [];
  const ids:string[]=(Array.isArray(turn.items)?turn.items:[]).flatMap((candidate:unknown):string[]=>{
    if(!candidate||typeof candidate!=='object')return [];
    const item=candidate as Record<string,unknown>;
    return item.type==='subAgentActivity'&&item.kind==='completed'&&typeof item.agentThreadId==='string'?[item.agentThreadId]:[];
  });
  return [...new Set<string>(ids)];
}

/** Accept prep-turn text only when the parent turn records a completed native child. */
export function summaryFromPreparationTurn(turn:any):string|null{
  if(!turn||turn.status!=='completed'||completedChildThreadIds(turn).length===0)return null;
  const summary=(turn.items||[]).filter((item:any)=>item.type==='agentMessage').map((item:any)=>String(item.text||'')).map((text:string)=>text.match(/<archive_summary>\s*([\s\S]*?)\s*<\/archive_summary>/)?.[1]?.trim()).find(Boolean)||null;
  if(!summary||summary.length>12000||summary.includes('```'))return null;
  return summary;
}

/** Read a tagged summary from the Luna child's own transcript, never root output. */
export function summaryFromAgentThread(thread:any):string|null{
  const summary=(thread?.turns||[]).flatMap((turn:any)=>turn.items||[]).filter((item:any)=>item.type==='agentMessage').map((item:any)=>String(item.text||'')).map((text:string)=>text.match(/<archive_summary>\s*([\s\S]*?)\s*<\/archive_summary>/)?.[1]?.trim()).find(Boolean)||null;
  if(!summary||summary.length>12000||summary.includes('```'))return null;
  return summary;
}
