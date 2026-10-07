CREATE TABLE IF NOT EXISTS users (
 id uuid PRIMARY KEY, username text UNIQUE NOT NULL CHECK (length(username) BETWEEN 3 AND 40),
 password_hash text NOT NULL, role text NOT NULL CHECK(role IN ('admin','user')),
 disabled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS user_sessions (
 id text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 csrf_token text NOT NULL, expires_at timestamptz NOT NULL, last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_by_user ON user_sessions(user_id);
CREATE TABLE IF NOT EXISTS workspaces (
 id uuid PRIMARY KEY, owner_user_id uuid NOT NULL REFERENCES users(id), name text NOT NULL,
 slug text NOT NULL, status text NOT NULL DEFAULT 'stopped', preview_port integer NOT NULL DEFAULT 3000 CHECK (preview_port BETWEEN 1024 AND 65535),
 preview_target text NOT NULL DEFAULT 'shell' CHECK(preview_target IN ('shell','agent')),
 idle_sleep boolean NOT NULL DEFAULT true, deleted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), last_active_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workspace_owner ON workspaces(owner_user_id);
CREATE INDEX IF NOT EXISTS workspace_activity ON workspaces(last_active_at) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS codex_threads (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces(id), codex_thread_id text NOT NULL,
 title text NOT NULL, model text, archived boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz NOT NULL DEFAULT now(), UNIQUE(workspace_id,codex_thread_id)
);
CREATE TABLE IF NOT EXISTS turn_requests (
 workspace_id uuid NOT NULL REFERENCES workspaces(id), request_id uuid NOT NULL, thread_id uuid NOT NULL REFERENCES codex_threads(id),
 status text NOT NULL, response jsonb, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id,request_id)
);
CREATE TABLE IF NOT EXISTS runtime_instances (
 workspace_id uuid PRIMARY KEY REFERENCES workspaces(id), shell_container text, agent_container text, started_at timestamptz, last_health_at timestamptz
);
CREATE TABLE IF NOT EXISTS preview_tickets (
 token_hash text PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces(id), user_id uuid NOT NULL REFERENCES users(id), session_id text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
 id uuid PRIMARY KEY, actor_user_id uuid REFERENCES users(id), event text NOT NULL,
 workspace_id uuid REFERENCES workspaces(id), safe_metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_created ON audit_log(created_at DESC);
