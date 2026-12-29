BEGIN;
-- A disable may be waiting on the claimed row. Never wait back on the account.
CREATE FUNCTION public.lock_index_owner(tenant uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT NOT EXISTS (SELECT FROM user_workspaces WHERE tenant_id=tenant) OR EXISTS (
    SELECT FROM user_workspaces w JOIN user_accounts a ON a.id=w.user_id
    WHERE w.tenant_id=tenant AND a.disabled_at IS NULL FOR SHARE OF a,w SKIP LOCKED
  )
$$;
REVOKE ALL ON FUNCTION public.lock_index_owner(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_index_owner(uuid) TO gateway_writer;

CREATE FUNCTION public.pause_indexing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE tenant uuid;
BEGIN
  SELECT tenant_id INTO tenant FROM user_workspaces WHERE user_id=NEW.id;
  IF tenant IS NULL THEN RETURN NULL; END IF;
  -- Return only live reservations. A timed-out final attempt stays exhausted.
  UPDATE messages SET category_lease=NULL,category_attempts=greatest(0,category_attempts-1)
    WHERE tenant_id=tenant AND category_labels IS NULL AND category_lease IS NOT NULL
      AND category_due>statement_timestamp();
  UPDATE messages SET attention_lease=NULL,attention_due=statement_timestamp()
    WHERE tenant_id=tenant AND attention_lease IS NOT NULL;
  UPDATE embedding_jobs SET lease_id=NULL,lease_until=NULL,attempts=greatest(0,attempts-1),
      last_error='embedding_source_changed'
    WHERE tenant_id=tenant AND lease_until>statement_timestamp();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.pause_indexing() FROM PUBLIC;
CREATE TRIGGER pause_owner_indexing AFTER UPDATE OF disabled_at ON user_accounts
  FOR EACH ROW WHEN (OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL)
  EXECUTE FUNCTION public.pause_indexing();
COMMIT;
