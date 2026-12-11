BEGIN;
CREATE TABLE account_passkeys (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 1366),
  rp_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES user_accounts ON DELETE CASCADE,
  public_key bytea NOT NULL,
  counter bigint NOT NULL CHECK (counter >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  review_wrap text CHECK (length(review_wrap) <= 16384),
  review_key_id text,
  CHECK ((review_wrap IS NULL) = (review_key_id IS NULL))
);
CREATE INDEX account_passkeys_user ON account_passkeys(user_id,rp_id);
CREATE TABLE passkey_challenges (
  digest bytea PRIMARY KEY,
  challenge text NOT NULL,
  origin text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('register','login','unlock')),
  session_digest bytea REFERENCES user_sessions(digest) ON DELETE CASCADE,
  CHECK ((purpose = 'login') = (session_digest IS NULL)),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes'
);
CREATE INDEX passkey_challenge_expiry ON passkey_challenges(expires_at);
GRANT SELECT, INSERT, DELETE ON passkey_challenges TO gateway_dashboard;
GRANT SELECT, INSERT, DELETE, UPDATE(counter,review_wrap,review_key_id) ON account_passkeys TO gateway_dashboard;
COMMIT;
