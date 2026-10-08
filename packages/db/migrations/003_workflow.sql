-- Existing conversations retain their previous execution behavior.
ALTER TABLE codex_threads ADD COLUMN mode text NOT NULL DEFAULT 'execute'
  CHECK (mode IN ('discuss','plan','execute'));
ALTER TABLE codex_threads ADD COLUMN draft text NOT NULL DEFAULT '';
ALTER TABLE codex_threads ADD COLUMN review_drafts jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(review_drafts) = 'array');
