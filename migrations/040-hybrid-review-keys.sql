BEGIN;
-- The existing profile and its ID remain the anchor for historical ciphertext.
-- A profile may opt into hybrid encryption once it has a portable vault.
ALTER TABLE review_keys ADD COLUMN active_hybrid_id text, ADD COLUMN hybrid_required boolean NOT NULL DEFAULT false;
-- An OPAQUE vault and the RSA profile can be created in either order. Mark
-- the profile before publication so a concurrent sync cannot write v1 data.
CREATE FUNCTION public.mark_hybrid_required() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_TABLE_NAME='review_keys' THEN
    NEW.hybrid_required:=EXISTS (SELECT FROM public.user_workspaces u JOIN public.account_vaults v USING(user_id)
      WHERE (u.tenant_id,u.review_principal_id)=(NEW.tenant_id,NEW.principal_id));
  ELSE
    UPDATE public.review_keys k SET hybrid_required=true FROM public.user_workspaces u
      WHERE u.user_id=NEW.user_id AND (k.tenant_id,k.principal_id)=(u.tenant_id,u.review_principal_id);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.mark_hybrid_required() FROM PUBLIC;
CREATE TRIGGER require_hybrid_at_registration BEFORE INSERT ON review_keys
  FOR EACH ROW EXECUTE FUNCTION public.mark_hybrid_required();
CREATE TRIGGER require_hybrid_at_enrollment AFTER INSERT ON account_vaults
  FOR EACH ROW EXECUTE FUNCTION public.mark_hybrid_required();
UPDATE review_keys k SET hybrid_required=true FROM user_workspaces u JOIN account_vaults v USING(user_id)
  WHERE (k.tenant_id,k.principal_id)=(u.tenant_id,u.review_principal_id);
GRANT SELECT (active_hybrid_id,hybrid_required) ON review_keys TO gateway_writer;
-- An account vault outlives a mailbox connection. Disconnection must not
-- cascade away the hybrid seed for local bookmarks or a later reconnection.
ALTER POLICY retire_unused_key ON review_keys USING (
  NOT hybrid_required AND active_hybrid_id IS NULL AND NOT EXISTS (
    SELECT FROM accounts a WHERE (a.tenant_id,a.review_principal)=(review_keys.tenant_id,review_keys.principal_id)
  )
);
CREATE TABLE review_hybrid_keys (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  legacy_id text NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^pq1-[A-Za-z0-9_-]{43}$'),
  public_key text NOT NULL CHECK (length(public_key)=1622 AND public_key ~ '^[A-Za-z0-9_-]+$'),
  vault_id uuid NOT NULL,
  seed_wrap text NOT NULL CHECK (seed_wrap ~ '^[A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]{64}$'),
  PRIMARY KEY (tenant_id, principal_id),
  FOREIGN KEY (tenant_id, principal_id, legacy_id)
    REFERENCES review_keys (tenant_id, principal_id, key_id) ON DELETE CASCADE
);
ALTER TABLE review_hybrid_keys ENABLE ROW LEVEL SECURITY;
GRANT SELECT (tenant_id, principal_id, legacy_id, key_id, public_key) ON review_hybrid_keys TO gateway_writer;
CREATE POLICY hybrid_writer_key ON review_hybrid_keys FOR SELECT TO gateway_writer USING (true);

-- Only session-bound functions expose stored wraps. Each challenge belongs to
-- the session which began it and expires on session removal.
CREATE TABLE review_archive_staging (
  session_digest bytea NOT NULL REFERENCES user_sessions(digest) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('message','label','thread','report')), bucket uuid NOT NULL, id uuid NOT NULL,
  key_id text NOT NULL, original_hash text NOT NULL, confirmation_hash text NOT NULL, envelope text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes',
  PRIMARY KEY(session_digest,kind,bucket,id)
);
CREATE INDEX review_archive_staging_expiry ON review_archive_staging(expires_at);
GRANT SELECT,INSERT,DELETE ON review_archive_staging TO gateway_dashboard;
-- Staging a private message for owner verification is a disclosure under the
-- same session mapping and collection grant as a normal review read.
CREATE FUNCTION public.audit_review_archive_read() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.disclosures(tenant_id,principal_id,message_ids,operation)
  SELECT i.tenant_id,i.principal_id,ARRAY[i.id],'messages.read'
    FROM public.user_sessions s JOIN public.user_accounts a ON a.id=s.user_id AND a.disabled_at IS NULL
    JOIN public.user_workspaces u ON u.user_id=a.id
    JOIN public.private_review_items i ON (i.tenant_id,i.principal_id)=(u.tenant_id,u.review_principal_id)
    JOIN public.access_grants g ON (g.tenant_id,g.principal_id,g.account_id,g.collection_id)=
      (i.tenant_id,i.principal_id,i.account_id,i.collection_id)
    WHERE s.digest=NEW.session_digest AND s.expires_at>now() AND s.last_seen_at>now()-interval '30 minutes'
      AND g.read_messages AND (i.account_id,i.id)=(NEW.bucket,NEW.id);
  IF NOT FOUND THEN RAISE EXCEPTION 'review scope changed'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.audit_review_archive_read() FROM PUBLIC;
CREATE TRIGGER audit_review_archive_read AFTER INSERT ON review_archive_staging
  FOR EACH ROW WHEN (NEW.kind IN ('message','label')) EXECUTE FUNCTION public.audit_review_archive_read();
CREATE TABLE review_hybrid_challenges (
  session_digest bytea PRIMARY KEY REFERENCES user_sessions (digest) ON DELETE CASCADE,
  expected bytea NOT NULL CHECK (octet_length(expected)=32),
  expires_at timestamptz NOT NULL,
  legacy_id text NOT NULL,
  vault_id uuid NOT NULL,
  revision bigint NOT NULL,
  key_id text NOT NULL, public_key text NOT NULL, seed_wrap text NOT NULL
);

CREATE FUNCTION public.hybrid_review_profile(session_hash bytea) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object('keyId',h.key_id,'publicKey',h.public_key,'seedWrap',h.seed_wrap,'vaultId',h.vault_id)
    FROM public.user_sessions s JOIN public.user_accounts a ON a.id=s.user_id AND a.disabled_at IS NULL
    JOIN public.user_workspaces u ON u.user_id=a.id
    JOIN public.review_hybrid_keys h ON (h.tenant_id,h.principal_id)=(u.tenant_id,u.review_principal_id)
    WHERE s.digest=session_hash AND s.expires_at>now() AND s.last_seen_at>now()-interval '30 minutes'
$$;

CREATE FUNCTION public.hybrid_review_vault(session_hash bytea) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE result jsonb;
BEGIN
  SELECT jsonb_build_object('vaultId',v.vault_id,'revision',v.revision::text,'username',a.username)
    INTO result FROM public.user_sessions s JOIN public.user_accounts a ON a.id=s.user_id AND a.disabled_at IS NULL
    JOIN public.user_workspaces u ON u.user_id=a.id
    JOIN public.review_keys k ON (k.tenant_id,k.principal_id)=(u.tenant_id,u.review_principal_id)
    JOIN public.account_vaults v ON v.user_id=a.id AND v.recipient_id=k.key_id AND v.recipient_wrap IS NOT NULL
    WHERE s.digest=session_hash AND s.expires_at>now() AND s.last_seen_at>now()-interval '30 minutes'
      AND v.password_wrap IS NOT NULL AND v.recovery_wrap IS NOT NULL;
  RETURN result;
END $$;

CREATE FUNCTION public.begin_hybrid_review(session_hash bytea, expected_hash bytea, proposal jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE actor uuid;
BEGIN
  SELECT s.user_id INTO STRICT actor FROM public.user_sessions s JOIN public.user_accounts a ON a.id=s.user_id
  WHERE s.digest=session_hash AND s.expires_at>now() AND s.last_seen_at>now()-interval '30 minutes' AND a.disabled_at IS NULL;
  INSERT INTO public.review_hybrid_challenges(session_digest,expected,expires_at,legacy_id,vault_id,revision,key_id,public_key,seed_wrap)
    VALUES(session_hash,expected_hash,now()+interval '3 minutes',proposal->>'legacyId',(proposal->>'vaultId')::uuid,
      (proposal->>'revision')::bigint,proposal->>'keyId',proposal->>'publicKey',proposal->>'seedWrap')
    ON CONFLICT(session_digest) DO UPDATE SET expected=excluded.expected,expires_at=excluded.expires_at,
      legacy_id=excluded.legacy_id,vault_id=excluded.vault_id,revision=excluded.revision,key_id=excluded.key_id,
      public_key=excluded.public_key,seed_wrap=excluded.seed_wrap;
  RETURN true;
END $$;

CREATE FUNCTION public.finish_hybrid_review(session_hash bytea, response_hash bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c public.review_hybrid_challenges%ROWTYPE; actor record;
BEGIN
  DELETE FROM public.review_hybrid_challenges WHERE session_digest=session_hash RETURNING * INTO c;
  IF NOT FOUND OR c.expires_at<=now() OR c.expected<>response_hash THEN RETURN false; END IF;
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

REVOKE ALL ON FUNCTION public.hybrid_review_profile(bytea),public.hybrid_review_vault(bytea),
  public.begin_hybrid_review(bytea,bytea,jsonb),public.finish_hybrid_review(bytea,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.hybrid_review_profile(bytea),public.hybrid_review_vault(bytea),
  public.begin_hybrid_review(bytea,bytea,jsonb),public.finish_hybrid_review(bytea,bytea) TO gateway_dashboard;

-- Serialize writes with activation, including writes from an old process that
-- has already read the RSA key. Legacy rows remain readable without rewriting.
CREATE FUNCTION public.require_active_review_envelope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE who uuid; active_id text; required boolean; box text; annotation text;
BEGIN
  IF TG_TABLE_NAME='private_review_items' THEN
    who:=NEW.principal_id;
    IF TG_OP='INSERT' OR NEW.envelope IS DISTINCT FROM OLD.envelope THEN box:=NEW.envelope; END IF;
    IF TG_OP='INSERT' OR NEW.label_envelope IS DISTINCT FROM OLD.label_envelope THEN annotation:=NEW.label_envelope; END IF;
  ELSIF TG_TABLE_NAME='thread_assessments' THEN
    box:=NEW.result_box;
    IF box IS NULL THEN RETURN NEW; END IF;
    SELECT a.review_principal INTO who FROM public.accounts a WHERE (a.tenant_id,a.id)=(NEW.tenant_id,NEW.account_id);
  ELSE
    box:=NEW.envelope;
    IF box IS NULL THEN RETURN NEW; END IF;
    SELECT u.review_principal_id INTO who FROM public.user_workspaces u WHERE u.tenant_id=NEW.tenant_id;
  END IF;
  IF who IS NULL OR (box IS NULL AND annotation IS NULL) THEN RETURN NEW; END IF;
  SELECT active_hybrid_id,hybrid_required INTO active_id,required FROM public.review_keys
    WHERE tenant_id=NEW.tenant_id AND principal_id=who FOR SHARE;
  IF required AND active_id IS NULL THEN
    RAISE EXCEPTION 'hybrid review enrollment pending' USING ERRCODE='check_violation';
  END IF;
  IF active_id IS NOT NULL AND (
    (box IS NOT NULL AND NOT starts_with(box, 'srev2.'||active_id||'.') AND NOT starts_with(box, 'srev2a.'||active_id||'.')) OR
    (annotation IS NOT NULL AND NOT starts_with(annotation, 'srev2.'||active_id||'.') AND NOT starts_with(annotation, 'srev2a.'||active_id||'.'))
  ) THEN RAISE EXCEPTION 'hybrid review writer required' USING ERRCODE='check_violation'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.require_active_review_envelope() FROM PUBLIC;
CREATE TRIGGER active_private_review BEFORE INSERT OR UPDATE OF envelope,label_envelope ON private_review_items
  FOR EACH ROW EXECUTE FUNCTION public.require_active_review_envelope();
CREATE TRIGGER active_thread_review BEFORE INSERT OR UPDATE OF result_box ON thread_assessments
  FOR EACH ROW EXECUTE FUNCTION public.require_active_review_envelope();
CREATE TRIGGER active_report_review BEFORE INSERT OR UPDATE OF envelope ON report_runs
  FOR EACH ROW EXECUTE FUNCTION public.require_active_review_envelope();
COMMIT;
