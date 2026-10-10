import {isIP} from 'node:net';
import {requestArchiveTransfer, type TransferRepository} from './archive-transfer.ts';

const LOOPBACK=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);

/** Internal one-shot maintenance requests are accepted only on the local socket and with the service key. */
export function isLocalArchiveOperator(remoteAddress:unknown,authorization:unknown,managerKey:string){
  const address=typeof remoteAddress==='string'?remoteAddress:'';
  return LOOPBACK.has(address)&&isIP(address)!==0&&authorization===`Bearer ${managerKey}`;
}

export type OperatorTransferContext={
  workspace_id:string;request_id:string;source_thread_id:string;status:'queued'|'preparing'|'completed'|'failed';
  new_thread_id:string|null;summary_request_id:string|null;source_archived:boolean;destination_archived:boolean;
  other_active_count:number;other_completed_count:number;
};

/** Validate one already-created transfer; this function never creates a chat or changes ownership/auth. */
export function validateOperatorTransferContext(context:OperatorTransferContext|undefined,expected:{workspaceId:string;sourceThreadId:string;requestId:string}){
  if(!context||context.workspace_id!==expected.workspaceId||context.source_thread_id!==expected.sourceThreadId||context.request_id!==expected.requestId)throw Object.assign(new Error('ARCHIVE_OPERATOR_TARGET_MISMATCH'),{code:'ARCHIVE_OPERATOR_TARGET_MISMATCH'});
  if(!context.source_archived||!context.new_thread_id)throw Object.assign(new Error('ARCHIVE_OPERATOR_STATE_UNSAFE'),{code:'ARCHIVE_OPERATOR_STATE_UNSAFE'});
  if(context.status!=='completed'&&(!context.destination_archived||!context.summary_request_id))throw Object.assign(new Error('ARCHIVE_OPERATOR_STATE_UNSAFE'),{code:'ARCHIVE_OPERATOR_STATE_UNSAFE'});
  if(context.other_active_count||context.other_completed_count)throw Object.assign(new Error('ARCHIVE_OPERATOR_SOURCE_ALREADY_HANDLED'),{code:'ARCHIVE_OPERATOR_SOURCE_ALREADY_HANDLED'});
  return context;
}

/** Run the existing failed-row CAS or recover a queued claim after a process interruption. */
export async function requestOperatorArchiveRetry(repo:TransferRepository,context:OperatorTransferContext,expected:{workspaceId:string;sourceThreadId:string;requestId:string},start:(workspaceId:string,requestId:string)=>Promise<unknown>|unknown){
  validateOperatorTransferContext(context,expected);
  if(context.status==='completed'||context.status==='preparing')return {status:context.status,sameDestination:true};
  if(!context.destination_archived||!context.summary_request_id)throw Object.assign(new Error('ARCHIVE_OPERATOR_STATE_UNSAFE'),{code:'ARCHIVE_OPERATOR_STATE_UNSAFE'});
  const transfer=await requestArchiveTransfer(repo,expected.workspaceId,expected.sourceThreadId,expected.requestId,start);
  return {status:transfer.status,sameDestination:transfer.new_thread_id===context.new_thread_id};
}
