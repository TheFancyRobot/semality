\set ON_ERROR_STOP on
\getenv api_password API_PASSWORD
\getenv writer_password WRITER_PASSWORD
BEGIN;
CREATE EXTENSION vector;
CREATE ROLE gateway_api LOGIN PASSWORD :'api_password';
CREATE ROLE gateway_writer LOGIN PASSWORD :'writer_password';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE TABLE principals (
  tenant_id uuid NOT NULL, id uuid NOT NULL, token_hash text NOT NULL UNIQUE, PRIMARY KEY (tenant_id, id)
);
CREATE TABLE accounts (
  tenant_id uuid NOT NULL, id uuid NOT NULL, provider text NOT NULL,
  synced_at timestamptz, PRIMARY KEY (tenant_id, id)
);
CREATE TABLE collections (
  tenant_id uuid NOT NULL, account_id uuid NOT NULL, id uuid NOT NULL,
  PRIMARY KEY (tenant_id, account_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts
);
CREATE TABLE access_grants (
  tenant_id uuid NOT NULL, principal_id uuid NOT NULL, account_id uuid NOT NULL, collection_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, account_id, collection_id),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES principals,
  FOREIGN KEY (tenant_id, account_id, collection_id) REFERENCES collections
);
CREATE TABLE messages (
  tenant_id uuid NOT NULL, account_id uuid NOT NULL, id uuid NOT NULL, thread_id uuid NOT NULL,
  received_at timestamptz NOT NULL, revision integer NOT NULL,
  payload text NOT NULL, terms tsvector NOT NULL, embedding vector(384), model text,
  PRIMARY KEY (tenant_id, account_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts,
  CHECK ((embedding IS NULL) = (model IS NULL))
);
CREATE INDEX message_terms ON messages USING gin (terms);
CREATE TABLE members (
  tenant_id uuid NOT NULL, account_id uuid NOT NULL, collection_id uuid NOT NULL, message_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, account_id, collection_id, message_id),
  FOREIGN KEY (tenant_id, account_id, collection_id) REFERENCES collections,
  FOREIGN KEY (tenant_id, account_id, message_id) REFERENCES messages
);
CREATE TABLE disclosures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL, principal_id uuid NOT NULL, message_ids uuid[] NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES principals
);
CREATE FUNCTION authenticate(digest text) RETURNS TABLE (tenant_id uuid, principal_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
'SELECT tenant_id, id FROM public.principals WHERE token_hash = digest';
REVOKE ALL ON FUNCTION authenticate(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION authenticate(text) TO gateway_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON principals, accounts, collections, access_grants, messages, members TO gateway_writer;
GRANT SELECT ON accounts, access_grants, messages, members TO gateway_api;
GRANT INSERT ON disclosures TO gateway_api;
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE members ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE disclosures ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_grants ON access_grants FOR SELECT TO gateway_api USING (
  tenant_id::text = current_setting('gateway.tenant', true) AND principal_id::text = current_setting('gateway.principal', true)
);
CREATE POLICY granted_accounts ON accounts FOR SELECT TO gateway_api USING (
  EXISTS (SELECT FROM access_grants g WHERE (g.tenant_id,g.account_id)=(accounts.tenant_id,accounts.id))
);
CREATE POLICY granted_members ON members FOR SELECT TO gateway_api USING (
  EXISTS (SELECT FROM access_grants g WHERE (g.tenant_id,g.account_id,g.collection_id)=(members.tenant_id,members.account_id,members.collection_id))
);
CREATE POLICY granted_messages ON messages FOR SELECT TO gateway_api USING (
  EXISTS (SELECT FROM members m WHERE (m.tenant_id,m.account_id,m.message_id)=(messages.tenant_id,messages.account_id,messages.id))
);
CREATE POLICY own_audit ON disclosures FOR INSERT TO gateway_api WITH CHECK (
  tenant_id::text = current_setting('gateway.tenant', true) AND principal_id::text = current_setting('gateway.principal', true)
);
CREATE POLICY ingest ON accounts TO gateway_writer USING (true) WITH CHECK (true);
CREATE POLICY ingest ON access_grants TO gateway_writer USING (true) WITH CHECK (true);
CREATE POLICY ingest ON members TO gateway_writer USING (true) WITH CHECK (true);
CREATE POLICY ingest ON messages TO gateway_writer USING (true) WITH CHECK (true);
COMMIT;
