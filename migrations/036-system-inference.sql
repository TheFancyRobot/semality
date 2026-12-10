BEGIN;
ALTER TABLE system_settings ADD COLUMN inference_connection text;
GRANT SELECT(inference_connection) ON system_settings TO gateway_api,gateway_writer;
GRANT UPDATE(inference_connection) ON system_settings TO gateway_dashboard;
COMMIT;
