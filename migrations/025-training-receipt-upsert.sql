BEGIN;
-- Owner-approved resubmission replaces a stored receipt with an upsert, which
-- needs UPDATE on the rewritten column. Migration 018 granted SELECT/INSERT
-- only, so a mailbox-source example failed with "permission denied".
-- Column-level UPDATE keeps the rest of the row read-only to the writer role.
GRANT UPDATE (receipt) ON training_message_receipts TO gateway_writer;
COMMIT;
