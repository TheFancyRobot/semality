# Back up and rehearse a local restore

This self-hosted candidate procedure covers PostgreSQL 16 with pgvector, Docker Compose, Bash and OpenSSL 3. Use a disposable database for rehearsals. The restore check destroys its own test container when it exits. Keep a separate, trusted copy of the archive.

## Check where data lands

Check the host encryption status for the actual VM disk or volume and the locations below. A named Docker volume alone tells you nothing about encryption. On Docker Desktop for Mac, locate the active disk image in Docker settings. Use `df -P` on that file, `diskutil info` on the reported mount and `fdesetup status`. On another host, use its volume manager. Include swap, snapshots, temporary files and exported logs in the deployment review.

```bash
docker compose --env-file .secrets/mailbox/compose.env -f compose.mailbox.yaml \
  exec -T db sh -c 'readlink -f "$PGDATA/pg_wal"
    df -P "$PGDATA" "$PGDATA/pg_wal"
    exec psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB"' <<'SQL'
SHOW data_directory;
SHOW default_tablespace;
SHOW temp_tablespaces;
SHOW archive_mode;
SELECT spcname,pg_tablespace_location(oid) FROM pg_tablespace;
SQL
```

Inspect any alternate tablespaces or archive destinations separately. The optional index contains readable search terms and vectors. The database also holds credentials in encrypted form, metadata and private review envelopes. Protect the entire database, WAL and backups. Disk encryption does not prevent access by an administrator of a running system.

## Create a protected snapshot

1. Use an encrypted destination and a trusted RSA recovery certificate provisioned separately. Verify its fingerprint through a trusted channel. Store the private key separately from the server and backups. Preserve the matching configuration and key versions in an independent secret store, including the original OAuth storage key, refresh key and content key. Leave browser recovery phrases with owners.
2. Stop the application, watcher, delivery and worker processes. Leave the database running. From the matching clean checkout set `BACKUP_ROOT` to an existing private directory and `RECIPIENT_CERT` to the PEM certificate path. Run the following in a fresh Bash session. Check available memory and storage before a large dump. This example was tested on a small synthetic installation.
3. Record the archive digest, exact source revision, PostgreSQL image ID and key versions in a trusted inventory outside the backup. Preserve the image by immutable digest or in a trusted registry. Keep the archive according to a defined deletion schedule. Treat any `partial` file as unusable.

```bash
set -euo pipefail
umask 077
compose_mailbox() {
  docker compose --env-file .secrets/mailbox/compose.env -f compose.mailbox.yaml "$@"
}
backup=$(mktemp -d "$BACKUP_ROOT/semality.XXXXXXXX")
compose_mailbox exec -T db sh -c 'exec pg_dump -Fc -U postgres -d "$POSTGRES_DB"' |
  openssl cms -encrypt -binary -aes-256-gcm -outform DER \
    -recip "$RECIPIENT_CERT" -keyopt rsa_padding_mode:oaep -out "$backup/partial"
mv "$backup/partial" "$backup/database.cms"
openssl dgst -sha256 "$backup/database.cms"
docker inspect --format '{{.Image}}' "$(compose_mailbox ps -q db)"
git rev-parse HEAD
```

## Rehearse in isolation

On a trusted recovery machine, verify the archive digest against the independent inventory before opening it. Anyone with a public certificate can encrypt a replacement archive. PostgreSQL restores execute code from the source. Use the matching release and local image. Set `ARCHIVE`, `DB_IMAGE`, `RECIPIENT_CERT`, `RECIPIENT_KEY` and a private `RECOVERY_ROOT` on encrypted storage. The root needs room for a plaintext dump. The command verifies decryption **before** starting a database or reading the dump. Check for leftover scratch files after an abrupt interruption.

```bash
set -euo pipefail
umask 077
(
  scratch=$(mktemp -d "$RECOVERY_ROOT/check.XXXXXXXX")
  lab=
  cleanup_lab() {
    if [ -f "$scratch/database.dump" ]; then unlink "$scratch/database.dump"; fi
    rmdir "$scratch"
    if [ -n "$lab" ]; then docker stop "$lab" >/dev/null; fi
  }
  trap cleanup_lab EXIT
  openssl cms -decrypt -binary -inform DER -in "$ARCHIVE" \
    -recip "$RECIPIENT_CERT" -inkey "$RECIPIENT_KEY" -out "$scratch/database.dump"
  lab=$(POSTGRES_PASSWORD=$(openssl rand -hex 32) docker run --rm -d --network none \
    -e POSTGRES_PASSWORD -e POSTGRES_DB=recovery "$DB_IMAGE")
  for i in {1..60}; do
    if docker exec "$lab" pg_isready -qh 127.0.0.1 -U postgres -d recovery; then break; fi
    sleep 1
  done
  lab_sql() {
    docker exec -i "$lab" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d recovery
  }
  lab_sql <<'SQL'
CREATE ROLE gateway_api NOLOGIN;
CREATE ROLE gateway_writer NOLOGIN;
CREATE ROLE gateway_dashboard NOLOGIN IN ROLE gateway_writer;
SQL
  docker exec -i "$lab" pg_restore --single-transaction --exit-on-error --no-owner \
    -U postgres -d recovery < "$scratch/database.dump"
  lab_sql < scripts/quarantine-applications.sql
  lab_sql <<'SQL'
SELECT 'connections',count(*) FROM mailbox_connections;
SELECT 'revoked apps',count(*) FROM application_clients WHERE revoked_at IS NOT NULL;
SELECT 'usable apps',count(*) FROM application_clients WHERE revoked_at IS NULL;
SELECT 'runtime logins',count(*) FROM pg_roles
  WHERE rolname IN ('gateway_api','gateway_writer','gateway_dashboard') AND rolcanlogin;
SQL
)
```

The first number is the number of expired items removed. Check the connection and revocation counts against the inventory. Both usable applications and runtime logins must be zero. Failure stops the rehearsal. The quarantine check needs at least migration 049. The current candidate upgrade includes 052. Restore older snapshots under their own version and follow the upgrade path while isolated.

## Rehearse an unopened report

With the [native test setup](validation.md#synthetic-gmail-tasks-ingestion-and-search), run `npm run test:mailbox-native -- --gmail-tasks --gmail-report --recovery` against disposable fixtures. The candidate test makes the first of two cited messages expire in 30 seconds. It backs up the encrypted report before anyone opens it and restores it without a network. Both databases must give the report the first source's deadline.

After that deadline, opening the original must fail. The first cleanup in each database must remove two items and a second pass must remove zero. On the restored copy the envelope, source snapshot and key reference must be empty. The later message must survive. This check passed locally with synthetic mail. It does not verify how long a backup service keeps older copies.

## Before allowing a real recovery to serve traffic

Keep all runtime logins and external networking disabled on a separate recovery deployment. Apply the same quarantine step. Disable schedules and outgoing deliveries, invalidate sessions and reconcile owner access, provider disconnections, deletions, narrower scopes, retention changes and key rotations against trusted records kept outside the backup. Repeat expiry. Check tenant isolation, citations and saved review access with the owners. Require fresh app grants. If the post-snapshot record is incomplete, keep the affected data unavailable. A restored database cannot supply a record of later deletions.

The [synthetic recovery drill](validation.md#local-backup-and-crash-recovery) exercises deletion replay and crash recovery. It does not establish the production recovery point or recovery time. Record both during an off-machine exercise with the actual backup service and key custody process.

[PostgreSQL dump](https://www.postgresql.org/docs/16/app-pgdump.html) · [PostgreSQL restore and trust requirements](https://www.postgresql.org/docs/16/app-pgrestore.html) · [OpenSSL CMS](https://docs.openssl.org/3.0/man1/openssl-cms/)
