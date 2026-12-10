BEGIN;
-- NULL identifies an existing explicitly indexed installation. The connection
-- command assigns the owner's stable review principal to every new private mailbox.
ALTER TABLE accounts ADD COLUMN review_principal uuid,
  ADD UNIQUE (tenant_id,id,review_principal);
ALTER TABLE mailbox_connections ADD COLUMN review_lease_id uuid;

CREATE TABLE review_keys (
  tenant_id uuid NOT NULL, principal_id uuid NOT NULL, key_id text NOT NULL,
  public_key jsonb NOT NULL, wrapped_private_key text NOT NULL,
  PRIMARY KEY (tenant_id,principal_id), UNIQUE (tenant_id,principal_id,key_id),
  FOREIGN KEY (tenant_id,principal_id) REFERENCES principals
);
CREATE TABLE private_review_items (
  tenant_id uuid NOT NULL, account_id uuid NOT NULL, collection_id uuid NOT NULL, id uuid NOT NULL,
  principal_id uuid NOT NULL, key_id text NOT NULL, thread_id uuid NOT NULL, received_at timestamptz NOT NULL,
  is_read boolean, folder_keys uuid[] NOT NULL, seen_version bigint NOT NULL,
  revision bigint NOT NULL DEFAULT 1, envelope text NOT NULL,
  PRIMARY KEY (tenant_id,account_id,id),
  FOREIGN KEY (tenant_id,account_id,principal_id) REFERENCES accounts (tenant_id,id,review_principal) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,account_id,collection_id) REFERENCES collections ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,principal_id,key_id) REFERENCES review_keys (tenant_id,principal_id,key_id)
);
CREATE INDEX private_review_chronology ON private_review_items (tenant_id,principal_id,received_at DESC,account_id DESC,id DESC);
ALTER TABLE review_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE private_review_items ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON review_keys TO gateway_api;
GRANT SELECT (tenant_id,principal_id,key_id,public_key), DELETE ON review_keys TO gateway_writer;
GRANT SELECT ON private_review_items TO gateway_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON private_review_items TO gateway_writer;
CREATE POLICY register_own_key ON review_keys FOR ALL TO gateway_api USING (
  tenant_id::text=current_setting('gateway.tenant',true) AND principal_id::text=current_setting('gateway.principal',true)
  AND EXISTS (SELECT FROM accounts a JOIN access_grants g ON (g.tenant_id,g.account_id)=(a.tenant_id,a.id)
    WHERE (a.tenant_id,a.review_principal)=(review_keys.tenant_id,review_keys.principal_id) AND g.read_messages)
);
CREATE POLICY read_recipient_key ON review_keys FOR SELECT TO gateway_writer USING (true);
CREATE POLICY retire_unused_key ON review_keys FOR DELETE TO gateway_writer USING (
  NOT EXISTS (SELECT FROM accounts a WHERE (a.tenant_id,a.review_principal)=(review_keys.tenant_id,review_keys.principal_id))
);
CREATE POLICY own_private_review ON private_review_items FOR SELECT TO gateway_api USING (
  tenant_id::text=current_setting('gateway.tenant',true) AND principal_id::text=current_setting('gateway.principal',true)
  AND EXISTS (SELECT FROM access_grants g WHERE g.read_messages AND (g.tenant_id,g.account_id,g.collection_id)=
    (private_review_items.tenant_id,private_review_items.account_id,private_review_items.collection_id))
);
CREATE POLICY ingest_private_review ON private_review_items TO gateway_writer USING (true) WITH CHECK (true);

-- Fence older sync binaries before they call the provider for a private account.
CREATE FUNCTION require_review_lease() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.review_lease_id IS DISTINCT FROM NEW.lease_id AND EXISTS (
    SELECT FROM accounts WHERE tenant_id=NEW.tenant_id AND id=NEW.account_id AND review_principal IS NOT NULL
  ) THEN RAISE EXCEPTION 'private review worker required'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER private_sync_lease BEFORE UPDATE OF lease_id ON mailbox_connections
  FOR EACH ROW WHEN (NEW.lease_id IS NOT NULL) EXECUTE FUNCTION require_review_lease();

-- Enforce the storage boundary at the write, including alternate ingestion paths.
CREATE FUNCTION require_indexed_account() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE recipient uuid;
BEGIN
  SELECT review_principal INTO recipient FROM accounts
    WHERE tenant_id=NEW.tenant_id AND id=NEW.account_id FOR SHARE;
  IF recipient IS NOT NULL THEN RAISE EXCEPTION 'indexed storage disabled for private review'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messages_require_indexed_account BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION require_indexed_account();
COMMIT;
