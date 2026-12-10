BEGIN;
-- The existing participation policy still fences managed workspaces and limits
-- standalone review credentials to their own key. The gateway verifies proof
-- of key possession and compares the previous ciphertext before updating.
GRANT UPDATE (wrapped_private_key, wrap_version) ON public.review_keys TO gateway_api;
COMMIT;
