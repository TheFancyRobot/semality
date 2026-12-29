# Public interfaces for review

The [self-hosted app access candidate](applications.md) documents named bearer credentials, limits and source links. The running gateway serves its implemented contract at `GET /openapi.json`. The broader REST and MCP lists below include proposals.

## Shared search contract

The [draft OpenAPI operation](contracts/search.openapi.yaml) defines the search wire format. MCP uses its SearchRequest and SearchResult schemas for tool input and structured output. In implementation, generate these representations from a single set of Effect Schemas and compare them to reviewed contract fixtures. A bounded page of hits can have complete corpus coverage even when another result page is available.

`POST /v1/search` and MCP `search_emails` call a single PostgreSQL-backed search service. User queries never reach a mail provider. Application reads and search results use locally persisted redacted projections. Both accept a query, mode (keyword, semantic, hybrid), optional account IDs, permitted opaque sender/recipient IDs and explicit category filters, a received-time range, message or thread grouping, page limit and opaque cursor. The service does not infer application-specific intent from the query. UTC intervals are start-inclusive and end-exclusive. The authenticated principal determines tenant and available accounts. An explicit unavailable account ID gets the same generic response as an unknown ID. Omitted accounts mean all accounts granted to the caller. No client-supplied tenant or profile overrides identity.

For account-managed workspaces, send `POST /v1/search` to the dashboard origin (locally `http://127.0.0.1:3473`). Same-origin requests use the sign-in session cookie, `Content-Type: application/json`, and `X-Semality-Workspace: 1`. The dashboard forwards the search to the loopback gateway, which resolves the live session to the personal workspace owner and applies the existing collection grants. For example, send `{"query":"invoice","mode":"keyword","limit":25}`. Standalone REST and MCP consumers use their existing bearer credentials.

Keyword search uses the caller's terms against the authorized local index. Only an explicit keyword request in a signed-in owner session can match raw mail stored after a redaction opt-out. Semantic and hybrid search mask recognized secrets and run the query through the local PII analyzer before embedding. The candidate rechecks the search principal and model destination at each outbound request. Revoked access stops the search even when the model asks for smaller inputs. If the analyzer fails, hybrid search reports keyword-only coverage over eligible redacted mail and semantic-only search returns an availability error. [Release privacy policy](security.md#model-inputs-for-the-first-public-release)

Search embeddings and model classification share a final settings check. A concurrent settings update can return HTTP 409 with `inference_destination_changed`. Retry after the update finishes. HTTP 503 with `inference_check_unavailable` means the gateway could not run the check. MCP returns the same codes as tool errors. Both stop the request without a keyword or rules fallback.

If masking leaves only privacy markers and punctuation, the candidate sends no embedding request. Hybrid search returns local keyword results with `effectiveMode` set to `keyword`, `completeForRequestedMode` set to `false` and `semantic_query_redacted` in the account's `reasons`. With semantic-only search, REST returns HTTP 422 and MCP returns a tool error with the same code. Ask for a topic, product or reference. Repeating the identical query cannot recover the masked term.

[Example request and response](contracts/search-example.json) shows one synthetic query across both providers. Identifiers are gateway UUIDs. Results include source account, stable message/thread IDs, excerpt, time, and projection provenance. Grouped results count and display only visible messages. Exact rank scores, raw embeddings and provider IDs are internal.

Each authorized, requested account has a coverage entry even for zero hits. It reports the scope the caller can search, requested interval, verified complete subintervals for the effective mode, as-of time, effective mode, and reasons for gaps. A complete interval requires successful enumeration of the defined folder/label scope, reconciled changes through the as-of time, and all indexes required by that mode. First/last message timestamps alone cannot prove coverage. An account still importing reports only locally verified coverage. An empty local result cannot trigger synchronization. A folder excluded by policy is revealed only to clients allowed to know its scope.

Hybrid degradation is explicit at account level. Overall completeness for the requested mode requires complete intervals and the requested mode for every targeted account. Missing indexes, import lag beyond the service freshness target, unsupported operations, an expired cursor undergoing reconciliation, policy restrictions, or unavailable inference must be visible when they affect the answer. A semantic-only request with no eligible search backend returns an availability error.

Use signed or server-side opaque pagination bound to principal, normalized query, grants, projection revisions and index generation. Reauthenticate and check current permissions on every page. Invalidate obsolete cursors with a restartable error. Page and byte quotas are shared by REST and MCP; sorting options use an allowlist with stable ID tie breakers.

## Implemented message retrieval

`GET /v1/accounts/{accountId}/messages/{messageId}` and MCP `get_email({accountId, messageId})` share an application service. Both IDs are gateway UUIDs. The service returns the source account, message and thread IDs, received time, redacted subject and body, and redaction provenance. Each read requires explicit read permission on a collection containing that message. The service commits a disclosure audit before returning content. Search access alone cannot authorize a full-body read. MCP lists the tool only while a read grant exists and rechecks the grant on invocation. Reading requires neither a model nor a provider connection.

`POST /v1/classify` and MCP `classify_email` classify a single readable message using the same read grant and audit as `get_email`. Supply `accountId`, `messageId`, and an optional `method` of `auto` (default), `regex`, or `llm`. The deployment can lock classification to either single method. The result includes labels, classification source, address rule coverage, and the message's redaction provenance. For a model request the candidate rechecks the caller and source after provider credentials are ready, then again before returning the result. A failed check stops classification, including automatic fallback. Access can change between the last database check and dispatch. A request already sent cannot be recalled.

## Chronological message listing

`POST /v1/messages/list` and MCP `list_emails` return the same local message references. Supply a UTC `receivedRange` with inclusive `start` and exclusive `end`, an account-qualified `thread` with `accountId` and `threadId`, or both. For the Action Items queue, the client converts local calendar boundaries to UTC. Optional `accountIds` narrow the caller’s current grants. A thread request can name only its own account. `limit` defaults to 25 and accepts 1–100.

Each reference contains `accountId`, `messageId`, `threadId`, `receivedAt`, and `readState` (`read`, `unread` or `unknown`). Only messages with verified redacted projections in a granted collection contribute to results and cursors. Existing messages retain unknown read state until the provider supplies it. Results are ordered newest first, with account and message IDs breaking ties. Pass the same request with `cursor` set to the previous `nextCursor`. A null cursor ends the list. On `409 stale_cursor`, restart from the newest page. An unavailable account returns 404 whether it is unknown or outside the grant. Each successful page commits a disclosure audit. Full message text needs a separate read grant.

Per-account `coverage` includes the last completed sync (`asOf`), the import start, complete time intervals and reasons for incomplete coverage. `completeForScope` describes import coverage for the authorized scope, independently of pagination or any future attention assessment. A known gap in a granted collection conservatively withholds complete intervals because its received time may be unknown. Listing reads from the local gateway and makes zero model or provider calls.

The dashboard sends up to 100 account and message ID pairs to `POST /v1/review/cards`. Each returned card includes its redacted subject, saved assessment, categories and source version. Reading a card requires the message read grant and records a disclosure. The response omits inaccessible references and message bodies. A pending assessment carries `assessmentPending: true`. Indexed classification runs in the worker independently of this request.

## Encrypted review items

A dedicated review bearer credential calls `GET /v1/review/key`. For a private mailbox, the response includes the owner identity and either the public key with its wrapped private key or a null key for first enrollment. The browser registers its public JWK and passphrase-wrapped private JWE using `POST /v1/review/key`. Registration is insert-only. A competing enrollment returns 409 and the browser reloads the existing key.

The chronological listing marks private references with `encryptedReview: true`. Read the envelope with `GET /v1/review/items/{accountId}/{messageId}`. The gateway rechecks the recipient and current collection read grant and audits the disclosure. The response contains a single compact JWE. Only the browser unlocks the displayed review. The ordinary full-text source and search endpoints serve indexed mailboxes. [Key custody and stored fields](security.md#private-review-storage)

A queue client can request `queueCache: true` on the listing. Each currently readable card then has an opaque `cacheKey` for that credential and exact revision. Search-only grants receive references without a key. To revalidate older follow-ups, send `messageIds` for up to 100 bookmarks, one account in `accountIds`, and `queueCache: true`. Use `x-semality-queue-cache: 1` on a private item read or indexed cards request to obtain the key for the returned source. A client saves the result only when the listing and read agree. Treat the key as secret and keep it out of durable browser storage and logs. Issuing keys records a read disclosure.

## Versioned sources for applications

The local review requests `GET /v1/accounts/{accountId}/messages/{messageId}?projection=redacted`. With a review credential, MCP `get_email` uses the same versioned source read. All message reads check the message-read grant and authenticated positive redaction flag in one audited transaction. Raw, unmarked and unavailable sources receive the same 404 when the caller has a read grant. The candidate review response includes an opaque `sourceVersion` and a `retentionDeadline` UTC timestamp. The latter is null for indexed mail without a rolling limit and omitted from an unlimited private envelope. A deadline is an upper bound. The source can become unavailable earlier. The first-party app keeps edits in memory and checks the source version before copying. A review credential is restricted to listing and versioned source reads.

Durable work requires an effective retention deadline. A saved result expires at the earliest deadline among its sources. Reopening it requires a fresh authorized read of each source. A changed version invalidates the result and a withdrawn grant makes it unavailable. [Application architecture](architecture.md#applications-on-the-gateway)

## REST surface

| Resource | v1 behavior |
|---|---|
| Accounts, messages and threads | List accessible accounts, list/filter visible messages, get a projected message and retrieve a thread built from permitted members. Return the same unavailable response for absent and forbidden message IDs. |
| Attachments and categories | Read safe attachment metadata, list categories, filter by category. Owner endpoints create categories and rules, review corrections, and explicitly approve collection membership. |
| Connections and sync | Operator starts a provider-specific consent flow, completes a bound callback, inspects per-account health and coverage, requests a sync job when supported, or disconnects. Initial connection and resync use idempotency keys scoped to principal and request contents. |
| Administration | Separate capabilities for principals, scoped credentials, grants, privacy policies, jobs, audit, export and deletion. Sensitive changes require authenticated human approval. Health probes disclose minimal status. |

Define request, success and tagged error schemas in Effect; generate OpenAPI and validate against actual handlers in CI. List operations support bounded keyset pagination. Errors include a stable code, safe message and correlation ID. Use HTTP 400 for malformed requests, 401 for invalid credentials, 403 for a missing operation capability, 404 for an unavailable target, 409 for a stale cursor or conflicting idempotency key, 429 for exhausted budgets and 503 for unavailable required dependencies. Include retry guidance only when safe. Sensitive responses use private, no-store caching. A generated TypeScript client can follow once the contracts stabilize.

## MCP surface

| Tool | Required capability | Result |
|---|---|---|
| search_emails | search | Same validated input and structured search result as REST |
| list_emails | Collection access | Chronological redacted message references, read state, next cursor and per-account coverage |
| list_email_accounts | accounts.read | Authorized account IDs, display names and permitted capabilities |
| get_email / get_thread | messages.read / threads.read | Projected message or authorized thread members |
| classify_email | messages.read | On-demand classification of one readable message |
| list_categories | categories.read | Visible category metadata |
| get_attachment_metadata | attachments.metadata | Safe fields from a visible parent message |
| get_sync_status | sync.status | Coverage and freshness for permitted accounts |

Use scoped Streamable HTTP with OAuth discovery, PKCE for interactive clients, resource/audience validation, and constrained service-account grants for unattended clients. Recheck the live grant for every call. The stdio bridge authenticates to the gateway with a scoped credential. Typed outputs carry untrusted mailbox text in data fields. Tool descriptions and operation names are static. Keep discovery authorization-aware and protect its cache. Tools cover the MVP; introduce a resource URI only if it provides useful client navigation and passes identical read checks. Exercise current protocol negotiation with Hermes and an independent client. [MCP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) · [Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) · [Hermes client](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp)
