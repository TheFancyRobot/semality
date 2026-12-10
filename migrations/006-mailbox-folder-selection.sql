BEGIN;
-- NULL preserves the historical "all eligible folders" policy for existing accounts.
ALTER TABLE mailbox_connections
  ADD COLUMN folder_selection_box text,
  ADD COLUMN folder_version bigint NOT NULL DEFAULT 0,
  ADD COLUMN folder_reconciling boolean NOT NULL DEFAULT false,
  ADD COLUMN scoped_lease_id uuid,
  ADD CONSTRAINT scoped_worker_required CHECK (
    folder_version = 0 OR lease_id IS NULL OR
    (scoped_lease_id IS NOT NULL AND lease_id = scoped_lease_id)
  );

-- Only account-keyed folder identifiers are needed to prune local projections.
CREATE TABLE mailbox_message_folders (
  tenant_id uuid NOT NULL, account_id uuid NOT NULL, message_id uuid NOT NULL,
  folder_keys uuid[] NOT NULL, seen_version bigint NOT NULL,
  PRIMARY KEY (tenant_id, account_id, message_id),
  FOREIGN KEY (tenant_id, account_id, message_id) REFERENCES messages ON DELETE CASCADE
);
GRANT SELECT, INSERT, UPDATE, DELETE ON mailbox_message_folders TO gateway_writer;
COMMIT;
