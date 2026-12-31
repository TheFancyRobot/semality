BEGIN;
-- Earlier provider-only tasks may have lost their mailbox before migration 054.
-- Only a new task created without a mailbox can opt in to its first connection.
ALTER TABLE workspace_tasks ADD COLUMN bind_on_connect boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT task_waits_for_mailbox CHECK (
    NOT bind_on_connect OR (account_id IS NULL AND provider IN ('gmail', 'hotmail'))
  );
COMMIT;
