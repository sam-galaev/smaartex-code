-- Validate old rows as well as future writes. This migration changes no names.
ALTER TABLE workspaces ADD CONSTRAINT workspace_name_valid
  CHECK (char_length(name) BETWEEN 1 AND 80 AND name ~ '[^[:space:]]');
