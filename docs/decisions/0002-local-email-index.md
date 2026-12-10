# ADR 0002 · Search the local PostgreSQL corpus

**Accepted · 29 November 2026**

[ADR 0005](0005-zero-access-review-storage.md) supersedes the hosted review portion of this decision. The corpus below serves indexed self-hosted mailboxes.

The gateway synchronizes read-only provider data independently of consumer requests. Ingestion redacts PII and secrets by default, with an explicit self-hosted opt-out, and persists encrypted messages. Embeddings and keyword terms are derived from the same stored projection. PostgreSQL is the sole corpus for keyword, semantic and hybrid search through REST and MCP. Applications own domain-specific query interpretation and retrieval workflows.

This boundary permits historical queries while provider endpoints are unavailable and prevents user search terms from reaching providers. It also makes import completeness, freshness and provider permission to retain the corpus explicit release dependencies. A miss returns local coverage information. Search cannot fetch missing messages or schedule a provider query. Fields removed by default-on redaction cannot be recovered through the gateway.

The encryption design, database trust boundary and redaction failure handling are in the [system design](../architecture.md). The [acceptance tests](../validation.md) require zero provider traffic on search and inspect both redaction modes using synthetic sensitive markers.
