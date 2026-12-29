BEGIN;
ALTER FUNCTION public.authenticate(text) SET search_path=pg_catalog,public,pg_temp;
ALTER FUNCTION public.charge_application(text,integer,integer) SET search_path=pg_catalog,public,pg_temp;
ALTER FUNCTION public.withdraw_application_scope() SET search_path=pg_catalog,public,pg_temp;
ALTER FUNCTION public.retire_applications() SET search_path=pg_catalog,public,pg_temp;

-- Scope edits and provider deletes can remove the source before the next expiry sweep.
CREATE FUNCTION forget_staged_reviews() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  DELETE FROM review_archive_staging s USING user_sessions u,user_workspaces w,discarded i
    WHERE s.session_digest=u.digest AND w.user_id=u.user_id
      AND (w.tenant_id,s.bucket)=(i.tenant_id,i.account_id)
      AND ((s.kind IN ('message','label') AND s.id=i.id) OR (s.kind='thread' AND s.id=i.thread_id));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION forget_staged_reviews() FROM PUBLIC;
CREATE TRIGGER discard_staged_reviews AFTER DELETE ON private_review_items
  REFERENCING OLD TABLE AS discarded FOR EACH STATEMENT EXECUTE FUNCTION forget_staged_reviews();

CREATE FUNCTION forget_staged_report() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.envelope IS NOT DISTINCT FROM OLD.envelope THEN RETURN NULL; END IF;
  DELETE FROM review_archive_staging s USING user_sessions u,user_workspaces w
    WHERE s.session_digest=u.digest AND w.user_id=u.user_id AND w.tenant_id=OLD.tenant_id
      AND s.kind='report' AND (s.bucket,s.id)=(OLD.task_id,OLD.id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION forget_staged_report() FROM PUBLIC;
CREATE TRIGGER discard_staged_report AFTER DELETE OR UPDATE OF envelope ON report_runs
  FOR EACH ROW WHEN (OLD.envelope IS NOT NULL) EXECUTE FUNCTION forget_staged_report();
COMMIT;
