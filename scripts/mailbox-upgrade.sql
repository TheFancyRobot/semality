\set ON_ERROR_STOP on
-- The personal profile was introduced with migrations 001 through 005.
-- Fresh volumes have already applied these migrations through PostgreSQL's init directory.
SELECT pg_advisory_lock(861275413);
SELECT to_regclass('public.mailbox_message_folders') IS NULL AS needs_folders \gset
\if :needs_folders
\i /docker-entrypoint-initdb.d/006-mailbox-folder-selection.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns
  WHERE table_schema='public' AND table_name='accounts' AND column_name='history_since') AS needs_history \gset
\if :needs_history
\i /docker-entrypoint-initdb.d/007-mail-history.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns
  WHERE table_schema='public' AND table_name='messages' AND column_name='category_labels') AS needs_categories \gset
\if :needs_categories
\i /docker-entrypoint-initdb.d/008-classification.sql
\endif
SELECT atttypmod <> -1 AS needs_embedding_dimensions FROM pg_attribute
  WHERE attrelid='public.messages'::regclass AND attname='embedding' \gset
\if :needs_embedding_dimensions
\i /docker-entrypoint-initdb.d/009-embedding-dimensions.sql
\endif
-- Only installations that ran 010 or 011 need the retired index removed.
SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='messages' AND column_name IN ('purchase_embedding','purchase_item_embeddings','purchase_index_pending')) AS needs_purchase_cleanup \gset
\if :needs_purchase_cleanup
\i /docker-entrypoint-initdb.d/012-remove-purchase-search.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='messages' AND column_name='projection_revision') AS needs_listing \gset
\if :needs_listing
\i /docker-entrypoint-initdb.d/013-message-listing.sql
\endif
SELECT to_regclass('public.private_review_items') IS NULL AS needs_private_reviews \gset
\if :needs_private_reviews
\i /docker-entrypoint-initdb.d/014-private-reviews.sql
\endif
SELECT to_regclass('public.workspaces') IS NULL AS needs_workspace \gset
\if :needs_workspace
\i /docker-entrypoint-initdb.d/015-workspace.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='mailbox_connections' AND column_name='attention_classifier') AS needs_attention \gset
\if :needs_attention
\i /docker-entrypoint-initdb.d/016-attention-classifier.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='workspaces' AND column_name='training_consent_id') AS needs_training_consent \gset
\if :needs_training_consent
\i /docker-entrypoint-initdb.d/017-training-consent.sql
\endif
SELECT to_regclass('public.training_message_receipts') IS NULL AS needs_training_receipts \gset
\if :needs_training_receipts
\i /docker-entrypoint-initdb.d/018-training-receipts.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='private_review_items' AND column_name='label_envelope') AS needs_review_labels \gset
\if :needs_review_labels
\i /docker-entrypoint-initdb.d/019-review-labels.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns
  WHERE table_schema='public' AND table_name='messages' AND column_name='attention_box') AS needs_indexed_attention \gset
\if :needs_indexed_attention
\i /docker-entrypoint-initdb.d/020-indexed-attention.sql
\endif
SELECT to_regclass('public.user_accounts') IS NULL AS needs_identity \gset
\if :needs_identity
\i /docker-entrypoint-initdb.d/021-user-identity.sql
\endif
SELECT to_regclass('public.thread_assessments') IS NULL AS needs_thread_assessments \gset
\if :needs_thread_assessments
\i /docker-entrypoint-initdb.d/022-thread-assessments.sql
\endif
SELECT to_regclass('public.workflow_scopes') IS NULL AS needs_organizations \gset
\if :needs_organizations
\i /docker-entrypoint-initdb.d/023-organization-workflows.sql
\endif
SELECT to_regclass('public.review_recovery_wraps') IS NULL AS needs_recovery \gset
\if :needs_recovery
\i /docker-entrypoint-initdb.d/024-review-recovery.sql
\endif
-- GRANT is idempotent, but guard it so repeat upgrades stay quiet.
SELECT NOT has_column_privilege('gateway_writer','public.training_message_receipts','receipt','UPDATE') AS needs_receipt_upsert \gset
\if :needs_receipt_upsert
\i /docker-entrypoint-initdb.d/025-training-receipt-upsert.sql
\endif
SELECT to_regprocedure('public.account_search_actor(bytea)') IS NULL AS needs_account_search \gset
\if :needs_account_search
\i /docker-entrypoint-initdb.d/026-account-search.sql
\endif
SELECT to_regclass('public.report_tasks') IS NULL AS needs_report_tasks \gset
\if :needs_report_tasks
\i /docker-entrypoint-initdb.d/027-report-tasks.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='report_runs' AND column_name='attempt_started_at') AS needs_report_worker \gset
\if :needs_report_worker
\i /docker-entrypoint-initdb.d/028-report-worker.sql
\endif
\i /docker-entrypoint-initdb.d/029-gateway-role-timeouts.sql
SELECT NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.messages'::regclass
  AND tgname='messages_schedule_embedding'
  AND tgfoid=to_regprocedure('public.sync_redacted_embedding_job()')) AS needs_redacted_embedding \gset
\if :needs_redacted_embedding
\i /docker-entrypoint-initdb.d/030-redacted-document-inference.sql
\endif
SELECT to_regprocedure('public.recovery_key_status(uuid)') IS NULL AS needs_recovery_role \gset
\if :needs_recovery_role
\i /docker-entrypoint-initdb.d/031-recovery-role.sql
\endif
SELECT NOT has_column_privilege('gateway_api','public.review_keys','wrapped_private_key','UPDATE') AS needs_standalone_rewrap \gset
\if :needs_standalone_rewrap
\i /docker-entrypoint-initdb.d/032-standalone-review-rewrap.sql
\endif
SELECT to_regprocedure('public.lock_active_report_owner(uuid)') IS NULL AS needs_report_owner_lock \gset
\if :needs_report_owner_lock
\i /docker-entrypoint-initdb.d/033-report-owner-lock.sql
\endif
SELECT to_regclass('public.system_settings') IS NULL AS needs_system_rbac \gset
\if :needs_system_rbac
\i /docker-entrypoint-initdb.d/034-system-rbac.sql
\endif
SELECT to_regclass('public.billing_contacts') IS NULL AS needs_account_admin \gset
\if :needs_account_admin
\i /docker-entrypoint-initdb.d/035-owner-and-account-admin.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='system_settings' AND column_name='inference_connection') AS needs_system_inference \gset
\if :needs_system_inference
\i /docker-entrypoint-initdb.d/036-system-inference.sql
\endif
SELECT to_regclass('public.account_passkeys') IS NULL AS needs_passkeys \gset
\if :needs_passkeys
\i /docker-entrypoint-initdb.d/037-account-passkeys.sql
\endif
SELECT to_regclass('public.account_vaults') IS NULL AS needs_opaque_vaults \gset
\if :needs_opaque_vaults
\i /docker-entrypoint-initdb.d/038-opaque-account-vaults.sql
\endif
SELECT to_regclass('public.review_hybrid_keys') IS NULL AS needs_hybrid_reviews \gset
\if :needs_hybrid_reviews
\i /docker-entrypoint-initdb.d/040-hybrid-review-keys.sql
\endif
SELECT to_regprocedure('public.require_hybrid_on_mapping()') IS NULL AS needs_hybrid_mapping \gset
\if :needs_hybrid_mapping
\i /docker-entrypoint-initdb.d/041-hybrid-workspace-mapping.sql
\endif
SELECT to_regprocedure('public.serialize_hybrid_registration()') IS NULL AS needs_hybrid_fence \gset
\if :needs_hybrid_fence
\i /docker-entrypoint-initdb.d/042-hybrid-registration-fence.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='mailbox_connections' AND column_name='last_sync_error') AS needs_mailbox_sync_error \gset
\if :needs_mailbox_sync_error
\i /docker-entrypoint-initdb.d/043-mailbox-sync-error.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='messages' AND column_name='original_box') AS needs_indexed_citations \gset
\if :needs_indexed_citations
\i /docker-entrypoint-initdb.d/044-indexed-citations.sql
\endif
SELECT to_regclass('public.application_clients') IS NULL AS needs_application_grants \gset
\if :needs_application_grants
\i /docker-entrypoint-initdb.d/045-application-grants.sql
\endif
\i /docker-entrypoint-initdb.d/046-member-message.sql
SELECT to_regclass('public.mailbox_refresh_key') IS NULL AS needs_refresh_key \gset
\if :needs_refresh_key
\i /docker-entrypoint-initdb.d/047-refresh-key.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='accounts' AND column_name='retention_days') AS needs_retention \gset
\if :needs_retention
\i /docker-entrypoint-initdb.d/048-rolling-retention.sql
\endif
SELECT to_regprocedure('public.forget_staged_reviews()') IS NULL AS needs_staged_cleanup \gset
\if :needs_staged_cleanup
\i /docker-entrypoint-initdb.d/049-staged-review-cleanup.sql
\endif
SELECT NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.embedding_jobs'::regclass
  AND conname='embedding_jobs_last_error_check'
  AND pg_get_constraintdef(oid) LIKE '%embedding_check_unavailable%') AS needs_interrupted_work \gset
\if :needs_interrupted_work
\i /docker-entrypoint-initdb.d/050-interrupted-work.sql
\endif
SELECT to_regprocedure('public.pause_indexing()') IS NULL AS needs_pause_indexing \gset
\if :needs_pause_indexing
\i /docker-entrypoint-initdb.d/051-pause-indexing.sql
\endif
SELECT to_regprocedure('public.lock_inference_settings()') IS NULL AS needs_inference_dispatch \gset
\if :needs_inference_dispatch
\i /docker-entrypoint-initdb.d/052-inference-dispatch.sql
\endif
SELECT NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.mailbox_connections'::regclass
  AND conname='mailbox_web_provider') AS needs_microsoft365 \gset
\if :needs_microsoft365
\i /docker-entrypoint-initdb.d/053-microsoft365.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='mailbox_connections' AND column_name='source_key') AS needs_mailbox_connections \gset
\if :needs_mailbox_connections
\i /docker-entrypoint-initdb.d/054-mailbox-connections.sql
\endif
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
  AND table_name='workspace_tasks' AND column_name='bind_on_connect') AS needs_task_first_mailbox \gset
\if :needs_task_first_mailbox
\i /docker-entrypoint-initdb.d/055-task-first-mailbox.sql
\endif
SELECT pg_advisory_unlock(861275413);
