BEGIN;
ALTER TABLE report_tasks ADD COLUMN dispatch_after timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE report_runs ADD COLUMN queued_at timestamptz,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN attempt_started_at timestamptz;
UPDATE report_runs SET queued_at=least(occurrence,now());
ALTER TABLE report_runs ALTER COLUMN queued_at SET DEFAULT now(), ALTER COLUMN queued_at SET NOT NULL;

CREATE INDEX report_tasks_global_due ON report_tasks (next_at,tenant_id,id)
  WHERE enabled AND next_at IS NOT NULL;
CREATE INDEX report_runs_global_due ON report_runs (due,occurrence,tenant_id,task_id,id)
  WHERE state IN ('queued','running');
CREATE INDEX report_runs_active ON report_runs (tenant_id,due)
  WHERE state='running';
CREATE INDEX report_runs_pending_schedule ON report_runs (tenant_id,task_id,config_version)
  WHERE trigger='scheduled' AND state IN ('queued','running');
COMMIT;
