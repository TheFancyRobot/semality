BEGIN;
CREATE TABLE opaque_server_setup (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  sealed_setup text NOT NULL
);
CREATE TABLE opaque_login_challenges (
  digest bytea PRIMARY KEY CHECK (length(digest)=32),
  sealed_state text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '2 minutes'
);
CREATE INDEX opaque_login_expiry ON opaque_login_challenges(expires_at);
CREATE TABLE account_vaults (
  user_id uuid PRIMARY KEY REFERENCES user_accounts ON DELETE CASCADE,
  vault_id uuid NOT NULL UNIQUE,
  password_wrap text CHECK (length(password_wrap) <= 512),
  recovery_wrap text NOT NULL CHECK (length(recovery_wrap)<=512),
  recipient_id text,
  recipient_wrap text CHECK (length(recipient_wrap)<=16384),
  revision bigint NOT NULL DEFAULT 1,
  CHECK ((recipient_id IS NULL)=(recipient_wrap IS NULL))
);
GRANT SELECT, INSERT ON opaque_server_setup TO gateway_dashboard;
GRANT SELECT, INSERT, DELETE ON opaque_login_challenges TO gateway_dashboard;
GRANT SELECT, INSERT, UPDATE ON account_vaults TO gateway_dashboard;
COMMIT;
