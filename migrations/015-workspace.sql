BEGIN;
CREATE TABLE workspaces (
  tenant_id uuid PRIMARY KEY, owner_id uuid NOT NULL, name text NOT NULL DEFAULT 'My workspace',
  display_name text NOT NULL DEFAULT 'Mailbox owner', timezone text NOT NULL DEFAULT 'UTC', review_box text,
  FOREIGN KEY (tenant_id, owner_id) REFERENCES principals
);
CREATE TABLE workspace_tasks (
  tenant_id uuid NOT NULL REFERENCES workspaces, id uuid NOT NULL, name text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('any','gmail','hotmail')),
  read_filter text NOT NULL CHECK (read_filter IN ('any','read','unread')),
  days integer NOT NULL CHECK (days BETWEEN 1 AND 365), cadence text NOT NULL CHECK (cadence IN ('manual','daily','hourly')),
  enabled boolean NOT NULL, next_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id)
);
CREATE TABLE workspace_runs (
  tenant_id uuid NOT NULL REFERENCES workspaces, id uuid NOT NULL, task_id uuid NOT NULL, task_name text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('manual','scheduled')), matches integer NOT NULL,
  coverage text NOT NULL CHECK (coverage IN ('synced','partial','no_mailbox')), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id)
);
CREATE INDEX workspace_run_history ON workspace_runs (tenant_id,created_at DESC);
CREATE TABLE workspace_hooks (
  tenant_id uuid NOT NULL REFERENCES workspaces, id uuid NOT NULL, name text NOT NULL, enabled boolean NOT NULL,
  endpoint_box text NOT NULL, secret_box text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id)
);
CREATE TABLE workspace_deliveries (
  tenant_id uuid NOT NULL, id uuid NOT NULL, hook_id uuid NOT NULL,
  payload jsonb NOT NULL, state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','sending','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0, http_status integer, next_at timestamptz NOT NULL DEFAULT now(), lease uuid,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,hook_id) REFERENCES workspace_hooks ON DELETE CASCADE
);
CREATE INDEX workspace_delivery_queue ON workspace_deliveries (tenant_id,next_at) WHERE state IN ('queued','sending');
GRANT SELECT, INSERT, UPDATE, DELETE ON workspaces,workspace_tasks,workspace_runs,workspace_hooks,workspace_deliveries TO gateway_writer;
COMMIT;
