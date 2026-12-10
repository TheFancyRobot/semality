BEGIN;
-- User-held recovery of the saved-review key. The recipient public key and every
-- stored review envelope stay exactly as they were: this adds a second wrap of
-- the same private key, never a new recipient and never a server-side capability.
ALTER TABLE review_keys ADD COLUMN wrap_version bigint NOT NULL DEFAULT 1;

-- One recovery wrap per account, bound to the stable (tenant, principal, key)
-- triple and to the kit version whose derived key opened it.
CREATE TABLE review_recovery_wraps (
  user_id uuid PRIMARY KEY REFERENCES user_accounts,
  tenant_id uuid NOT NULL, principal_id uuid NOT NULL, key_id text NOT NULL,
  kit_version bigint NOT NULL CHECK (kit_version >= 1),
  recovery_wrap text NOT NULL,
  wrap_version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The wrap can only ever name the account's own workspace and recipient.
  FOREIGN KEY (user_id,tenant_id) REFERENCES user_workspaces (user_id,tenant_id),
  FOREIGN KEY (tenant_id,principal_id,key_id)
    REFERENCES review_keys (tenant_id,principal_id,key_id) ON DELETE CASCADE
);
-- 014 granted the writer role column-level SELECT on review_keys without
-- wrapped_private_key, so the new version column needs its own grant. The
-- primary wrap stays unreadable outside the definer path.
GRANT SELECT (wrap_version) ON review_keys TO gateway_writer;
ALTER TABLE review_recovery_wraps ENABLE ROW LEVEL SECURITY;
-- Only the trusted dashboard operator touches recovery wraps. gateway_api and
-- PUBLIC receive no grant, so no raw bearer can read or write one.
GRANT SELECT, INSERT, UPDATE, DELETE ON review_recovery_wraps TO gateway_writer;
CREATE POLICY operator_recovery_wrap ON review_recovery_wraps TO gateway_writer
  USING (true) WITH CHECK (true);

-- Decode a browser-supplied unpadded base64url digest, rejecting anything else.
CREATE FUNCTION public.recovery_digest(value text) RETURNS bytea
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT CASE WHEN value ~ '^[A-Za-z0-9_-]{43}$'
     THEN decode(translate(value, '-_', '+/') || '=', 'base64') ELSE NULL END $$;
REVOKE ALL ON FUNCTION public.recovery_digest(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.recovery_digest(text) TO gateway_writer;

-- Managed key read. The caller supplies only a session digest; tenant, recipient,
-- kit version and the wrap itself all come from the database, so a caller can
-- never choose a (tenant_id, principal_id).
CREATE FUNCTION public.managed_review_key(session_digest bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS
$$
DECLARE actor record; key jsonb; kit text; kv bigint; wrap text; wrapv text;
BEGIN
  SELECT a.id, u.tenant_id, u.review_principal_id INTO STRICT actor
  FROM user_sessions s
  JOIN user_accounts a ON a.id = s.user_id
  JOIN user_workspaces u ON u.user_id = a.id
  WHERE s.digest = session_digest
    AND s.expires_at > now()
    AND s.last_seen_at > now() - interval '30 minutes'
    AND a.disabled_at IS NULL;
  SELECT jsonb_build_object(
      'keyId', k.key_id,
      'publicKey', k.public_key,
      'wrappedPrivateKey', k.wrapped_private_key,
      'wrapVersion', k.wrap_version::text)
    INTO key
  FROM review_keys k
  WHERE (k.tenant_id, k.principal_id) = (actor.tenant_id, actor.review_principal_id);
  SELECT r.version::text, r.version INTO kit, kv FROM user_recovery r WHERE r.user_id = actor.id;
  SELECT w.recovery_wrap, w.wrap_version::text INTO wrap, wrapv
  FROM review_recovery_wraps w
  WHERE w.user_id = actor.id AND w.kit_version = kv;
  RETURN jsonb_build_object(
    'tenant', actor.tenant_id,
    'recipient', actor.review_principal_id,
    'key', key,
    'kitVersion', coalesce(kit, '1'),
    'hasRecoveryWrap', wrap IS NOT NULL,
    'recoveryWrap', wrap,
    'recoveryWrapVersion', coalesce(wrapv, '0'));
EXCEPTION WHEN NO_DATA_FOUND THEN
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.managed_review_key(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.managed_review_key(bytea) TO gateway_writer;

-- Registration, normal rewrap and kit rotation. Lock order is the account row,
-- then the kit and session rows, then the key row, and every write is
-- compare-and-swapped on kid plus both versions.
CREATE FUNCTION public.write_managed_review_key(session_digest bytea, change jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS
$$
DECLARE actor record; app uuid; kv bigint; op text; kid text;
        existing record; phrase bytea; bumped bigint;
BEGIN
  SELECT a.id, u.tenant_id, u.review_principal_id INTO STRICT actor
  FROM user_sessions s
  JOIN user_accounts a ON a.id = s.user_id
  JOIN user_workspaces u ON u.user_id = a.id
  WHERE s.digest = session_digest
    AND s.expires_at > now()
    AND s.last_seen_at > now() - interval '30 minutes'
    AND a.disabled_at IS NULL;
  -- Live mapping only, and a session that is still valid when the write lands.
  PERFORM 1 FROM user_accounts a WHERE a.id = actor.id FOR UPDATE;
  SELECT r.version, r.phrase_digest INTO STRICT kv, phrase
    FROM user_recovery r WHERE r.user_id = actor.id FOR UPDATE;
  PERFORM 1 FROM user_sessions s WHERE s.digest = session_digest FOR UPDATE;
  op := change->>'op';
  kid := change->>'keyId';
  app := actor.review_principal_id;
  IF op = 'register' THEN
    IF EXISTS (SELECT 1 FROM review_keys k
               WHERE (k.tenant_id, k.principal_id) = (actor.tenant_id, app))
      THEN RAISE EXCEPTION 'key exists' USING ERRCODE = 'unique_violation';
    END IF;
    IF change ? 'phraseDigest' THEN
      -- Enrollment must match the active kit proof.
      IF phrase IS NULL OR public.recovery_digest(change->>'phraseDigest') IS DISTINCT FROM phrase
        THEN RAISE EXCEPTION 'kit mismatch' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    INSERT INTO review_keys (tenant_id, principal_id, key_id, public_key, wrapped_private_key, wrap_version)
      VALUES (actor.tenant_id, app, kid,
              (change->>'publicKey')::jsonb, change->>'wrappedPrivateKey', 1);
    IF change ? 'recoveryWrap' THEN
      IF kv IS NULL THEN RAISE EXCEPTION 'kit missing' USING ERRCODE = 'check_violation'; END IF;
      IF (change->>'kitVersion')::bigint <> kv
        THEN RAISE EXCEPTION 'recovery changed' USING ERRCODE = 'check_violation';
      END IF;
      INSERT INTO review_recovery_wraps
        (user_id, tenant_id, principal_id, key_id, kit_version, recovery_wrap, wrap_version)
        VALUES (actor.id, actor.tenant_id, app, kid, kv, change->>'recoveryWrap', 1);
    END IF;
    RETURN jsonb_build_object('wrapVersion', '1', 'keyId', kid);
  END IF;
  IF op = 'rewrap' THEN
    -- Restore the normal passphrase wrap, or add a first recovery wrap to a
    -- pre-existing key. The new wrap is bound to the account's current kit
    -- version; nothing here changes the kit itself.
    SELECT k.key_id, k.wrap_version::text INTO STRICT existing
      FROM review_keys k WHERE (k.tenant_id, k.principal_id) = (actor.tenant_id, app);
    IF existing.key_id IS DISTINCT FROM kid
      OR existing.wrap_version IS DISTINCT FROM (change->>'wrapVersion')
      THEN RAISE EXCEPTION 'recovery changed' USING ERRCODE = 'check_violation';
    END IF;
    IF change ? 'wrappedPrivateKey' AND change->>'wrappedPrivateKey' IS NOT NULL THEN
      UPDATE review_keys
        SET wrapped_private_key = change->>'wrappedPrivateKey', wrap_version = wrap_version + 1
        WHERE (tenant_id, principal_id) = (actor.tenant_id, app);
    END IF;
    IF change ? 'recoveryWrap' AND change->>'recoveryWrap' IS NOT NULL THEN
      IF kv IS NULL OR (change->>'kitVersion')::bigint <> kv
        THEN RAISE EXCEPTION 'recovery changed' USING ERRCODE = 'check_violation';
      END IF;
      IF phrase IS NULL OR public.recovery_digest(change->>'phraseDigest') IS DISTINCT FROM phrase
        THEN RAISE EXCEPTION 'kit mismatch' USING ERRCODE = 'check_violation';
      END IF;
      INSERT INTO review_recovery_wraps
        (user_id, tenant_id, principal_id, key_id, kit_version, recovery_wrap, wrap_version)
        VALUES (actor.id, actor.tenant_id, app, kid, kv, change->>'recoveryWrap', 1)
      ON CONFLICT (user_id) DO UPDATE SET
        recovery_wrap = EXCLUDED.recovery_wrap,
        key_id = EXCLUDED.key_id,
        tenant_id = EXCLUDED.tenant_id,
        principal_id = EXCLUDED.principal_id,
        kit_version = EXCLUDED.kit_version,
        wrap_version = review_recovery_wraps.wrap_version + 1;
    END IF;
    SELECT k.wrap_version::text INTO STRICT bumped
      FROM review_keys k WHERE (k.tenant_id, k.principal_id) = (actor.tenant_id, app);
    RETURN jsonb_build_object('wrapVersion', bumped::text, 'keyId', kid);
  END IF;
  IF op = 'rotate_kit' THEN
    -- Whole-kit rotation: the new version, the new account proof digest and the
    -- re-wrapped recovery wrap commit in this single transaction, so a stale
    -- version can never partially consume or change anything.
    SELECT k.key_id, k.wrap_version::text INTO STRICT existing
      FROM review_keys k WHERE (k.tenant_id, k.principal_id) = (actor.tenant_id, app);
    IF existing.key_id IS DISTINCT FROM kid
      OR existing.wrap_version IS DISTINCT FROM (change->>'wrapVersion')
      THEN RAISE EXCEPTION 'recovery changed' USING ERRCODE = 'check_violation';
    END IF;
    IF kv IS NULL OR (change->>'kitVersion')::bigint <> kv OR NOT (change ? 'recoveryWrap' AND change->>'recoveryWrap' IS NOT NULL)
      THEN RAISE EXCEPTION 'recovery changed' USING ERRCODE = 'check_violation';
    END IF;
    -- Authorization is the step-up password already verified by the caller plus
    -- this CAS on the kit version; the new proof digest must be well-formed.
    IF public.recovery_digest(change->>'phraseDigest') IS NULL
      THEN RAISE EXCEPTION 'kit mismatch' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE user_recovery
      SET phrase_digest = public.recovery_digest(change->>'phraseDigest'), version = kv + 1
      WHERE user_id = actor.id;
    IF change ? 'wrappedPrivateKey' AND change->>'wrappedPrivateKey' IS NOT NULL THEN
      UPDATE review_keys
        SET wrapped_private_key = change->>'wrappedPrivateKey', wrap_version = wrap_version + 1
        WHERE (tenant_id, principal_id) = (actor.tenant_id, app);
    END IF;
    INSERT INTO review_recovery_wraps
      (user_id, tenant_id, principal_id, key_id, kit_version, recovery_wrap, wrap_version)
      VALUES (actor.id, actor.tenant_id, app, kid, kv + 1, change->>'recoveryWrap', 1)
    ON CONFLICT (user_id) DO UPDATE SET
      recovery_wrap = EXCLUDED.recovery_wrap,
      key_id = EXCLUDED.key_id,
      tenant_id = EXCLUDED.tenant_id,
      principal_id = EXCLUDED.principal_id,
      kit_version = EXCLUDED.kit_version,
      wrap_version = review_recovery_wraps.wrap_version + 1;
    SELECT k.wrap_version::text INTO STRICT bumped
      FROM review_keys k WHERE (k.tenant_id, k.principal_id) = (actor.tenant_id, app);
    RETURN jsonb_build_object('wrapVersion', bumped::text, 'keyId', kid,
      'kitVersion', (SELECT version::text FROM user_recovery WHERE user_id = actor.id));
  END IF;
  RAISE EXCEPTION 'unknown operation' USING ERRCODE = 'check_violation';
END;
$$;
REVOKE ALL ON FUNCTION public.write_managed_review_key(bytea, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.write_managed_review_key(bytea, jsonb) TO gateway_writer;

-- Whether a workspace is account-managed, so the bearer path can refuse it. The
-- answer comes from stored mapping only; no caller chooses the tenant.
CREATE FUNCTION public.is_managed_workspace(tenant uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT EXISTS (SELECT 1 FROM user_workspaces u WHERE u.tenant_id = tenant) $$;
REVOKE ALL ON FUNCTION public.is_managed_workspace(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_managed_workspace(uuid) TO gateway_api;

-- Once claimed, the raw bearer can neither register nor read a key wrap for that
-- tenant. Writer public-key reads and all private review item RLS stay as they
-- were, so syncing and stored ciphertext are unaffected.
DROP POLICY register_own_key ON review_keys;
CREATE POLICY register_own_key ON review_keys FOR ALL TO gateway_api USING (
  tenant_id::text = current_setting('gateway.tenant', true)
  AND principal_id::text = current_setting('gateway.principal', true)
  AND NOT public.is_managed_workspace(review_keys.tenant_id)
  AND EXISTS (SELECT FROM accounts a JOIN access_grants g ON (g.tenant_id, g.account_id) = (a.tenant_id, a.id)
    WHERE (a.tenant_id, a.review_principal) = (review_keys.tenant_id, review_keys.principal_id) AND g.read_messages)
);
COMMIT;
