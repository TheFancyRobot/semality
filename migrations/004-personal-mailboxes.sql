BEGIN;
ALTER TABLE accounts ADD COLUMN index_epoch bigint NOT NULL DEFAULT 0;

-- Only the synchronization process has both writer credentials and the OAuth encryption key.
CREATE TABLE mailbox_connections (
  tenant_id uuid NOT NULL, account_id uuid NOT NULL, collection_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('gmail', 'hotmail')),
  refresh_box text NOT NULL, cursor_box text, round_started_at timestamptz, lease_id uuid, lease_until timestamptz,
  PRIMARY KEY (tenant_id, account_id), UNIQUE (tenant_id, provider),
  FOREIGN KEY (tenant_id, account_id, collection_id) REFERENCES collections,
  CHECK ((lease_id IS NULL) = (lease_until IS NULL))
);
GRANT SELECT, INSERT, UPDATE, DELETE ON mailbox_connections TO gateway_writer;
COMMIT;
