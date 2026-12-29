BEGIN;
CREATE TABLE application_clients (
  tenant_id uuid NOT NULL REFERENCES workspaces, id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  version integer NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL, revoked_at timestamptz,
  budget_start timestamptz NOT NULL DEFAULT now(),
  calls integer NOT NULL DEFAULT 0, bytes integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,id) REFERENCES principals
);
CREATE UNIQUE INDEX application_names ON application_clients (tenant_id, lower(name)) WHERE revoked_at IS NULL;
CREATE TABLE application_events (
  tenant_id uuid NOT NULL, client_id uuid NOT NULL, version integer NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  operation text NOT NULL CHECK (operation IN ('issue','replace','revoke','withdraw')),
  account_ids uuid[] NOT NULL, read_messages boolean NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,client_id,version),
  FOREIGN KEY (tenant_id,client_id) REFERENCES application_clients
);
GRANT SELECT, INSERT, UPDATE ON application_clients TO gateway_writer;
GRANT INSERT ON application_events TO gateway_writer;

-- New mail in the approved collection is in scope. An edited collection requires fresh consent.
CREATE FUNCTION withdraw_application_scope() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.share_scope_version = OLD.share_scope_version THEN RETURN NULL; END IF;
  -- Owner edits take the client lock before replacing their grant rows.
  PERFORM c.id FROM application_clients c JOIN access_grants g
    ON (c.tenant_id,c.id)=(g.tenant_id,g.principal_id)
    WHERE (g.tenant_id,g.account_id)=(OLD.tenant_id,OLD.account_id)
    ORDER BY c.id FOR UPDATE OF c;
  WITH removed AS (
    DELETE FROM access_grants g USING application_clients c
    WHERE (g.tenant_id,g.principal_id)=(c.tenant_id,c.id)
      AND (g.tenant_id,g.account_id)=(OLD.tenant_id,OLD.account_id)
    RETURNING g.principal_id
  ), changed AS (
    UPDATE application_clients SET version=version+1
    WHERE tenant_id=OLD.tenant_id AND id IN (SELECT principal_id FROM removed)
    RETURNING *
  )
  INSERT INTO application_events (tenant_id,client_id,version,operation,account_ids,read_messages,expires_at)
    SELECT tenant_id,id,version,'withdraw',ARRAY[OLD.account_id],false,expires_at FROM changed;
  RETURN NULL;
END;
$$;
CREATE TRIGGER application_scope_change AFTER UPDATE OF share_scope_version OR DELETE ON mailbox_connections
  FOR EACH ROW EXECUTE FUNCTION withdraw_application_scope();

-- A workspace claim or owner suspension ends all outstanding delegation.
CREATE FUNCTION retire_applications() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE tenant uuid;
BEGIN
  IF TG_TABLE_NAME='user_accounts' THEN
    SELECT tenant_id INTO tenant FROM user_workspaces WHERE user_id=NEW.id;
  ELSE
    tenant:=NEW.tenant_id;
  END IF;
  PERFORM id FROM application_clients WHERE tenant_id=tenant AND revoked_at IS NULL ORDER BY id FOR UPDATE;
  DELETE FROM access_grants g USING application_clients c WHERE g.tenant_id=tenant
    AND (g.tenant_id,g.principal_id)=(c.tenant_id,c.id);
  WITH changed AS (
    UPDATE application_clients SET version=version+1,revoked_at=now()
      WHERE tenant_id=tenant AND revoked_at IS NULL RETURNING *
  )
  INSERT INTO application_events (tenant_id,client_id,version,operation,account_ids,read_messages,expires_at)
    SELECT tenant_id,id,version,'revoke','{}',false,expires_at FROM changed;
  RETURN NULL;
END;
$$;
CREATE TRIGGER retire_legacy_applications AFTER INSERT ON user_workspaces
  FOR EACH ROW EXECUTE FUNCTION retire_applications();
CREATE TRIGGER retire_disabled_applications AFTER UPDATE OF disabled_at ON user_accounts
  FOR EACH ROW WHEN (OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL) EXECUTE FUNCTION retire_applications();

CREATE OR REPLACE FUNCTION public.authenticate(digest text) RETURNS TABLE (tenant_id uuid, principal_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT p.tenant_id,p.id FROM principals p
  LEFT JOIN application_clients c ON (c.tenant_id,c.id)=(p.tenant_id,p.id)
  WHERE p.token_hash=digest AND (c.id IS NULL OR (
    c.revoked_at IS NULL AND c.expires_at>statement_timestamp()
    AND NOT EXISTS (SELECT FROM user_workspaces u JOIN user_accounts a ON a.id=u.user_id
      WHERE u.tenant_id=c.tenant_id AND a.disabled_at IS NOT NULL)
    AND EXISTS (SELECT FROM access_grants g WHERE (g.tenant_id,g.principal_id)=(c.tenant_id,c.id))
    AND NOT EXISTS (
      SELECT FROM access_grants g JOIN workspaces w USING (tenant_id)
      WHERE (g.tenant_id,g.principal_id)=(c.tenant_id,c.id)
        AND NOT EXISTS (SELECT FROM access_grants own
          WHERE (own.tenant_id,own.principal_id,own.account_id,own.collection_id)=
            (g.tenant_id,w.owner_id,g.account_id,g.collection_id) AND own.read_messages)
    )
  ))
$$;

-- NULL version reserves one call. Returning a result rechecks the same grant and charges bytes.
CREATE FUNCTION public.charge_application(digest text, expected integer, size_bytes integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c application_clients%ROWTYPE;
BEGIN
  SELECT a.* INTO c FROM application_clients a JOIN authenticate(digest) p
    ON (a.tenant_id,a.id)=(p.tenant_id,p.principal_id) FOR UPDATE OF a;
  IF NOT FOUND OR c.version<>expected OR c.revoked_at IS NOT NULL OR c.expires_at<=clock_timestamp()
    THEN RETURN -1; END IF;
  IF c.budget_start<=clock_timestamp()-interval '1 minute' THEN
    c.budget_start:=clock_timestamp(); c.calls:=0; c.bytes:=0;
  END IF;
  IF expected IS NULL THEN c.calls:=c.calls+1; END IF;
  IF c.calls>60 OR c.bytes>=4194304 OR size_bytes<0 OR size_bytes>4194304-c.bytes THEN RETURN 0; END IF;
  UPDATE application_clients SET calls=c.calls, bytes=c.bytes+size_bytes, budget_start=c.budget_start
    WHERE tenant_id=c.tenant_id AND id=c.id;
  RETURN c.version;
END;
$$;
REVOKE ALL ON FUNCTION public.charge_application(text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.charge_application(text,integer,integer) TO gateway_api;
COMMIT;
