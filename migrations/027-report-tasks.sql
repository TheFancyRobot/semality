BEGIN;
CREATE TABLE report_tasks (
  tenant_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  id uuid NOT NULL,
  account_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  folder_version bigint NOT NULL,
  config_version integer NOT NULL DEFAULT 1,
  config_box text NOT NULL,
  enabled boolean NOT NULL,
  next_at timestamptz,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,account_id) REFERENCES accounts ON DELETE CASCADE
);
CREATE INDEX report_tasks_due ON report_tasks (tenant_id,next_at) WHERE enabled;
CREATE TABLE report_runs (
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  id uuid NOT NULL,
  grant_id uuid NOT NULL,
  config_version integer NOT NULL,
  occurrence timestamptz NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('manual','scheduled')),
  calendar jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','complete','partial','failed')),
  attempts integer NOT NULL DEFAULT 0,
  due timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  finished_at timestamptz,
  error_code text,
  key_id text,
  snapshot_box text,
  envelope text,
  PRIMARY KEY (tenant_id,task_id,id),
  FOREIGN KEY (tenant_id,task_id) REFERENCES report_tasks ON DELETE CASCADE,
  UNIQUE (tenant_id,task_id,trigger,occurrence)
);
CREATE INDEX report_runs_due ON report_runs (tenant_id,due) WHERE state IN ('queued','running');
GRANT SELECT,INSERT,UPDATE,DELETE ON report_tasks,report_runs TO gateway_writer;
COMMIT;
