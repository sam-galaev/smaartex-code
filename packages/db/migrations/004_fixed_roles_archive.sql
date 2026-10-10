ALTER TABLE codex_threads ADD COLUMN planning boolean NOT NULL DEFAULT false;
ALTER TABLE codex_threads ADD COLUMN policy_version integer NOT NULL DEFAULT 0;
ALTER TABLE codex_threads ADD COLUMN archive_context jsonb;
ALTER TABLE codex_threads DROP COLUMN mode;
-- Conversations created before fixed model roles cannot safely be resumed.
UPDATE codex_threads SET archived=true, policy_version=0;
