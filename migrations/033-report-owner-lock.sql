BEGIN;
-- Report finalization must fence account disablement and mapping changes.
-- The worker can take this lock without permission to update identity records.
CREATE FUNCTION public.lock_active_report_owner(tenant uuid)
RETURNS TABLE (owner uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT w.owner_id FROM public.user_workspaces u
  JOIN public.user_accounts a ON a.id = u.user_id
  JOIN public.workspaces w ON w.tenant_id = u.tenant_id
  WHERE u.tenant_id = tenant AND a.disabled_at IS NULL FOR SHARE OF a, u
$$;
REVOKE ALL ON FUNCTION public.lock_active_report_owner(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_active_report_owner(uuid) TO gateway_writer;
COMMIT;
