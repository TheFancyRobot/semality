BEGIN;

-- The read gateway can resolve a live login to its personal owner principal.
-- Existing collection RLS still decides which indexed messages it can search.
CREATE FUNCTION public.account_search_actor(session_digest bytea)
RETURNS TABLE (tenant_id uuid, principal_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT w.tenant_id, w.owner_id
  FROM user_sessions s
  JOIN user_accounts a ON a.id = s.user_id
  JOIN user_workspaces u ON u.user_id = a.id
  JOIN workspaces w ON w.tenant_id = u.tenant_id
  WHERE s.digest = session_digest
    AND a.disabled_at IS NULL
    AND s.expires_at > statement_timestamp()
    AND s.last_seen_at > statement_timestamp() - interval '30 minutes'
$$;
REVOKE ALL ON FUNCTION public.account_search_actor(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_search_actor(bytea) TO gateway_api;

COMMIT;
