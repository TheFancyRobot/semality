BEGIN;
CREATE TABLE training_message_receipts (
  tenant_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  account_id uuid NOT NULL, message_id uuid NOT NULL, destination text NOT NULL, receipt uuid NOT NULL,
  PRIMARY KEY (tenant_id, account_id, message_id, destination),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts ON DELETE CASCADE
);
GRANT SELECT, INSERT ON training_message_receipts TO gateway_writer;
COMMIT;
