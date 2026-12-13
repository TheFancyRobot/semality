BEGIN;
CREATE FUNCTION public.require_hybrid_on_mapping() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.review_keys SET hybrid_required=true
    WHERE (tenant_id,principal_id)=(NEW.tenant_id,NEW.review_principal_id)
      AND NOT hybrid_required AND EXISTS (SELECT FROM public.account_vaults WHERE user_id=NEW.user_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.require_hybrid_on_mapping() FROM PUBLIC;
CREATE TRIGGER require_hybrid_at_mapping AFTER INSERT OR UPDATE OF tenant_id,review_principal_id ON user_workspaces
  FOR EACH ROW EXECUTE FUNCTION public.require_hybrid_on_mapping();
UPDATE review_keys k SET hybrid_required=true FROM user_workspaces u JOIN account_vaults v USING(user_id)
  WHERE (k.tenant_id,k.principal_id)=(u.tenant_id,u.review_principal_id) AND NOT k.hybrid_required;
COMMIT;
