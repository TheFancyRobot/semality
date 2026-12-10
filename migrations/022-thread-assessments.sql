BEGIN;
-- Advances on content replacement, including updates with an unchanged provider revision.
CREATE SEQUENCE thread_source_generation;
GRANT USAGE ON SEQUENCE thread_source_generation TO gateway_writer;
ALTER TABLE messages ADD COLUMN thread_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE private_review_items ADD COLUMN thread_generation bigint NOT NULL DEFAULT 0;
CREATE FUNCTION stamp_thread_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.thread_generation := nextval('thread_source_generation');
  RETURN NEW;
END; $$;
CREATE TRIGGER stamp_indexed_thread_insert BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION stamp_thread_source();
CREATE TRIGGER stamp_indexed_thread_update BEFORE UPDATE OF payload ON messages FOR EACH ROW
  WHEN (OLD.payload IS DISTINCT FROM NEW.payload) EXECUTE FUNCTION stamp_thread_source();
CREATE TRIGGER stamp_private_thread_insert BEFORE INSERT ON private_review_items FOR EACH ROW EXECUTE FUNCTION stamp_thread_source();
CREATE TRIGGER stamp_private_thread_update BEFORE UPDATE OF envelope ON private_review_items FOR EACH ROW
  WHEN (OLD.envelope IS DISTINCT FROM NEW.envelope) EXECUTE FUNCTION stamp_thread_source();

CREATE TABLE thread_assessments (
  tenant_id uuid NOT NULL, account_id uuid NOT NULL, thread_id uuid NOT NULL,
  fingerprint text NOT NULL, lease uuid, due timestamptz NOT NULL, result_box text,
  PRIMARY KEY (tenant_id,account_id,thread_id),
  FOREIGN KEY (tenant_id,account_id) REFERENCES accounts(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE thread_assessments ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON thread_assessments TO gateway_writer;
CREATE POLICY thread_worker ON thread_assessments TO gateway_writer USING (true) WITH CHECK (true);
-- Dispose of derived mail content when its source is removed or moved.
CREATE FUNCTION forget_thread_result() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM thread_assessments WHERE (tenant_id,account_id,thread_id)=(OLD.tenant_id,OLD.account_id,OLD.thread_id);
  RETURN NULL;
END; $$;
CREATE TRIGGER forget_indexed_thread AFTER DELETE OR UPDATE OF thread_id ON messages FOR EACH ROW EXECUTE FUNCTION forget_thread_result();
CREATE TRIGGER forget_private_thread AFTER DELETE OR UPDATE OF thread_id ON private_review_items FOR EACH ROW EXECUTE FUNCTION forget_thread_result();
COMMIT;
