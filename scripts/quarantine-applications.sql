-- Offline restore only. Owners must issue replacement credentials after recovery.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog, public;
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('gateway_api','gateway_writer','gateway_dashboard')
        AND NOT rolcanlogin) <> 3 OR EXISTS (
      SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
        AND backend_type='client backend'
  ) THEN
    RAISE EXCEPTION 'Isolate the restore and disable all three runtime logins before retiring application grants';
  END IF;
END;
$$;
SELECT coalesce(sum(expire_mail(tenant_id,id)),0) AS expired_items
FROM accounts WHERE retention_days IS NOT NULL;
DELETE FROM access_grants g USING application_clients c
  WHERE (g.tenant_id,g.principal_id)=(c.tenant_id,c.id);
WITH revoked AS (
  UPDATE application_clients SET revoked_at=now(),version=version+1
    WHERE revoked_at IS NULL RETURNING *
)
INSERT INTO application_events (tenant_id,client_id,version,operation,account_ids,read_messages,expires_at)
  SELECT tenant_id,id,version,'revoke','{}',false,expires_at FROM revoked;
COMMIT;
