BEGIN;
-- The API can read this date through the ordinary account isolation policy.
-- Existing connections and the demo retain their original unrestricted history.
ALTER TABLE accounts ADD COLUMN history_since date;

-- An older watcher can acquire a folder-scoped lease but cannot apply a date
-- cutoff. Refuse its claim on bounded accounts during rolling upgrades.
ALTER TABLE mailbox_connections ADD COLUMN history_lease_id uuid;
CREATE FUNCTION check_mailbox_history_lease() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.history_lease_id IS DISTINCT FROM NEW.lease_id AND EXISTS (
    SELECT FROM accounts WHERE tenant_id = NEW.tenant_id
      AND id = NEW.account_id AND history_since IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'history-aware worker required' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mailbox_history_lease BEFORE UPDATE OF lease_id ON mailbox_connections
  FOR EACH ROW WHEN (NEW.lease_id IS NOT NULL)
  EXECUTE FUNCTION check_mailbox_history_lease();
COMMIT;
