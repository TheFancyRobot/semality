BEGIN;
CREATE TABLE mailbox_refresh_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  fingerprint text CHECK (fingerprint ~ '^[0-9a-f]{64}$')
);
INSERT INTO mailbox_refresh_key DEFAULT VALUES;
GRANT SELECT, UPDATE(fingerprint) ON mailbox_refresh_key TO gateway_writer;
COMMIT;
