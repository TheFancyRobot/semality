# ADR 0003 · Encrypt message payloads and PostgreSQL storage

**Accepted · 29 November 2026**

Semality encrypts each message payload in the application before writing it to PostgreSQL. The key-encryption key is held outside the database. PII and secret redaction defaults on and can be explicitly disabled by a self-hosting operator. Ingestion derives keyword terms and embeddings from the same stored projection. PostgreSQL ranks authorized candidates using those indexes. The gateway decrypts the payload when an authorized read or excerpt requires it and reports whether the stored projection was redacted.

Encrypt the entire PostgreSQL storage footprint at rest, including indexes, transaction logs and temporary files. Apply encryption to snapshots and backups wherever they are stored. The running database can read the keyword terms and vectors; a logical dump can expose them. Apply tenant isolation, least-privilege roles and backup access controls to these sensitive derivatives.

The self-hosted indexed profile uses this design. [ADR 0005](0005-zero-access-review-storage.md) supersedes it for hosted and private email review. The [system design](../architecture.md) describes key custody and the [release tests](../validation.md) cover synthetic redaction markers and storage encryption.
