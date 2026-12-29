-- Read policies start with a message and resolve its permitted collections.
CREATE INDEX IF NOT EXISTS members_by_message
  ON members (tenant_id, account_id, message_id) INCLUDE (collection_id);
