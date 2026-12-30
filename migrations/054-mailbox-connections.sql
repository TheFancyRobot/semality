BEGIN;
-- A disconnected task must not silently switch to another account.
ALTER TABLE workspace_tasks ADD COLUMN account_id uuid;
UPDATE workspace_tasks t SET account_id=c.account_id FROM mailbox_connections c
  WHERE t.tenant_id=c.tenant_id AND t.provider=c.provider;
-- Existing rows keep their IDs, grants, encrypted data and sync checkpoints.
ALTER TABLE mailbox_connections
  DROP CONSTRAINT mailbox_connections_tenant_id_provider_key,
  ADD COLUMN name_box text,
  ADD COLUMN name_key uuid,
  ADD COLUMN source_key uuid,
  ADD CONSTRAINT mailbox_name_pair CHECK ((name_box IS NULL) = (name_key IS NULL)),
  ADD CONSTRAINT mailbox_name UNIQUE (tenant_id,name_key),
  ADD CONSTRAINT mailbox_source UNIQUE (tenant_id,provider,source_key);
-- Older clients can create only the single, unnamed connection.
CREATE UNIQUE INDEX mailbox_unnamed ON mailbox_connections(tenant_id,provider) WHERE name_box IS NULL;
COMMIT;
