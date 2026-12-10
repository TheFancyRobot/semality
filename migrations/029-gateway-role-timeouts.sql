BEGIN;
ALTER ROLE gateway_api SET statement_timeout = '5s';
ALTER ROLE gateway_api SET idle_in_transaction_session_timeout = '20s';
ALTER ROLE gateway_writer SET statement_timeout = '5s';
ALTER ROLE gateway_writer SET idle_in_transaction_session_timeout = '20s';
COMMIT;
