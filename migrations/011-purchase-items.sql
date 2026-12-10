BEGIN;
ALTER TABLE messages ADD COLUMN purchase_item_embeddings vector[];

CREATE OR REPLACE FUNCTION invalidate_purchase_embedding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.purchase_embedding := NULL;
  NEW.purchase_item_embeddings := NULL;
  NEW.purchase_index_pending := true;
  RETURN NEW;
END; $$;

-- Only previously recognized passages can contain item lines. The ordinary
-- message and passage vectors stay searchable during the backfill.
UPDATE messages SET purchase_index_pending = true WHERE purchase_embedding IS NOT NULL;
COMMIT;
