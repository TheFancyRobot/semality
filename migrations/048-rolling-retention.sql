BEGIN;
ALTER TABLE accounts ADD COLUMN retention_days integer CHECK (retention_days BETWEEN 1 AND 36500);
ALTER TABLE mailbox_connections ADD COLUMN retention_lease_id uuid;
-- A pre-upgrade worker knows the fixed history start but cannot apply the rolling floor.
CREATE FUNCTION check_retention_lease() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF NEW.retention_lease_id IS DISTINCT FROM NEW.lease_id AND EXISTS (
    SELECT FROM accounts WHERE (tenant_id,id)=(NEW.tenant_id,NEW.account_id) AND retention_days IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'retention-aware worker required' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER retention_lease BEFORE UPDATE OF lease_id ON mailbox_connections
  FOR EACH ROW WHEN (NEW.lease_id IS NOT NULL) EXECUTE FUNCTION check_retention_lease();
ALTER TABLE messages ADD COLUMN retention_until timestamptz;
ALTER TABLE private_review_items ADD COLUMN retention_until timestamptz;
ALTER TABLE report_runs ADD COLUMN retention_until timestamptz;
CREATE INDEX message_expiry ON messages(tenant_id,account_id,retention_until) WHERE retention_until IS NOT NULL;
CREATE INDEX private_expiry ON private_review_items(tenant_id,account_id,retention_until) WHERE retention_until IS NOT NULL;
CREATE INDEX report_expiry ON report_runs(tenant_id,task_id,retention_until) WHERE retention_until IS NOT NULL;

CREATE FUNCTION retained_history_start(fixed date, days integer) RETURNS date LANGUAGE sql STABLE AS $$
  SELECT greatest(fixed,(statement_timestamp() AT TIME ZONE 'UTC')::date - days + 1)
$$;
CREATE FUNCTION mail_deadline(received timestamptz, days integer) RETURNS timestamptz LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT ((received AT TIME ZONE 'UTC')::date + days)::timestamp AT TIME ZONE 'UTC'
$$;
CREATE FUNCTION stamp_mail_deadline() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  SELECT mail_deadline(NEW.received_at,a.retention_days) INTO NEW.retention_until
    FROM accounts a WHERE (a.tenant_id,a.id)=(NEW.tenant_id,NEW.account_id);
  RETURN NEW;
END $$;
CREATE TRIGGER indexed_deadline BEFORE INSERT OR UPDATE OF received_at ON messages
  FOR EACH ROW EXECUTE FUNCTION stamp_mail_deadline();
CREATE TRIGGER private_deadline BEFORE INSERT OR UPDATE OF received_at ON private_review_items
  FOR EACH ROW EXECUTE FUNCTION stamp_mail_deadline();

-- Withhold expired rows even while the watcher or provider is unavailable.
CREATE POLICY retained_messages ON messages AS RESTRICTIVE FOR SELECT TO gateway_api,gateway_writer
  USING (retention_until IS NULL OR retention_until>statement_timestamp());
CREATE POLICY retained_reviews ON private_review_items AS RESTRICTIVE FOR SELECT TO gateway_api,gateway_writer
  USING (retention_until IS NULL OR retention_until>statement_timestamp());

-- The writer cannot see expired sources under RLS. Only remove expired data, under the sync lock.
CREATE FUNCTION expire_mail(tenant uuid, mailbox uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE removed integer; private_count integer; reports integer;
BEGIN
  PERFORM 1 FROM mailbox_connections WHERE (tenant_id,account_id)=(tenant,mailbox) FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  DELETE FROM review_archive_staging s USING user_sessions u,user_workspaces w
    WHERE s.session_digest=u.digest AND w.user_id=u.user_id AND w.tenant_id=tenant AND (
      (s.bucket=mailbox AND EXISTS (SELECT FROM private_review_items i
        WHERE (i.tenant_id,i.account_id)=(tenant,mailbox) AND i.retention_until<=statement_timestamp()
          AND (s.kind IN ('message','label') AND i.id=s.id OR s.kind='thread' AND i.thread_id=s.id)))
      OR (s.kind='report' AND EXISTS (SELECT FROM report_runs r JOIN report_tasks t
        ON (t.tenant_id,t.id)=(r.tenant_id,r.task_id) WHERE (t.tenant_id,t.account_id)=(tenant,mailbox)
          AND (r.task_id,r.id)=(s.bucket,s.id) AND r.retention_until<=statement_timestamp())));
  UPDATE report_runs r SET envelope=NULL,snapshot_box=NULL,key_id=NULL,retention_until=NULL
    FROM report_tasks t WHERE (t.tenant_id,t.id)=(r.tenant_id,r.task_id)
    AND (t.tenant_id,t.account_id)=(tenant,mailbox) AND r.retention_until<=statement_timestamp();
  GET DIAGNOSTICS reports = ROW_COUNT;
  DELETE FROM members b USING messages m
    WHERE (b.tenant_id,b.account_id,b.message_id)=(m.tenant_id,m.account_id,m.id)
      AND (m.tenant_id,m.account_id)=(tenant,mailbox) AND m.retention_until<=statement_timestamp();
  DELETE FROM messages WHERE (tenant_id,account_id)=(tenant,mailbox) AND retention_until<=statement_timestamp();
  GET DIAGNOSTICS removed = ROW_COUNT;
  DELETE FROM private_review_items WHERE (tenant_id,account_id)=(tenant,mailbox) AND retention_until<=statement_timestamp();
  GET DIAGNOSTICS private_count = ROW_COUNT;
  IF removed+private_count>0 THEN
    UPDATE accounts SET index_epoch=index_epoch+1 WHERE (tenant_id,id)=(tenant,mailbox);
  END IF;
  RETURN removed+private_count+reports;
END $$;
REVOKE ALL ON FUNCTION expire_mail(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION expire_mail(uuid,uuid) TO gateway_writer;

-- A wider window may reimport from the provider, never unhide an old local copy.
CREATE FUNCTION change_mail_deadlines() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  UPDATE messages SET retention_until=mail_deadline(received_at,NEW.retention_days)
    WHERE (tenant_id,account_id)=(NEW.tenant_id,NEW.id) AND (retention_until IS NULL OR retention_until>statement_timestamp());
  UPDATE private_review_items SET retention_until=mail_deadline(received_at,NEW.retention_days)
    WHERE (tenant_id,account_id)=(NEW.tenant_id,NEW.id) AND (retention_until IS NULL OR retention_until>statement_timestamp());
  UPDATE report_runs r SET retention_until=statement_timestamp() FROM report_tasks t
    WHERE (t.tenant_id,t.id)=(r.tenant_id,r.task_id) AND (t.tenant_id,t.account_id)=(NEW.tenant_id,NEW.id)
      AND r.envelope IS NOT NULL;
  PERFORM expire_mail(NEW.tenant_id,NEW.id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION change_mail_deadlines() FROM PUBLIC;
CREATE TRIGGER new_retention AFTER UPDATE OF retention_days ON accounts
  FOR EACH ROW WHEN (OLD.retention_days IS DISTINCT FROM NEW.retention_days) EXECUTE FUNCTION change_mail_deadlines();
COMMIT;
