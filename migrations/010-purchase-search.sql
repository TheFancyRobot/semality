BEGIN;
ALTER TABLE messages ADD COLUMN purchase_embedding vector,
  ADD COLUMN purchase_index_pending boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION sync_embedding_job() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rebuild_document boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    rebuild_document := OLD.embedding IS NOT NULL AND NEW.embedding IS NULL;
  END IF;
  IF NEW.embedding IS NULL OR NEW.purchase_index_pending THEN
    INSERT INTO embedding_jobs (tenant_id, account_id, message_id, revision)
    VALUES (NEW.tenant_id, NEW.account_id, NEW.id, NEW.revision)
    ON CONFLICT (tenant_id, account_id, message_id) DO UPDATE
      SET revision = EXCLUDED.revision, attempts = 0, available_at = now(),
          lease_id = NULL, lease_until = NULL, last_error = NULL
      WHERE embedding_jobs.revision <> EXCLUDED.revision OR rebuild_document;
  ELSE
    DELETE FROM embedding_jobs
      WHERE (tenant_id, account_id, message_id) = (NEW.tenant_id, NEW.account_id, NEW.id);
  END IF;
  RETURN NULL;
END; $$;

CREATE FUNCTION invalidate_purchase_embedding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.purchase_embedding := NULL;
  NEW.purchase_index_pending := true;
  RETURN NEW;
END; $$;
CREATE TRIGGER invalidate_purchase_index BEFORE UPDATE OF embedding, revision ON messages
  FOR EACH ROW WHEN (NEW.embedding IS NULL OR NEW.revision IS DISTINCT FROM OLD.revision)
  EXECUTE FUNCTION invalidate_purchase_embedding();

DROP TRIGGER messages_schedule_embedding ON messages;
CREATE TRIGGER messages_schedule_embedding AFTER INSERT OR UPDATE OF embedding, revision, purchase_index_pending ON messages
  FOR EACH ROW EXECUTE FUNCTION sync_embedding_job();

-- The worker inspects existing projections without regenerating the mailbox vectors.
INSERT INTO embedding_jobs (tenant_id, account_id, message_id, revision)
SELECT tenant_id, account_id, id, revision FROM messages
ON CONFLICT (tenant_id, account_id, message_id) DO NOTHING;
COMMIT;
