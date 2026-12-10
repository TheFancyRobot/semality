BEGIN;
ALTER TABLE messages ADD COLUMN attention_box text, ADD COLUMN attention_policy text,
  ADD COLUMN attention_lease uuid, ADD COLUMN attention_due timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN attention_retry boolean NOT NULL DEFAULT false;
CREATE INDEX messages_attention_work ON messages(received_at DESC, id)
  WHERE projection_redacted AND projection_revision=revision;
-- A provider label change can replace the payload without changing the revision.
CREATE FUNCTION invalidate_indexed_attention() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payload IS DISTINCT FROM OLD.payload OR NEW.revision IS DISTINCT FROM OLD.revision THEN
    NEW.attention_box := NULL;
    NEW.attention_policy := NULL;
    NEW.attention_lease := NULL;
    NEW.attention_due := '-infinity';
    NEW.attention_retry := false;
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER messages_invalidate_attention BEFORE UPDATE OF payload,revision ON messages
  FOR EACH ROW EXECUTE FUNCTION invalidate_indexed_attention();
COMMIT;
