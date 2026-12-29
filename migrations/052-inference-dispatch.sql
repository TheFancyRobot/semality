BEGIN;
-- Serialize the final destination check and HTTP handoff with settings updates.
CREATE FUNCTION public.lock_inference_settings() RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT EXISTS (SELECT FROM public.system_settings FOR SHARE SKIP LOCKED)
$$;
REVOKE ALL ON FUNCTION public.lock_inference_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_inference_settings() TO gateway_writer,gateway_api;
COMMIT;
