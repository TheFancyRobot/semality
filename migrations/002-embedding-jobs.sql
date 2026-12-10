BEGIN;

CREATE TABLE embedding_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  account_id uuid NOT NULL,
  message_id uuid NOT NULL,
  revision integer NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_until timestamptz,
  last_error text CHECK (last_error IN ('inference_unavailable', 'invalid_payload')),
  UNIQUE (tenant_id, account_id, message_id),
  FOREIGN KEY (tenant_id, account_id, message_id) REFERENCES messages ON DELETE CASCADE,
  CHECK ((lease_id IS NULL) = (lease_until IS NULL))
);
CREATE INDEX embedding_jobs_due ON embedding_jobs (available_at, id) WHERE attempts < 5;
GRANT SELECT, INSERT, UPDATE, DELETE ON embedding_jobs TO gateway_writer;

-- The same transaction that publishes or replaces a message schedules its missing vector.
CREATE FUNCTION sync_embedding_job() RETURNS trigger LANGUAGE plpgsql AS $$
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
END;
$$;
CREATE TRIGGER messages_schedule_embedding AFTER INSERT OR UPDATE OF embedding, revision ON messages
  FOR EACH ROW EXECUTE FUNCTION sync_embedding_job();

INSERT INTO embedding_jobs (tenant_id, account_id, message_id, revision)
SELECT tenant_id, account_id, id, revision FROM messages WHERE embedding IS NULL;
COMMIT;
