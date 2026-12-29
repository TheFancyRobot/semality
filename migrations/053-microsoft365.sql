BEGIN;
ALTER TABLE mailbox_connections
  DROP CONSTRAINT mailbox_connections_provider_check,
  ADD CONSTRAINT mailbox_web_provider CHECK (
    provider IN ('gmail','hotmail') OR (provider='microsoft365' AND oauth_client_kind='web')
  );
ALTER TABLE accounts ADD CONSTRAINT microsoft365_private
  CHECK (provider <> 'microsoft365' OR review_principal IS NOT NULL);
COMMIT;
