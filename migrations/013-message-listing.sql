BEGIN;
ALTER TABLE messages
  ADD COLUMN is_read boolean,
  ADD COLUMN projection_revision integer,
  ADD COLUMN projection_redacted boolean;
CREATE INDEX message_chronology ON messages (tenant_id,received_at DESC,account_id DESC,id DESC);
CREATE INDEX message_thread_chronology ON messages (tenant_id,account_id,thread_id,received_at DESC,id DESC);
CREATE INDEX message_projection_unchecked ON messages (tenant_id,account_id,id)
  WHERE projection_revision IS DISTINCT FROM revision;

-- Writers updating address evidence may re-encrypt a projection at the same
-- content revision. A stored proof only applies to the ciphertext it checked.
CREATE FUNCTION invalidate_listing_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.projection_revision := NULL;
  NEW.projection_redacted := NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messages_invalidate_listing_projection
  BEFORE UPDATE OF payload ON messages FOR EACH ROW
  WHEN (OLD.revision = NEW.revision AND OLD.payload IS DISTINCT FROM NEW.payload)
  EXECUTE FUNCTION invalidate_listing_projection();

ALTER TABLE disclosures DROP CONSTRAINT disclosures_operation_check;
ALTER TABLE disclosures ADD CHECK (operation IN ('search','messages.read','messages.list'));
COMMIT;
