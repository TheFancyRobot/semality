# ADR 0004 · Personal mailbox sign-in, synchronization and disclosure

**Implemented in the self-hosted preview · 29 November 2026**

## Context

A mailbox owner wants to search email that predates installation. The existing receipt demo uses a shared synthetic tenant and temporary storage. Real email requires explicit consent, durable checkpoints, local redaction and a human owner credential.

## Decision

Run the owner profile with its own persistent PostgreSQL volume, generated tenant, API credential and worker secrets. Use the provider's native authorization-code flow with a loopback callback, state and PKCE. Request Gmail read-only access or delegated Microsoft Graph Mail.Read with offline access. The operator's CLI initiates consent. Agent tools expose local reads. The owner credential has access to one private collection per connected mailbox. Existing demo principals receive no grants.

Provider app registration belongs to the release publisher or deployment operator. Mailbox owners authorize read-only access in their browser. Official local CLI builds can use publisher-provisioned public client IDs and the existing PKCE loopback callback. Independent installations can supply their own registrations. The planned hosted product needs its own web client, registered HTTPS callback and server-side credential custody. A hosted sign-in relay is not a dependency of the local profile. [Google client registration policy](https://developers.google.com/identity/protocols/oauth2/policies) · [Web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server)

Each page is fetched and projected outside the database transaction. Redaction is enabled by default and can be explicitly disabled in the self-hosted worker settings. Under a fenced lease, the worker commits the projection, collection membership, unavailable-item records, missing-vector jobs and encrypted continuation together. Keep an account's original round start across retries so a resumed import cannot claim a newer synchronization time than its evidence supports.

The credential and cursor encryption key is independent of the content key. Stable account-scoped message IDs preserve links during replay. Local keyword and vector indexes protect search availability during provider outages. Oversized or unsupported messages produce a coverage gap. An unavailable detector stops the page for retry. Access-grant revocation, connection disposal and mailbox data deletion are independent of source-mailbox writes.

The owner chooses all, none or specific eligible folders before the first import. Store the selection encrypted and track per-message folder membership with account-scoped keyed identifiers. Each edit fences older workers and starts a fresh reconciliation. The same transaction removes locally indexed messages with no verified overlap, so both REST and MCP immediately observe the change. Existing connections retain their previous all-folders scope on upgrade.

A new connection defaults to the past 30 UTC calendar days, converted once to an inclusive start date. The owner may widen or narrow that date independently of the folder selection. Reuse the same connection lock, scope generation and historical reconciliation for both edits. Moving the date forward drops older messages, indexes and pending jobs in the settings transaction. Search reports the boundary and clips complete intervals to the portion actually imported. A database lease check prevents older workers from claiming a date-bounded connection during an upgrade.

## Tradeoffs and remaining evidence

A fixed start date bounds initial work while retaining imported messages as they age. The number of messages depends on traffic within the chosen period. Gmail can reduce the initial listing using a date query. For Hotmail we accept the cost of paging over folder metadata to avoid the 5,000-message cap on date-filtered Graph delta queries. Only eligible message bodies enter the processing pipeline. [Gmail search](https://developers.google.com/workspace/gmail/api/guides/filtering) · [Microsoft Graph delta](https://learn.microsoft.com/en-us/graph/delta-query-messages)

Changing scope can repeat history reads for retained folders. This lets the two providers share one recovery rule and prevents a cursor from a narrower selection from skipping historical mail. Saving distinct folder IDs makes explicit selections stable across renames. Choosing all opts into future eligible folders.

One local operator can connect one mailbox of each provider. Dedicated browser consent and separate keys add setup steps. They keep provider credentials and real mailbox history out of the demo and consumer APIs. An expired or revoked refresh grant causes local cleanup. This can require a new import when a short-lived Google Testing grant expires.

The host must protect the Docker volume and backups because PostgreSQL operates on searchable terms and vectors. Named volumes provide persistence across container restarts. Volume encryption and encrypted backup recovery remain deployment responsibilities. Live two-account validation, hosted provider approval and SOC 2 operating evidence remain separate release gates. [Personal setup](../personal-mail.md) · [Provider review](../providers.md) · [Hosted controls](../hosted-assurance.md)
