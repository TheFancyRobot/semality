BEGIN;
-- Human login identity. Distinct from gateway principals: an account never
-- authenticates the REST/MCP bearer path and is never a decryption capability.
CREATE TABLE user_accounts (
  id uuid PRIMARY KEY, username text NOT NULL UNIQUE, password_hash text NOT NULL,
  global_role text NOT NULL CHECK (global_role IN ('user','instance_admin')),
  disabled_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (username = lower(username) AND username ~ '^[a-z0-9][a-z0-9._-]{2,31}$')
);

-- One private workspace per account. review_principal_id is the stable recipient
-- derived from the stored workspace owner at provisioning and never rewritten.
CREATE TABLE user_workspaces (
  user_id uuid PRIMARY KEY REFERENCES user_accounts,
  tenant_id uuid NOT NULL UNIQUE REFERENCES workspaces,
  review_principal_id uuid NOT NULL,
  UNIQUE (user_id,tenant_id)
);
CREATE INDEX user_workspace_tenant ON user_workspaces (tenant_id);

-- Sessions persist so a restart cannot sign users out and so revocation is
-- transactional with password, role and status writes. Only the digest is kept.
CREATE TABLE user_sessions (
  digest bytea PRIMARY KEY CHECK (length(digest) = 32),
  user_id uuid NOT NULL REFERENCES user_accounts,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX user_session_owner ON user_sessions (user_id);

-- Invite tokens are handed out out of band; only their namespace digest is stored.
CREATE TABLE user_invites (
  id uuid PRIMARY KEY, digest bytea NOT NULL UNIQUE CHECK (length(digest) = 32),
  purpose text NOT NULL CHECK (purpose IN ('bootstrap','instance','legacy')),
  bound_username text NOT NULL, legacy_tenant_id uuid REFERENCES workspaces,
  created_by uuid REFERENCES user_accounts,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  consumed_at timestamptz, revoked_at timestamptz
);
CREATE INDEX user_invite_open ON user_invites (bound_username)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

-- The user-held recovery kit. Digests only: the phrase, its derived proof and the
-- password-only code never reach the server in any form.
CREATE TABLE user_recovery (
  user_id uuid PRIMARY KEY REFERENCES user_accounts,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  phrase_digest bytea CHECK (phrase_digest IS NULL OR length(phrase_digest) = 32),
  reset_code_digest bytea CHECK (reset_code_digest IS NULL OR length(reset_code_digest) = 32),
  CHECK (phrase_digest IS NOT NULL OR reset_code_digest IS NOT NULL)
);

-- Fixed-window metering that survives process restarts.
CREATE TABLE identity_rate_limits (
  bucket text NOT NULL, window_start timestamptz NOT NULL, hits integer NOT NULL CHECK (hits >= 0),
  PRIMARY KEY (bucket,window_start)
);

-- Content-free audit: no usernames, tokens, bodies, mailbox references or text.
CREATE TABLE identity_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(), actor_user_id uuid REFERENCES user_accounts,
  action text NOT NULL, org_id uuid, target_user_id uuid REFERENCES user_accounts
);
CREATE INDEX identity_event_time ON identity_events (occurred_at DESC);
CREATE INDEX user_account_username ON user_accounts (username);

-- Account mode signs users in through operator-registered first-party web OAuth
-- clients while existing native credentials keep refreshing with native config.
ALTER TABLE mailbox_connections
  ADD COLUMN oauth_client_kind text NOT NULL DEFAULT 'native'
  CHECK (oauth_client_kind IN ('native','web'));

-- Identity and recovery data belong to the trusted dashboard operator process.
-- gateway_api and PUBLIC receive no grant, so the bearer path cannot read them.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON user_accounts,user_workspaces,user_sessions,user_invites,user_recovery,identity_rate_limits,identity_events
  TO gateway_writer;

-- Role/status writers serialize on this transaction-scoped advisory lock so a
-- concurrent reset cannot resurrect a session and the last admin cannot vanish.
CREATE FUNCTION identity_admin_lock() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT pg_catalog.pg_advisory_xact_lock(914528731) $$;
REVOKE ALL ON FUNCTION identity_admin_lock() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity_admin_lock() TO gateway_writer;
COMMIT;
