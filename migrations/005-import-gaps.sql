BEGIN;
CREATE TABLE mailbox_gaps (
  tenant_id uuid NOT NULL, account_id uuid NOT NULL, collection_id uuid NOT NULL,
  message_id uuid NOT NULL, reason text NOT NULL CHECK (reason IN ('message_too_large','unsupported_message')),
  PRIMARY KEY (tenant_id, account_id, message_id),
  FOREIGN KEY (tenant_id, account_id, collection_id) REFERENCES collections
);
ALTER TABLE mailbox_gaps ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON mailbox_gaps TO gateway_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON mailbox_gaps TO gateway_writer;
CREATE POLICY granted_gaps ON mailbox_gaps FOR SELECT TO gateway_api USING (
  EXISTS (SELECT FROM access_grants g WHERE (g.tenant_id,g.account_id,g.collection_id)=
    (mailbox_gaps.tenant_id,mailbox_gaps.account_id,mailbox_gaps.collection_id))
);
CREATE POLICY ingest ON mailbox_gaps TO gateway_writer USING (true) WITH CHECK (true);
COMMIT;
