BEGIN;
-- The classification belongs to exactly one authorized message revision.
ALTER TABLE messages
  ADD COLUMN category_labels text[],
  ADD COLUMN category_source text,
  ADD COLUMN category_version text,
  ADD COLUMN category_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN category_due timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN category_lease uuid,
  ADD COLUMN category_updated timestamptz;
CREATE INDEX messages_category_due ON messages(category_due,received_at)
  WHERE category_labels IS NULL AND category_attempts < 5;
CREATE INDEX messages_categories ON messages USING gin(category_labels);
CREATE FUNCTION reset_message_categories() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.revision IS DISTINCT FROM OLD.revision THEN
    NEW.category_labels := NULL;
    NEW.category_source := NULL;
    NEW.category_version := NULL;
    NEW.category_attempts := 0;
    NEW.category_due := now();
    NEW.category_lease := NULL;
    NEW.category_updated := NULL;
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER reset_categories BEFORE UPDATE OF revision ON messages
  FOR EACH ROW EXECUTE FUNCTION reset_message_categories();
COMMIT;
