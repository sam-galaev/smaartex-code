const stages=new Set(['source_read','artifact_prepare','artifact_access','destination_create','destination_resume','prep_turn_start','summary_read','child_wait','summary_validate','summary_submit','database_finalize','service_restart']);
const codes=new Set(['ARCHIVE_SOURCE_READ_FAILED','ARCHIVE_HISTORY_EMPTY','ARCHIVE_ARTIFACT_PREPARATION_FAILED','ARCHIVE_ARTIFACT_UNREADABLE','ARCHIVE_ARTIFACT_PATH_UNSAFE','ARCHIVE_DESTINATION_CREATE_FAILED','ARCHIVE_DESTINATION_RESUME_FAILED','ARCHIVE_PREP_TURN_START_FAILED','ARCHIVE_CHILD_SUMMARY_READ_FAILED','ARCHIVE_CHILD_FAILED','ARCHIVE_CHILD_INCOMPLETE','ARCHIVE_CHILD_TIMEOUT','ARCHIVE_SUMMARY_INVALID','ARCHIVE_SUMMARY_HANDOFF_FAILED','ARCHIVE_FINALIZE_FAILED','ARCHIVE_SERVICE_RESTARTED']);

/** Return only the persisted allowlisted diagnostic tuple; never pass provider or exception text through. */
export function safeArchiveFailureMetadata(stage:string,code:string,managerCode?:unknown){
  if(managerCode==='ARCHIVE_ARTIFACT_UNREADABLE')return {stage:'artifact_access',code:'ARCHIVE_ARTIFACT_UNREADABLE'};
  if(managerCode==='ARCHIVE_ARTIFACT_PATH_UNSAFE')return {stage:'artifact_prepare',code:'ARCHIVE_ARTIFACT_PATH_UNSAFE'};
  return {stage:stages.has(stage)?stage:'source_read',code:codes.has(code)?code:'ARCHIVE_SOURCE_READ_FAILED'};
}
