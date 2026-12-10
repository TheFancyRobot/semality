BEGIN;
ALTER TABLE user_accounts DROP CONSTRAINT user_accounts_global_role_check;
UPDATE user_accounts SET global_role='superadmin' WHERE global_role='instance_admin';
ALTER TABLE user_accounts ADD CONSTRAINT user_accounts_global_role_check
  CHECK (global_role IN ('user','superadmin'));

CREATE TABLE system_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  public_signup boolean,
  multi_tenant boolean,
  inference_profile text NOT NULL DEFAULT 'default'
    CHECK (inference_profile ~ '^[a-z][a-z0-9_]{0,31}$')
);
INSERT INTO system_settings DEFAULT VALUES;
GRANT SELECT, UPDATE(public_signup,multi_tenant,inference_profile) ON system_settings TO gateway_dashboard;
GRANT SELECT(inference_profile) ON system_settings TO gateway_api,gateway_writer;
COMMIT;
