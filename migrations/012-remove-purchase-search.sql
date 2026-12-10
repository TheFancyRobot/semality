BEGIN;

DROP TRIGGER IF EXISTS invalidate_purchase_index ON messages;
DROP TRIGGER IF EXISTS messages_schedule_embedding ON messages;
DROP FUNCTION IF EXISTS invalidate_purchase_embedding();

-- Return the embedding queue to its general message-indexing behavior. Jobs
-- left by the purchase-only second pass are obsolete once purchase vectors go.
DELETE FROM embedding_jobs j USING messages m
WHERE (j.tenant_id,j.account_id,j.message_id)=(m.tenant_id,m.account_id,m.id)
  AND m.embedding IS NOT NULL;

ALTER TABLE messages
  DROP COLUMN IF EXISTS purchase_item_embeddings,
  DROP COLUMN IF EXISTS purchase_embedding,
  DROP COLUMN IF EXISTS purchase_index_pending;

CREATE OR REPLACE FUNCTION sync_embedding_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.embedding IS NULL THEN
    INSERT INTO embedding_jobs (tenant_id, account_id, message_id, revision)
    VALUES (NEW.tenant_id, NEW.account_id, NEW.id, NEW.revision)
    ON CONFLICT (tenant_id, account_id, message_id) DO UPDATE
      SET revision = EXCLUDED.revision, attempts = 0, available_at = now(),
          lease_id = NULL, lease_until = NULL, last_error = NULL
      WHERE embedding_jobs.revision <> EXCLUDED.revision;
  ELSE
    DELETE FROM embedding_jobs
      WHERE (tenant_id, account_id, message_id) = (NEW.tenant_id, NEW.account_id, NEW.id);
  END IF;
  RETURN NULL;
END; $$;

CREATE TRIGGER messages_schedule_embedding AFTER INSERT OR UPDATE OF embedding, revision ON messages
  FOR EACH ROW EXECUTE FUNCTION sync_embedding_job();

COMMIT;
