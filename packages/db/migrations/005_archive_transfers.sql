ALTER TABLE codex_threads ADD COLUMN internal_turn_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE archive_transfers (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  request_id uuid NOT NULL,
  source_thread_id uuid NOT NULL REFERENCES codex_threads(id),
  status text NOT NULL CHECK(status IN ('queued','preparing','completed','failed')),
  new_thread_id uuid REFERENCES codex_threads(id),
  prepare_turn_id text,
  summary_request_id uuid NOT NULL DEFAULT gen_random_uuid(),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,request_id)
);
CREATE UNIQUE INDEX archive_transfer_one_active_source ON archive_transfers(workspace_id,source_thread_id)
  WHERE status IN ('queued','preparing');
