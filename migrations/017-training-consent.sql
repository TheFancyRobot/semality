BEGIN;
ALTER TABLE workspaces
  ADD COLUMN training_destination text,
  ADD COLUMN training_consent_id uuid,
  ADD CONSTRAINT training_consent_pair CHECK ((training_destination IS NULL) = (training_consent_id IS NULL));
COMMIT;
