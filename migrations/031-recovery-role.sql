BEGIN;
DO $role$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway_dashboard') THEN
    CREATE ROLE gateway_dashboard NOLOGIN INHERIT;
  END IF;
END;
$role$;
GRANT gateway_writer TO gateway_dashboard;
ALTER ROLE gateway_dashboard SET statement_timeout = '5s';
ALTER ROLE gateway_dashboard SET idle_in_transaction_session_timeout = '20s';

GRANT SELECT, INSERT, UPDATE, DELETE ON user_accounts, user_workspaces,
  user_sessions, user_invites, user_recovery, identity_rate_limits, identity_events
  TO gateway_dashboard;
REVOKE ALL ON user_accounts, user_workspaces, user_sessions, user_invites,
  user_recovery, identity_rate_limits, identity_events, review_recovery_wraps
  FROM gateway_writer;
-- Workers resolve active owners and organization sources without accessing identity secrets.
GRANT SELECT (id, disabled_at) ON user_accounts TO gateway_writer;
GRANT SELECT ON user_workspaces TO gateway_writer;

DROP POLICY operator_recovery_wrap ON review_recovery_wraps;
REVOKE EXECUTE ON FUNCTION public.managed_review_key(bytea),
  public.write_managed_review_key(bytea, jsonb), public.recovery_digest(text),
  public.identity_admin_lock() FROM gateway_writer;
GRANT EXECUTE ON FUNCTION public.managed_review_key(bytea),
  public.write_managed_review_key(bytea, jsonb), public.identity_admin_lock()
  TO gateway_dashboard;

CREATE FUNCTION public.recovery_key_status(actor uuid)
RETURNS TABLE (has_key boolean, key_id text, wrap_version text, has_wrap boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT k.key_id IS NOT NULL, k.key_id, k.wrap_version::text,
    w.kit_version IS NOT NULL AND w.kit_version = r.version
  FROM public.user_workspaces u
  LEFT JOIN public.review_keys k
    ON (k.tenant_id, k.principal_id) = (u.tenant_id, u.review_principal_id)
  LEFT JOIN public.review_recovery_wraps w ON w.user_id = u.user_id
  JOIN public.user_recovery r ON r.user_id = u.user_id
  WHERE u.user_id = actor
$$;
REVOKE ALL ON FUNCTION public.recovery_key_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.recovery_key_status(uuid) TO gateway_dashboard;
COMMIT;
