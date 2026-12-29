BEGIN;
-- A report can still have a staged copy from before its envelope was cleared.
CREATE OR REPLACE TRIGGER discard_staged_report AFTER DELETE OR UPDATE OF envelope ON report_runs
  FOR EACH ROW EXECUTE FUNCTION forget_staged_report();
DELETE FROM review_archive_staging s USING user_sessions u,user_workspaces w
  WHERE s.kind='report' AND s.session_digest=u.digest AND w.user_id=u.user_id
    AND NOT EXISTS (SELECT FROM report_runs r
      WHERE (r.tenant_id,r.task_id,r.id)=(w.tenant_id,s.bucket,s.id) AND r.envelope IS NOT NULL);

ALTER TABLE embedding_jobs DROP CONSTRAINT embedding_jobs_last_error_check,
  ADD CONSTRAINT embedding_jobs_last_error_check CHECK (last_error IN (
    'inference_unavailable','invalid_payload','embedding_source_changed','embedding_check_unavailable'
  ));

-- An expired lease is unfinished work even on its final reserved attempt.
DROP INDEX messages_category_due;
CREATE INDEX messages_category_due ON messages(category_due,received_at DESC,id)
  WHERE category_labels IS NULL AND (category_attempts<5 OR category_lease IS NOT NULL);
COMMIT;
