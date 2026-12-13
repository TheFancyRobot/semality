BEGIN;
-- These rare registration writes can arrive before a user-to-recipient mapping
-- exists. Take the same lock before modifying any of the three relations.
CREATE FUNCTION public.serialize_hybrid_registration() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(619723884, 42);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.serialize_hybrid_registration() FROM PUBLIC;
CREATE TRIGGER serialize_hybrid_key BEFORE INSERT ON review_keys
  FOR EACH STATEMENT EXECUTE FUNCTION public.serialize_hybrid_registration();
CREATE TRIGGER serialize_hybrid_vault BEFORE INSERT ON account_vaults
  FOR EACH STATEMENT EXECUTE FUNCTION public.serialize_hybrid_registration();
CREATE TRIGGER serialize_hybrid_mapping BEFORE INSERT OR UPDATE OF tenant_id,review_principal_id ON user_workspaces
  FOR EACH STATEMENT EXECUTE FUNCTION public.serialize_hybrid_registration();
UPDATE review_keys k SET hybrid_required=true FROM user_workspaces u JOIN account_vaults v USING(user_id)
  WHERE (k.tenant_id,k.principal_id)=(u.tenant_id,u.review_principal_id) AND NOT k.hybrid_required;

-- Only the response to the currently staged random challenge consumes it.
CREATE OR REPLACE FUNCTION public.finish_hybrid_review(session_hash bytea, response_hash bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.review_hybrid_challenges%ROWTYPE; actor record;
BEGIN
  DELETE FROM public.review_hybrid_challenges WHERE session_digest=session_hash AND expected=response_hash RETURNING * INTO c;
  IF NOT FOUND OR c.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  SELECT a.id,u.tenant_id,u.review_principal_id INTO actor FROM public.user_sessions s
    JOIN public.user_accounts a ON a.id=s.user_id
    JOIN public.user_workspaces u ON u.user_id=a.id
    WHERE s.digest=session_hash AND s.expires_at>now() AND s.last_seen_at>now()-interval '30 minutes'
      AND a.disabled_at IS NULL FOR SHARE OF a,s,u;
  IF NOT FOUND THEN RETURN false; END IF;
  -- The portable vault is introduced by the one-password migration. Standalone
  -- installations and rolling upgrades cannot activate this format beforehand.
  PERFORM 1 FROM public.account_vaults WHERE user_id=actor.id AND vault_id=c.vault_id
    AND revision=c.revision AND password_wrap IS NOT NULL AND recovery_wrap IS NOT NULL
    AND recipient_id=c.legacy_id AND recipient_wrap IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.review_keys WHERE tenant_id=actor.tenant_id AND principal_id=actor.review_principal_id
    AND key_id=c.legacy_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.review_hybrid_keys(tenant_id,principal_id,legacy_id,key_id,public_key,vault_id,seed_wrap)
    VALUES(actor.tenant_id,actor.review_principal_id,c.legacy_id,c.key_id,c.public_key,c.vault_id,c.seed_wrap)
    ON CONFLICT(tenant_id,principal_id) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.review_keys SET active_hybrid_id=c.key_id
    WHERE tenant_id=actor.tenant_id AND principal_id=actor.review_principal_id;
  RETURN true;
END $$;
COMMIT;
