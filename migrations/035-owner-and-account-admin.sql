BEGIN;
ALTER TABLE user_accounts DROP CONSTRAINT user_accounts_global_role_check;
-- The first account owns this deployment. Older UI role grants are not a
-- source of ownership. Preserve account status, including disabled owners.
UPDATE user_accounts SET global_role = CASE WHEN id = (
  SELECT id FROM user_accounts ORDER BY created_at,id LIMIT 1
) THEN 'superadmin' ELSE 'admin' END;
ALTER TABLE user_accounts ALTER COLUMN global_role SET DEFAULT 'admin';
ALTER TABLE user_accounts ADD CONSTRAINT user_accounts_global_role_check
  CHECK (global_role IN ('admin','superadmin'));
CREATE UNIQUE INDEX deployment_primary_owner ON user_accounts(global_role) WHERE global_role='superadmin';

CREATE FUNCTION assign_first_account_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.identity_admin_lock();
  IF NOT EXISTS (SELECT FROM public.user_accounts WHERE global_role='superadmin') THEN
    NEW.global_role := 'superadmin';
  ELSE
    NEW.global_role := 'admin';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER assign_first_account_owner BEFORE INSERT ON user_accounts
  FOR EACH ROW EXECUTE FUNCTION assign_first_account_owner();
REVOKE INSERT, UPDATE, DELETE ON user_accounts FROM gateway_dashboard;
GRANT INSERT(id,username,password_hash), UPDATE(password_hash,disabled_at)
  ON user_accounts TO gateway_dashboard;

CREATE TABLE billing_contacts (
  scope_id uuid PRIMARY KEY REFERENCES workflow_scopes ON DELETE CASCADE,
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON billing_contacts TO gateway_dashboard;
COMMIT;
