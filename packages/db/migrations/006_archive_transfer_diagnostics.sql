ALTER TABLE archive_transfers
  ADD COLUMN failure_stage text,
  ADD COLUMN failure_code text,
  ADD CONSTRAINT archive_transfer_failure_stage_valid CHECK (
    failure_stage IS NULL OR failure_stage IN (
      'source_read','artifact_prepare','artifact_access','destination_create',
      'destination_resume','prep_turn_start','summary_read','child_wait',
      'summary_validate','summary_submit','database_finalize','service_restart'
    )
  ),
  ADD CONSTRAINT archive_transfer_failure_code_valid CHECK (
    failure_code IS NULL OR failure_code IN (
      'ARCHIVE_SOURCE_READ_FAILED','ARCHIVE_HISTORY_EMPTY',
      'ARCHIVE_ARTIFACT_PREPARATION_FAILED','ARCHIVE_ARTIFACT_UNREADABLE',
      'ARCHIVE_ARTIFACT_PATH_UNSAFE','ARCHIVE_DESTINATION_CREATE_FAILED',
      'ARCHIVE_DESTINATION_RESUME_FAILED','ARCHIVE_PREP_TURN_START_FAILED',
      'ARCHIVE_CHILD_SUMMARY_READ_FAILED','ARCHIVE_CHILD_FAILED',
      'ARCHIVE_CHILD_INCOMPLETE','ARCHIVE_CHILD_TIMEOUT',
      'ARCHIVE_SUMMARY_INVALID','ARCHIVE_SUMMARY_HANDOFF_FAILED',
      'ARCHIVE_FINALIZE_FAILED','ARCHIVE_SERVICE_RESTARTED'
    )
  );
