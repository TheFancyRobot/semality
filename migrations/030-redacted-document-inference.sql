BEGIN;

CREATE OR REPLACE FUNCTION sync_redacted_embedding_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.embedding IS NULL AND NEW.projection_redacted IS TRUE AND NEW.projection_revision=NEW.revision THEN
    INSERT INTO embedding_jobs (tenant_id, account_id, message_id, revision)
    VALUES (NEW.tenant_id, NEW.account_id, NEW.id, NEW.revision)
    ON CONFLICT (tenant_id, account_id, message_id) DO UPDATE
      SET revision=EXCLUDED.revision, attempts=0, available_at=now(),
          lease_id=NULL, lease_until=NULL, last_error=NULL
      WHERE embedding_jobs.revision<>EXCLUDED.revision;
  ELSE
    DELETE FROM embedding_jobs
      WHERE (tenant_id,account_id,message_id)=(NEW.tenant_id,NEW.account_id,NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER messages_schedule_embedding
  AFTER INSERT OR UPDATE OF embedding,revision,payload,projection_revision,projection_redacted ON messages
  FOR EACH ROW EXECUTE FUNCTION sync_redacted_embedding_job();

-- Retain encrypted payloads, owner labels, and the local keyword index. The
-- existing backfill verifies legacy ciphertext and queues only proven sources.
UPDATE messages SET embedding=NULL,model=NULL
WHERE (embedding IS NOT NULL OR model IS NOT NULL)
  AND (projection_redacted IS NOT TRUE OR projection_revision IS DISTINCT FROM revision);
UPDATE messages SET category_labels=NULL,category_source=NULL,category_version=NULL,
  category_updated=NULL,category_attempts=0,category_due=now(),category_lease=NULL
WHERE category_source IS DISTINCT FROM 'owner'
  AND (category_labels IS NOT NULL OR category_source IS NOT NULL OR category_attempts<>0 OR category_lease IS NOT NULL)
  AND (projection_redacted IS NOT TRUE OR projection_revision IS DISTINCT FROM revision);
DELETE FROM embedding_jobs j USING messages m
WHERE (m.tenant_id,m.account_id,m.id)=(j.tenant_id,j.account_id,j.message_id)
  AND (m.projection_redacted IS NOT TRUE OR m.projection_revision IS DISTINCT FROM m.revision);
INSERT INTO embedding_jobs (tenant_id,account_id,message_id,revision)
SELECT tenant_id,account_id,id,revision FROM messages
WHERE embedding IS NULL AND projection_redacted AND projection_revision=revision
ON CONFLICT (tenant_id,account_id,message_id) DO NOTHING;

COMMIT;
