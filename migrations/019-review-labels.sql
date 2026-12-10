BEGIN;
ALTER TABLE messages ADD COLUMN reviewed_labels text, ADD COLUMN label_principal uuid;
ALTER TABLE private_review_items ADD COLUMN label_envelope text;
COMMIT;
