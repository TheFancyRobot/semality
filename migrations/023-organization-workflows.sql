BEGIN;
-- Organizations share count workflows only: they never gain a mail workspace,
-- a principal, or any personal scope.
CREATE TABLE organizations (
  id uuid PRIMARY KEY, name text NOT NULL CHECK (name <> '' AND length(name) <= 80),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- role is scoped membership, independent of the deployment global role.
CREATE TABLE organization_members (
  org_id uuid NOT NULL REFERENCES organizations, user_id uuid NOT NULL REFERENCES user_accounts,
  role text NOT NULL CHECK (role IN ('owner','admin','member')), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id,user_id)
);
CREATE INDEX organization_member_user ON organization_members (user_id);
-- Organization invites are username-bound, hash-only, single-use and expire in 24h.
-- An invite names a deployment user who is not yet a member, so it references the
-- account and organization only.
CREATE TABLE organization_invites (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations,
  user_id uuid NOT NULL REFERENCES user_accounts, digest bytea NOT NULL UNIQUE CHECK (length(digest) = 32),
  created_by uuid REFERENCES user_accounts,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  consumed_at timestamptz, revoked_at timestamptz
);
-- One pending invite per person per organization; a consumed or revoked link
-- never blocks issuing a fresh one.
CREATE UNIQUE INDEX organization_invite_open ON organization_invites (org_id,user_id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

-- One scope per workflow tenant: either an existing personal workspace or an
-- organization. The scope id equals the referenced row id so every existing
-- composite (tenant_id,id) key keeps working unchanged.
CREATE TABLE workflow_scopes (
  id uuid PRIMARY KEY,
  personal_tenant_id uuid UNIQUE REFERENCES workspaces,
  org_id uuid UNIQUE REFERENCES organizations,
  -- Backfilled personal installs keep their existing uncapped behaviour; scopes
  -- created for new public accounts are bounded like organization scopes.
  capped boolean NOT NULL DEFAULT true,
  CHECK ((personal_tenant_id IS NULL) <> (org_id IS NULL)),
  CHECK (id = coalesce(personal_tenant_id,org_id))
);
INSERT INTO workflow_scopes (id,personal_tenant_id,capped)
  SELECT tenant_id,tenant_id,false FROM workspaces;
-- Legacy, demo and managed provisioning of a workspace always gets its scope.
CREATE FUNCTION ensure_personal_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO workflow_scopes (id,personal_tenant_id) VALUES (NEW.tenant_id,NEW.tenant_id)
    ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workspace_scope AFTER INSERT ON workspaces
  FOR EACH ROW EXECUTE FUNCTION ensure_personal_scope();
CREATE FUNCTION ensure_organization_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO workflow_scopes (id,org_id) VALUES (NEW.id,NEW.id)
    ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER organization_scope AFTER INSERT ON organizations
  FOR EACH ROW EXECUTE FUNCTION ensure_organization_scope();

-- Repoint the four workflow tables at scopes instead of mail workspaces. Column
-- names, composite ids and the delivery-to-hook key stay as they were.
ALTER TABLE workspace_tasks DROP CONSTRAINT workspace_tasks_tenant_id_fkey;
ALTER TABLE workspace_runs DROP CONSTRAINT workspace_runs_tenant_id_fkey;
ALTER TABLE workspace_hooks DROP CONSTRAINT workspace_hooks_tenant_id_fkey;
ALTER TABLE workspace_tasks ADD CONSTRAINT workspace_tasks_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES workflow_scopes;
ALTER TABLE workspace_runs ADD CONSTRAINT workspace_runs_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES workflow_scopes;
ALTER TABLE workspace_hooks ADD CONSTRAINT workspace_hooks_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES workflow_scopes;

ALTER TABLE workspace_tasks ADD COLUMN scope_version bigint NOT NULL DEFAULT 1;
ALTER TABLE mailbox_connections ADD COLUMN share_scope_version bigint NOT NULL DEFAULT 1;

-- One explicitly consented count source per organization task. Every reference is
-- composite so a scope cannot be reinterpreted, and dropping the source's
-- connection removes the grant.
ALTER TABLE mailbox_connections
  ADD UNIQUE (tenant_id,account_id,collection_id);
CREATE TABLE org_task_sources (
  id uuid NOT NULL UNIQUE, org_id uuid NOT NULL, task_id uuid NOT NULL,
  source_user_id uuid NOT NULL, personal_tenant_id uuid NOT NULL,
  account_id uuid NOT NULL, collection_id uuid NOT NULL,
  share_scope_version bigint NOT NULL, task_version bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id,task_id),
  FOREIGN KEY (org_id,task_id) REFERENCES workspace_tasks (tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (org_id,source_user_id) REFERENCES organization_members (org_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY (source_user_id,personal_tenant_id) REFERENCES user_workspaces (user_id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (personal_tenant_id,account_id,collection_id)
    REFERENCES mailbox_connections (tenant_id,account_id,collection_id) ON DELETE CASCADE
);
CREATE INDEX org_task_source_owner ON org_task_sources (source_user_id);
ALTER TABLE workspace_runs ADD COLUMN org_source_id uuid REFERENCES org_task_sources(id) ON DELETE CASCADE;
ALTER TABLE workspace_deliveries ADD COLUMN org_source_id uuid REFERENCES org_task_sources(id) ON DELETE CASCADE;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON organizations,organization_members,organization_invites,workflow_scopes,org_task_sources
  TO gateway_writer;

-- Membership writers take the shared global lock first, then the organization row.
CREATE FUNCTION organization_lock(org uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT pg_catalog.pg_advisory_xact_lock(hashtextextended('semality/org/v1/' || org::text, 914528731)) $$;
REVOKE ALL ON FUNCTION organization_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION organization_lock(uuid) TO gateway_writer;

-- One active owner per organization, enforced in the database as well as the API.
CREATE FUNCTION require_active_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM organization_members
      WHERE org_id=COALESCE(NEW.org_id,OLD.org_id) AND role='owner') = 0 THEN
    RAISE EXCEPTION 'organization owner required' USING ERRCODE='23514';
  END IF;
  RETURN COALESCE(NEW,OLD);
END;
$$;
CREATE TRIGGER organization_owner_required AFTER DELETE OR UPDATE OF role ON organization_members
  FOR EACH ROW EXECUTE FUNCTION require_active_owner();
COMMIT;
