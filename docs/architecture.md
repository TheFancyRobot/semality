# System and data design

The account dashboard resolves personal workspace access, deployment administration and organization membership separately. The RBAC reference covers how a request acquires its scope, where PostgreSQL enforces ownership and when an existing session loses access. [Dashboard roles and permissions](rbac.md)

## Planned first mailbox connection

Both managed dashboard entry points will parse the request once and use only the selected provider's registered web client. Keep one short-lived attempt per personal workspace and provider in the dashboard process. Bind the single-use state and PKCE verifier to the initiating session and a separate callback cookie. Expose only whether consent is pending. A denied, replayed or expired callback must not link a mailbox. Recheck the active session, owner and workspace before token exchange, before Inbox lookup and inside the connection transaction after provider access. Expiry while the provider is responding must stop the next request. Callback redirects must omit provider data.

Use the initial read-only access token to select Gmail's system label or the folder returned by [Microsoft Graph's well-known Inbox name](https://learn.microsoft.com/en-us/graph/api/resources/mailfolder?view=graph-rest-1.0). Save only that selection, 30 days of history, the encrypted refresh credential and its client type for private reviews. A missing Inbox stops setup. The local desktop flow keeps its own registration and uses the same Inbox lookup. Confirm connection from persisted mailbox state. Exercise both HTTP flows with simulated providers and measure a clean browser connection through the first cited request separately from live provider acceptance.

After the provider redirects, signal the initiating tab over the existing account channel without sending account or consent data. It will fetch mailbox state directly and check again on focus. Keep polling as a fallback. An expired attempt or denial must not produce a connected notice.

## Planned local review corrections

Add **Edit labels** beside the selected message's existing controls. The owner can change the displayed topic and attention routing independently, including marking an unsupported request or deadline as uncertain. Uncertain mail keeps its evidence for checking and loses the suggested request and date. The original settings remain available. Keep existing draft edits and the one-click Attention control.

Store overrides only with the tab's message notes. Reopen the authorized source on save. Reject a stale edit and clear the override on revision change, access loss, expiry or lock. Preserve the source classifier, encrypted review, browser cache and approved training labels. A temporary correction must not create a persistent follow-up, change the provider, train a model or share an example. Test keyboard use, narrow screens, restoration and source changes with fictional mail. Use short topic names on small screens and system colors and borders for primary controls in forced-colors mode.

## Message storage and search boundary

New private review mailboxes keep original mail at the provider and encrypt saved review items for the owner's browser. The server-side searchable corpus described below applies to indexed self-hosted mailboxes. [Zero-access review storage decision](decisions/0005-zero-access-review-storage.md)

Future changes to sign-in and recipient keys must keep previously saved records readable by their authorized owner. The [v1 browser compatibility test](../scripts/legacy-review-browser.test.mjs) opens frozen fictional messages, labels, thread assessments, task reports and local follow-ups using a standalone unlock secret or a managed recovery wrap. The [database upgrade test](../test/legacy-review-upgrade.test.mjs) loads the same records under the migration 036 schema and checks ciphertext, wrapped keys and access after subsequent migrations.

The synchronization worker fetches a message by provider identity and normalizes it in bounded memory. With default redaction enabled, a local detector strips detected PII and secrets from the body, subject, address fields, quoted history, filenames and other free text before the first durable content write. Omit unnecessary headers, raw MIME, attachments and reversible placeholder mappings. Use opaque participant IDs if needed and limit address filtering to permitted identities. Connection and credential records are separate from searchable email content.

Store one message payload per tenant/account/message revision using application-side authenticated envelope encryption. Bind ciphertext to its tenant, account, message and revision, and hold the key-encryption key outside PostgreSQL. Record whether the payload was redacted so search and read responses report provenance accurately. Derive full-text terms from the stored payload. Restrict raw terms to signed-in owner keyword retrieval and require verified redaction before embedding any message or chunk. Migration 030 removes vectors and pending jobs from raw and unverified revisions. Persist vectors with their source revision, model, dimensions and policy version. A failed required detector leaves only an opaque retry reference. A failed embedding leaves keyword search available and semantic coverage pending. Domain-specific interpretation belongs to consuming applications.

PostgreSQL compares numeric vectors and matches lexemes inside the trusted database process. Protect these derived fields with encrypted volumes, WAL, temporary storage, snapshots and backups, plus restricted database roles and TLS. Application-encrypted payloads and storage-encrypted search structures provide different protection against a database administrator. Decrypt an authorized message projection to render its excerpt; avoid a second plaintext body or chunk-text column. [PostgreSQL encryption options](https://www.postgresql.org/docs/current/encryption-options.html) · [pgvector](https://github.com/pgvector/pgvector)

The REST/MCP search service depends on authorization, local records and indexes, audit, local query redaction and configured query embedding. Search can report an import gap. Synchronization runs independently under the account's consent. Cache misses, stale coverage, model outages and empty results leave provider access with the sync worker.

## Action Items queue rendering

When a selected message's card or thread assessment changes, the reader should recheck the source and update its evidence and actions. Equivalent assessments should preserve the mounted editor. A decision saved while a follow-up read is in progress should take precedence over that read's earlier snapshot.

For the same thread revision, a completed assessment should take precedence over a pending response. When bookmark and chronological lookups return different revisions, the chronological listing should determine the displayed result.

Chronological pages and saved follow-ups should hydrate independently. A cache hit should retry a missing bookmark and honor a status change made in another tab. The reader should update the message controls and each conversation member's completion label in place. Refresh should recheck the selected conversation and resume any interrupted message opening while keeping unchanged queue rows and the current draft mounted.

As review pages arrive, the browser should keep one mounted row per visible account and conversation. A later page can add a row, change its position, or update individual fields such as the message count or representative title. The row button and its SVG should retain their identity across those changes. Loading progress and filter counts should update independently. Locking the review or hiding the tab discards rendered mail. The warm-start path keeps same-scope rows mounted during refresh. Each browser history entry remembers the selected queue tab, Marketing filter and expanded row limit. The first authorized queue load after mount or lock reads those preferences, including after standalone credential entry and browser back-forward cache restoration. On reload the list appears with its first authorized rows or a confirmed empty result. Mail text and credentials stay out of navigation history. On reopening, the gateway lists currently readable references with a purpose-specific, per-revision cache key. The browser restores private cards under the unlocked portable vault key, or reopens the original owner-encrypted envelopes on older accounts. Indexed cards are encrypted locally with the scoped key. The browser stores a one-way digest for lookup. New or revised reviews load in the background. Removal, grant changes, and scope switches invalidate the affected rows. The browser still checks the current source before opening a message or acting on it.

## Applications on the gateway

### Planned self-hosted release checks

Before staging a report for browser key migration, lock its run and verify the same unexpired envelope in the staging transaction. Clean up staged copies on every report deletion, including rows already cleared. Preserve the existing source and grant verification on opening and confirmation.

Allow classification to resume after an interrupted final lease. A fifth attempt with a live lease belongs to its claimant. A fifth completed failure remains exhausted. An expired unfinished claim may be reclaimed when the workspace is enabled. Keep embedding source changes and failed source checks distinct from inference outages in operator diagnostics.

Apply financial qualifiers to the event they describe in both deterministic classification and model evidence. Preserve confirmed orders followed by future shipping and payments with no additional fee. Reject a trailing condition on the payment or refund itself, a denied order and a quote that omits a qualifying condition in its source.

Review follow-up for the candidate. Compare account UUIDs in canonical form, including duplicate detection. Use only the database layer for offline key rotation so a saved inference profile is irrelevant. Cover credential strings surrounded by Markdown punctuation and count bill inference calls across grant and detector failures. Preserve factual prerequisites alongside user preferences in Action Items. A quoted request for clarification may describe an unresolved deadline without transferring that uncertainty to the request. Existing indexed mail without a stored provider link can gain it on the next provider update. Explain this limit explicitly to app owners.

Package Semality under the owner's selected Apache License 2.0. Include the unmodified license in the repository root and use the SPDX identifier `Apache-2.0` in the npm manifest and lockfile. Keep npm publication disabled and retain existing third-party notices.

Every report step should mask secrets and run the rendered instruction through the same local detector before dispatch to any model, including loopback. Recheck the run lease, task version, mailbox grant and contributing revisions before sending each batch or derived query. Keep provider calls outside database transactions. A failed detector should block the affected request and leave only an operational error code for retry. Measure missed synthetic secrets and retained task facts with the configured local detector.

An owner should be able to name an application, choose indexed mailbox collections, set an expiry and grant search alone or search plus message reads. Each application gets a distinct principal. Show a new bearer once and retain only its verifier. Rotate it on scope replacement, revoke it independently, and preserve its disclosure history. The gateway should reject expired credentials and disabled owners. A change to a mailbox's sharing scope must withdraw that collection until the owner explicitly approves it again. The personal dashboard should use the authenticated workspace for changes, with no management operations on the bearer API.

Proposed limits for the new app credentials are 60 data calls and 4 MiB of serialized results per minute per principal, shared between REST and MCP. Reserve a call before work, then check the credential and scope version again and charge the result before returning it. A rotation must preserve usage. Keep account login, review credentials and existing operator access independent. Claiming a legacy workspace should retire its app credentials. Record grant changes with opaque identifiers, timestamps and permission metadata only.

Account-mode changes should repeat the existing sign-in proof and check the verified session inside the grant transaction. The legacy dashboard should verify its configured workspace owner. Bind each approval to the displayed account ID and sharing version. Reject stale edits, paused or private collections, and delegation beyond the owner's readable scope.

Disabling an account should retire its app credentials in the same transaction. Re-enabling sign-in must not restore them. The native smoke test should exercise separate REST and SDK principals on the same redacted fixture, with optional Hermes discovery and tool calls in an isolated temporary profile. No real mailbox, agent conversation or model account is needed for this check.

For an indexed mailbox, keep a validated provider link encrypted separately from the searchable projection. Bind it to the message revision and disclose it only on an audited, authorized redacted message read through REST or MCP. Reconcile older messages on their next provider update without changing the content revision or invalidating reports. For an older verified redacted index, also fill a missing citation when an authorized owner preview has already obtained a valid link. Check the same grant credential, folder scope, source type, revision and eligibility when the provider responds. Bind the encrypted URL to that revision in a conditional write. Never copy preview text, repair private review storage through this path, relink an unredacted record, or fetch a message for an application read. Leave the sync cursor, user corrections and scheduled report scope unchanged. A missing or invalid link leaves the message readable without a link. Search, listings and reads stay local. Exercise two independent clients, including rotation, expiry, scope changes, revocation during inference and mixed-access conversations.

The mailbox CLI should describe the explicit local index option and the owner-only keyword path for raw history. Application credentials must never convert that history into model input.

### Application responsibilities

The gateway owns provider consent, synchronization, privacy processing, search, generic categories, scoped reads and disclosure audits. A consuming application owns triage, summarization, action extraction, drafting and the review interface. The first-party Action Items queue now consumes the listing and redacted source-read operations. Its first implementation uses extractive rules and editable draft templates in the browser. On-demand questions, model-assisted summaries and the inbox integration remain planned.

1. **Resolve the scope.** A small local application opens beside the user's existing inbox. It uses its own revocable credential and the existing REST/MCP search and message-read services. Full text requires a read grant. A later inbox panel uses the same contract and a credential restricted to its configured gateway origin. Provider tokens stay with the connector. The panel can operate without reading the inbox page or acquiring compose permissions.
2. **Populate the Action Items queue.** The gateway lists authorized redacted messages in received order for a time window or an account-qualified thread. Ranked search serves project questions. Populate the queue with the latest seven local calendar days in the selected scope plus retained, unresolved follow-ups. Include recently read requests as well as unread mail. Deduplicate by account and message ID, reconcile edits and dismissals, and refresh coverage on opening. Show the window, last sync and any pending analysis. Reserve an all-clear for a fully assessed scope. [Listing contract](interfaces.md#chronological-message-listing)
3. **Explain the work.** Use the 15 topic categories as context. Summarize what happened in a message or long thread and extract the current request, assignee and deadline. Only individually readable messages contribute. Cite the authorized source version and passage behind each material conclusion. When later mail changes a date, show the change. A copied recipient, forwarded request or masked name can leave ownership unclear. Surface that uncertainty, and leave unsupported dates empty. Prioritize supported, time-sensitive requests and group informational mail.
4. **Hand the decision back to the owner.** The user can correct a suggestion, complete or dismiss a follow-up locally, or request editable reply text. Copying a draft leaves the follow-up open. A visible later reply can support a suggestion to close it. The owner makes that decision. Check the relevant grant before generating or displaying a draft. The user reviews the wording, chooses the recipient and sends in their mail client. A provider-saved draft would require a separate mailbox-write decision.
5. **Protect saved work.** The candidate review read supplies an opaque source version and the UTC deadline, or null when no rolling limit applies. The local UI keeps follow-ups, drafts and corrections in the open tab, rechecks the source before copying and drops edits when a version changes. Durable results will require encryption, binding to the owner, application grant, source, policy and model versions, and removal at the earliest contributing deadline. Recheck all sources on access and invalidate text and counts after a revision, grant loss or deletion. Use recurring feedback to write synthetic evaluation cases before promoting a shared default. Independent applications control copies they have already received. [Versioned source contract](interfaces.md#versioned-sources-for-applications) · [Model-input policy](security.md#model-inputs-for-the-first-public-release)

Sync normalizes Gmail's `UNREAD` label and Graph's `isRead` flag, including read-state updates received after import. Existing rows report unknown until reconciled. A read-state change preserves the content revision and its indexes. Opening Action Items leaves provider read state untouched. A scheduled briefing can reuse the same listing, source checks and review controls if users want delivery at a particular time. [Gmail system labels](https://developers.google.com/workspace/gmail/api/guides/labels) · [Microsoft Graph message deltas](https://learn.microsoft.com/en-us/graph/api/message-delta?view=graph-rest-1.0)

## Processes and dependencies

One TypeScript application image provides API, worker, and admin CLI entry points. Compose runs the API and worker with distinct database roles against PostgreSQL with pgvector. Only the API exposes a consumer port. A single host can run all roles. Operators can scale the workers separately and reserve connection-pool capacity for interactive queries. Classification and embeddings have independent provider adapters and default to a local OpenAI-compatible server. A superadmin can configure one external inference provider for the entire deployment. The dashboard uses the Effect AI client for the selected protocol to fetch the model catalog. Workers use the saved model IDs when they run chat and embedding requests. Review coverage records whether a single-message assessment reached a limit during text preparation or at the provider. [Inference settings](inference.md) · [Action Items size notices](action-items-training.md#understand-size-notices-in-action-items)

| Boundary | Owns |
|---|---|
| API and MCP | Authenticate each request, validate Effect Schemas, resolve the principal and call the same application service. Serialize the authorized projection. |
| Authorization and disclosure | Compute current tenant, account and collection access, field restrictions and quota. Produce a constrained database query and allowed content projection. Authorize all thread members individually. |
| Provider connector | Hold provider credentials, negotiate consent, read provider objects, enforce upstream limits and emit normalized changes. |
| Intelligence | Receive the minimum permitted text for one task. Run classification or embeddings on the persisted projection with bounded resources. Return schema-validated output and processing provenance. |
| Storage and jobs | Own SQL transactions, revision checks, leases, coverage evidence, purge state, and index generations. PostgreSQL is authoritative for gateway state; provider mailboxes remain authoritative for source changes. |

Use Effect 4 services and Layers, Effect Schema and Config, tagged domain errors, scoped pool/client acquisition, streams for bounded imports, schedules for transient retries, and interruption on shutdown or revocation. Run effects at process or transport boundaries. Proposed dependency baseline is Effect 4.1.7, Node 26 LTS, the matching Node platform, PostgreSQL, Vitest and OpenTelemetry Effect integrations, and the official MCP TypeScript SDK 2.4 line. Check peer dependencies and pin the compatible set at implementation. Run the same DB, streaming, cancellation and shutdown suite under Bun before advertising parity. [Effect release](https://effect.website/blog/releases/effect/40) · [Effect source guide](https://github.com/Effect-TS/effect/blob/main/LLMS.md) · [Node releases](https://nodejs.org/en/about/previous-releases) · [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v2.4.0)

## Proposed PostgreSQL schema

Public entities have opaque UUIDs. Every tenant-owned row carries a non-null tenant ID. Child tables use composite foreign keys that include tenant and, for mailbox data, account. IDs below denote keys, not an executable migration. Mail addresses, participants and terms can be sensitive.

| Relations | Key relationships and constraints |
|---|---|
| tenants, users, memberships, service_accounts, credentials | Grant a user membership in a tenant or bind a service account to one tenant. Credentials store verifier/hash, expiry and revocation state. Separate OAuth issuer records from provider tokens. |
| connections, accounts, credential_secrets | Connection owns provider/route, consent and epoch. Account references connection and a provider account identity. Vault role alone reads envelope-encrypted refresh material and wrapped data keys. |
| threads, messages, participants, containers, memberships_of_messages, attachments | Message belongs to one account and optionally a thread. Unique provider key per account and object type. Store distinct received and authored dates, tombstone, source revision, container type and attachment metadata. Use a raw Internet Message-ID only in memory as a threading hint; it can contain an address. Preserve distinct copies across accounts. |
| categories, category_rules, assignments, collections, collection_members, grants, disclosure_policies | Store user rules, multi-label assignments, source and reviewed corrections. Separate owner-approved collection membership and capability grants from assignments. Policy revision changes invalidate cached decisions and derived projections. |
| message_content, projections, chunks, embeddings, processing_runs | Encrypted message payload, redacted by default with provenance recording its mode. Searchable projections carry source, policy and detector revisions. Chunks include message offsets and a GIN-indexed text-search vector. Embeddings are keyed by message revision, optional chunk, model generation and dimension; separate incompatible dimensions. Track classification model, prompt, rule version, abstention, timing and usage. |
| sync_scopes, checkpoints, coverage, jobs, audit_events, domain_events | Scope a checkpoint by account, collection and epoch. Keep page continuation distinct from a completed checkpoint. Track enumeration and indexing progress separately. Audit access and lifecycle changes without bodies or query text. Insert versioned event IDs transactionally with state changes. |

Use row-level security with transaction-local tenant context on pooled connections. Force RLS where appropriate; the runtime roles cannot own protected tables or bypass RLS. Repositories must further intersect with account and collection grants. Restrict migrations, backup and cross-tenant maintenance to distinct roles. Index by tenant/account/date and provider identity before adding optional vector indexes. [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)

## Synchronization and durable work

### Planned account watcher scheduling

In account mode, give each due connection a free slot as soon as capacity returns. Keep the limit of four active syncs and the existing database lease. A slow import or Gmail quota wait occupies only its own slot. Visit connections in round-robin order and skip running, disabled or cooling connections. Recheck ownership at dispatch, start the one-minute minimum delay at completion and honor any longer provider wait. Tie the running operations to the watcher's lifetime so shutdown releases their leases. Keep the two independent legacy loops and the manual sync contract.

Exercise a stalled sync alongside other tenants, including dispatch beyond the first four, a disabled account, a delayed retry and interruption. Check that a provider denying permission cannot trigger a broader lookup, a checkpoint reset or disclosure of the upstream error text.

### Existing sync flow

The first private mailbox sync records the attention classifier and increments the folder version. Scope edits made with an earlier version are rejected. Dashboard tests that exercise a successful scope edit should wait for the initial sync to finish before opening the folder selector.

The Integrations page requests a background sync and reads progress from the mailbox status on subsequent dashboard polls. A slow provider or review model can take longer than the HTTPS proxy allows for one request. The import owns its database lease independently of the browser connection. Repeated requests for an active mailbox share the running import. A manual request retries once when a competing lease ends during the status check. Paused folders report their own status. The dashboard tracks its background imports and waits briefly for their lease releases on shutdown. For model failures, both the saved status and the immediate notification link superadmins to Model selections. PostgreSQL records the last operational failure code on the affected mailbox and clears it when a subsequent attempt commits progress. Private imports assess and checkpoint each message before requesting the next. The Action Items worker allows five minutes per model call on a saved inference connection, and renews the mailbox lease while preparing a private review. Losing the lease cancels the in-flight assessment. A failed assessment leaves its message pending at the last committed cursor.

The foundation implements embedding jobs in PostgreSQL. A message write and its missing-vector job commit together. An opaque lease fences competing workers and a revision check prevents stale publication. Successful indexing removes the job in the same transaction. Queue records contain IDs, revision, retry state and an error code. The worker reads encrypted message content from the message row. Personal Gmail and Hotmail synchronization now persists an encrypted cursor with each committed page. The local owner can search partial imports. Coverage records a completed poll or unresolved message gaps. A per-account lease prevents competing writers. [Personal deployment](personal-mail.md)


1. Connect only after consent. Bind route, retention policy and epoch. Enumerate supported collections, persist the initial observation point where available, then import pages. Limit provider calls and bytes per account and fairly schedule across tenants.
2. For each page, transactionally upsert normalized rows and memberships, enqueue required work and advance the appropriate continuation. Deduplicate on account, object revision, task and policy/model generation. Replay is safe after a crash. Finalize coverage only after reconciling concurrent changes and accounting for every eligible page and processing task.
3. Use a PostgreSQL job system such as pg-boss. Verify same-transaction enqueue and integration with the chosen SQL layer before adoption. Jobs carry identifiers; workers acquire current consent before reads and check the connection epoch and policy revision at commit. Throttling and transient failures back off with jitter. Revoked credentials pause work; persistent failures retain an inspectable dead letter and mark affected coverage partial. [pg-boss delivery and transactions](https://pgboss.io/introduction)
4. Serve live requests during imports using separate concurrency and pool budgets. Report processed counts and backlog to owners. Support cancellation, lease recovery, and graceful shutdown. An expired provider cursor starts a new reconciliation generation. Disclose only still-valid rows and mark affected coverage incomplete until reconciliation finishes. Apply provider deletions immediately to search visibility.

## Intelligence, search and retention

- Normalize MIME into authored text, quoted blocks, signature candidates and safe attachment metadata. Prefer an existing bounded MIME parser when payloads require parsing. Retain offsets for highlighting; exclude repeated quoted text from search by default. Strip remote HTML resources before display. [MIME](https://www.rfc-editor.org/rfc/rfc2045) · [PostalMime](https://github.com/postalsys/postal-mime)
- Apply deterministic classification rules first. When unresolved, ask the configured classifier for an array of known category IDs or abstention. Record meaningful confidence with its source; an uncalibrated model score is informational. Protect human corrections from reprocessing. Learn an explicit reviewed rule. Aggregate visible message labels at thread-read time.
- First produce a disclosure-safe search representation. Rank only currently authorized messages with compatible projections, including subject, sender metadata, matched terms and excerpts. Use PostgreSQL FTS and exact pgvector ranking over the eligible subset as baselines. Fuse authorized keyword/vector rankings with reciprocal-rank fusion, deduplicate chunks per message, and use a stable message-ID tie breaker. Add approximate vector indexes only after measuring filtered recall. [PostgreSQL text search](https://www.postgresql.org/docs/current/textsearch-indexes.html) · [pgvector](https://github.com/pgvector/pgvector#filtering)
- Record each index generation's model, dimension, preprocessing and disclosure policy. Build and verify a replacement before switching queries. A stricter policy immediately excludes old projections even during reindexing. Query embeddings use the matching generation and their own redaction and egress check. Filters operate only on retained message metadata and permitted opaque identities.
- **Retention:** limit which messages are imported and how long their encrypted payloads and indexes are kept. Re-embed retained text locally. Expiry removes the payload, lexemes, chunks and vectors and reduces reported coverage. A storage-policy change cannot recover fields removed by an earlier redaction pass.
- Separate classification and embedding services with independent endpoints, timeouts, bounded retries and concurrency. Keep a local profile for each. Measure a small local classifier and embedding model on synthetic mail before choosing defaults. If inference is down, hybrid may return an explicit keyword fallback; semantic-only requests report unavailability. Never route to an external endpoint as an implicit retry.

### Planned authorization checks during Action Items generation

A provider page, a local detector and the queue for a loaded model can each take long enough for the owner to change access. Verify the connection lease and current retention boundary when a provider page arrives, again before private review, and when a model call actually leaves the queue. Before each indexed assessment request check the current redacted revision and live job lease, including expiry through the existing row policy. Use the conversation's authorized source snapshot for each reader. A system provider change during a multi-pass assessment must stop further requests to the old configuration.

Extend the same boundary to an embedding provider that requests smaller inputs. Before every additional piece, verify the worker's source revision and lease or the caller's authorization, including the report scope, and the selected destination. Stop splitting when the check fails. A failed authorization must never become a keyword fallback. Avoid claiming or publishing background sync, category, embedding and Action Items work for disabled managed owners. Exclude disabled owners' paused indexing work from the active health totals. Keep standalone workspaces eligible and keep expiry cleanup active for all workspaces.

Keep the checks short and release database locks before network calls. Retain the independent write and disclosure checks. Revocation can stop later work but cannot retract a request already sent. Exercise disconnect while a page waits, supersession in the inference queue and changes between model passes. Continue processing unrelated authorized work.

### Planned release measurements

Keep the original 15-message search benchmark reproducible. Add a separate two-mailbox evaluation with paired judgments, distinct wording, date exclusions and a withheld near-match in each account. Import the synthetic records through the normal indexed sync, sanitizer and embedding worker. Give both data sets fixed category annotations to isolate filtering from classification. Measure keyword, exact-vector and hybrid ranking per account and together, including a grouped conversation. Reject any scope, date, category or grouping violation regardless of score. Report only fixture names, counts, model settings and metrics.

Keep the original, partially judged category regression unchanged. Add a second synthetic evaluation where every built-in label is judged on each message. Include distinct standalone, overlapping and negative examples. Score omissions and unsupported extra labels, publish per-label support and rates and count exact message matches. Freeze the examples before comparing local methods. This set measures development quality. Approval thresholds and a blind pilot evaluation remain separate.

Extend the built-in rules for common transaction notices, delivery and booking confirmations, account and software notifications, editorial digests and memberships. Require affirmative evidence for a financial event in the redacted text. Keep denials, samples, reminders, unconfirmed orders and pending credits separate from completed transactions. Check model quotes against the surrounding clause. Preserve the separate attention policy, custom rules and manual corrections. Version the classification changes so operators can reprocess stale assignments. Compare all three methods against the frozen development set and retain the original regression checks.

Check the summary selector on threads with concurrent requests, cancellation, superseded dates, uncertain assignments and conflicts across sources. Identify the state of each distinct task independently before picking the bounded set of exact source passages. A new topic must not make an older open request disappear. Compare presentation order while keeping sentences within each message in their original order. Offer the model just the passage numbers in the input and retain the independent bounds check on return. Compare the original and revised instructions with the same local model. Do not expand saved data, add a summary schedule or change the permissions of the owner-initiated operation.

Replay planted credentials through the native indexed ingestion path, including a rejected document embedding and a retry. Inspect the term vector, ciphertext, queued job metadata, both captured document attempts and semantic queries. Compare the explicitly unredacted account with its redacted reimport. Only the synthetic fixture may adjust a retry's due time.

Extend the synthetic privacy corpus to include the credential formats actually generated by Semality, credential-bearing database URLs, labeled recovery phrases, API tokens, multiline secrets, Unicode participant names and common reply boundaries. Check each known secret before the loopback detector as well as in the stored projection. Count misses and retained amounts, references and dates without logging source text or canaries. Treat a reply draft as local browser state. Plant a private marker during edit, copy, refresh and grant withdrawal and reject any observed marker in application requests, browser logs or persistent browser state.

Test the local retrieval contract after import without any provider route. Compare REST and the MCP SDK on two pages, an empty range and stale coverage for each ranking mode. Check that reads leave the sync and job state unchanged. Exercise the deterministic suite in a container with only loopback networking and separately repeat the local-model tests with live loopback inference. Keep the detector and disclosure-store failure tests enabled. An isolated network fixture is independent of live provider qualification.

Derive evaluation labels from the gateway taxonomy. Keep the existing required and forbidden category checks. Score explicitly judged labels separately from unjudged predictions, report support, precision, recall, F1, macro F1 and empty predictions, and make missing evidence visible. For Action Items retain the three-way confusion matrix and count uncertain routing separately from missing model verdicts. Logs should identify a case by its position in a versioned split, with no subject, message, query or model response. Keep fixture thresholds separate from pilot acceptance.

Use the normal summary selector and redacted synthetic sources to check citation integrity, unsupported deadlines and missing requests. Measure the owner's first partial view and returning queue in a clean browser profile. Exercise concurrent synthetic imports and gateway reads in disposable PostgreSQL with an interrupted page and restart. Collect local durations, queue age, resource use and per-tenant progress without sending telemetry.

In the candidate, make the structured answer format explicit to both local readers. Keep the current agreement rule and surface an incomplete second verdict separately from a genuine disagreement. Never repair incomplete model JSON into an actionable request. Require support in the cited text before adding an elective condition to a required remedy. Carry forward completed short indexed reviews from the preceding policy and retry uncertain results during that upgrade. For summaries, make source order and passage identifiers explicit and require exact authored passages when scoring requests and deadlines. Retain the one-call selector, existing model configuration and citation checks.

Keep foreground reads bounded during import. Look up each requested account and message by key and support membership checks in that same order. Preserve PostgreSQL row policies, current collection grants, disclosure auditing, the five-second statement timeout and batch deduplication. Measure both the interrupted import and the peer that keeps running. A failed foreground response fails the drill.

The browser measurement uses the fictional dashboard's encrypted review flow. Commit an initial page, pause the remaining fixture pages, and time key creation through the first cited request and repeated transitions back to the queue. Measure the same transitions again once the last page is visible. The demo excludes real consent, inference, detector latency and human time to judge the result.

For a selected summary passage that explicitly says the owner is unassigned or the deadline is disputed, show the quote under unclear. This guard can only lower certainty. It cannot add an obligation, guess an owner or copy a new date into a response. Include multi-message reversals, distinct simultaneous requests, quoted instructions and ordinary confirmations in the regression set.

### Planned rolling retention for the self-hosted candidate

Keep the original enumeration date in the authenticated rolling cursor. Use it for Gmail page parameters and provider cursor validation across UTC day boundaries. Continue to check every metadata record and message against the current cutoff before body reads and persistence. A changed scope still clears the checkpoint, and an invalid provider history token still requires reconciliation. Re-read an open item's deadline on every verification, including unchanged content. Track deadlines on conversation subjects outside the current page, and remove them even while the selected draft has focus.

Attempt every configured mailbox in a sweep, even if one cleanup transaction fails. Return a content-free failure after processing the others. A retry should only find unfinished work. A deleted private item must also retire staged message, label and thread upgrades when the deletion comes from an ordinary scope edit or provider update. Serialize staging with removal of its source. Remove staged reports when their source run is cleared or deleted. Use an explicit last-place temporary schema on privileged application functions. Exercise both an injected cleanup error and normal scope changes with active browser sessions.

Keep the existing inclusive history start, including its CLI meaning. Add a separate, optional number of UTC calendar days to a mailbox's existing scope editor. One day keeps today's mail. An empty setting preserves fixed history. Use the later of the two dates for import, original preview and coverage. Show the effective limit when delegating access. Validate the owner's scope version and the range 1–36,500 before changing anything. A saved change fences ongoing imports and withdraws existing application scope and report grants like other scope edits. Warn before discarding local data. An older client omitting the setting must preserve it.

Derive each indexed or private item's deadline from its received date and the mailbox setting. Enforce that deadline at the database read boundary for the API, dashboard and workers, independent of successful provider contact. Apply the same rule to reports at their earliest checked source deadline. Clear superseded saved report material when changing retention. Thread reviews already require the exact visible source set. Drop staged review upgrades with their expired sources. Retain operational counts, audit IDs and provider gaps without content. A disabled or extended limit must never make an already expired local copy reappear. A fresh import may pull it again from the provider if the new scope permits it.

Use a writer-only cleanup routine scoped to a locked mailbox. Remove expired membership rows, payloads, terms, vectors, pending jobs, folder mappings, private envelopes, labels and dependent thread results. Clear report ciphertext and source snapshots while keeping scheduler occurrence identity. Run cleanup locally during watch, sync, scope change and disconnect, including for connections without a working provider. Include an offline operator sweep for restarts and isolated restores. Record deletion lag separately from the logical UTC deadline. The provider, backups, external clients and copies already received by an owner have their own lifetimes. Revalidate source access before using saved browser state. Exercise a stopped watcher, policy changes, stale edits, an unaffected peer, both storage modes, reports and repeat cleanup on disposable data.

## Operations and deployment

### Planned release evidence

Publish a self-hosted operating envelope alongside the validation results. Separate configured limits, measured results and unqualified deployments. Link each H1–H10 scenario to a repeatable check and call out any missing real-provider, workload or policy evidence.

Trace each provider data class from collection through storage, disclosure, expiry, deletion and restore. Account for copies outside PostgreSQL, including a browser, a model endpoint, a training collector and an application that has already read a result. Record where the current implementation has no time bound or cannot withdraw a copy. Keep the engineering inventory separate from provider permission and release approval.

### Planned local health snapshot

Expose an operator-only, read-only command for a content-free installation snapshot. Use the existing worker database connection without starting an inference profile, web service or provider session. Use the local storage key only to distinguish an empty folder selection from active work. Aggregate sync freshness, incomplete imports, unavailable items, errors, index retries and recent report outcomes. Exclude paused and disabled connections from active sync alerts. Keep incomplete and quiet systems distinguishable. Never emit account or provider identifiers, addresses, names, URLs, mail, model inputs or raw error strings. Keep snapshots local with no automatic scheduling or telemetry.

Let the operator supply a positive whole-second sync age limit. Give failed syncs, exhausted jobs and budget violations a nonzero exit for use by an operator's existing monitoring. A missing initial checkpoint must stay visible even before a duration is known. Invalid configuration or a failed snapshot should return a separate failure with a fixed message. Exercise the output under real writer permissions and with fake errors containing sensitive text.

### Planned local storage check

Inspect a disposable deployment of the shipped PostgreSQL profile. Check the actual location of the primary database, WAL, tablespaces, archive configuration and temporary files against the encrypted host volume, including Docker Desktop's VM disk. Check an authenticated, encrypted dump and a separate isolated restore. Record only configuration facts, counts and timings. Keep physical volume protection, logical encryption and off-machine recovery evidence separate.

### Planned HTTPS acceptance test

Use the existing managed dashboard with synthetic credentials and a disposable local database. Terminate TLS at a test-only reverse proxy on a random loopback port for a dedicated test hostname. Preserve the accepted Host and the browser's Origin, overwrite the client address and leave the API and database on loopback. Trust a short-lived test certificate for this client only. Require certificate and name verification, a secure host-only session, authenticated dashboard and search access, rejection of a foreign origin and session revocation. Where Docker Desktop can reach the host loopback proxy, exercise the same endpoint from a separate network namespace without publishing a port. This checks the proxy contract without editing DNS, a trust store, the running dashboard or the owner's tailnet.

Before a restored database can serve clients, treat named application credentials as untrusted. Provide an explicit recovery script for the offline restore only. Require all three runtime roles to have login disabled, remove app grants, advance the client versions and record revocation in the same transaction. Leave owner and private review grants intact. A second execution should make no further change. The synthetic drill must restore a grant revoked after the snapshot, prove the verifier would otherwise work and prove it fails after quarantine. Retain separate deletion replay, address session and provider revocations separately and require fresh owner approval for every replacement app.

### Planned provider credential rotation

The first offline rotation may initialize a fresh installation before it has connected any mailboxes. Use the same exclusive marker lock and empty-database check as the first connection. A supplied dedicated key with no marker must still be rejected if a legacy mailbox already exists. Repeating the rotation with the same staged key must be safe.

Keep the deployment's stable mailbox identity key and private review recipients unchanged. Give refresh tokens a separate 32-byte key, available only to operator processes. An existing deployment without that key keeps using its original OAuth storage key until an explicit rotation. New setups should receive an independent refresh key. Persist only the active key fingerprint in PostgreSQL. A connection or refresh must match the active fingerprint before storing a token or contacting the provider with a saved token. Serialize key changes with those operations. Do not let an outdated worker silently fall back to the previous key.

The offline operator command takes a replacement key separately, verifies each encrypted token using the existing tenant and account binding, and changes the envelopes and active fingerprint in one transaction. Failure must roll back the entire batch. Report counts without provider tokens, keys or mailbox identifiers. Test wrong keys, damaged ciphertext, a repeated invocation, stale worker refusal and post-rotation synchronization. Backup recovery keeps the key material that matches each snapshot. Rotation does not revoke an already disclosed provider token or rotate content, identity or browser keys.

When retiring or narrowing delegated credentials, lock the client before removing its grants, in the same order as owner edits and revocation. Serialize changes spanning multiple clients in client ID order.

The candidate uses migration 047 to hold the active fingerprint. Refresh operations lock the singleton for shared access, while rotation takes an exclusive row lock, visits up to 100 connections at a time and commits only after authenticating every old token. The [operator procedure](personal-mail.md#rotate-the-provider-refresh-key) and [restore quarantine](applications.md#limits-and-recovery) are for the self-hosted candidate. The native two-account fixture exercised rotation, worker restart, an encrypted restore and withdrawal of restored application grants.

All changes to the default branch go through pull requests, including changes made by repository administrators. GitHub protects the branch from deletion and force pushes. CI runs on GitHub-hosted runners with read-only repository access, uses actions pinned to immutable commits, and requires maintainer approval to run code from outside collaborators' forks. GitHub also scans pushes for supported secrets and limits concurrent pull requests from each outside contributor.

For hosted SOC 2 readiness, privileged access changes, support access, sensitive disclosures, key lifecycle operations, and policy changes need attributable, timestamped records. Where a cloud key service or identity provider performs the operation, use its native audit record. Link a running deployment to its reviewed commit, CI results and immutable image digest. Allow the hosted operator to send records to an access-restricted evidence destination outside the application role's write authority. Keep the self-host deployment functional without a hosted evidence service. [Control owners and evidence](hosted-assurance.md)

Bootstrap the first operator through a one-time local CLI flow. Require authentication and TLS for remote use. CLI commands should call administrative services for setup, grants, policy inspection, failed jobs, retry/cancel, export and deletion. The hosted deployment can use a managed database, separate key service, private worker networks and per-tenant quotas. The self-host deployment uses separately mounted key material and encrypted volumes/backups. Document that SQL indexes require trusted database access to their searchable representation.

Track import lag by provider/scope, stalled jobs, index backlog, fallback rate, disclosure volume, audit failures, and latency during backfill. Use bounded tag cardinality and a content-free telemetry allowlist. Export only when the caller, provider terms and retention policy permit it. Apply deletion across payloads, search data, derived artifacts and backups. Gate restored data on reconciliation with current deletion records. External event delivery can be added later by authorizing the subscriber and projecting data at delivery time.

The Foundation CI job runs the isolated mailbox restore against the current schema. The restore creates the API, writer and dashboard PostgreSQL roles before loading the archive. All three use `NOLOGIN` during validation. The dashboard inherits the writer role as it does in the source database.

### Planned single-password access to managed reviews

Managed dashboard password sign-in requires an OPAQUE login proof. The sign-in form offers the account password and passkeys. Pre-migration password hashes cannot open a new session through the login endpoint.

Managed clients can enroll an RFC 9807 OPAQUE registration for their canonical username. The credential exchange authenticates a new or existing dashboard session. Its client-only export key derives a purpose-specific AES wrapping key in the browser. A random 256-bit vault key wraps recipient material and has separate password and recovery wraps. The server receives registration records and ciphertext. A different browser can recover the vault through the same account password. Historical review key IDs, terms of authorization and standalone review credentials continue to govern legacy reads.

Migration authenticates the existing account and requires an existing owner unlock to transfer a historical recipient key. A remembered nonextractable key alone cannot be copied into a portable vault. Registration and the verified new wraps must commit together under the account credential version before the old login method is retired. Password change rewraps the same vault. A reset without data recovery preserves the inaccessible vault and historical ciphertext. Browser-side secret handling, recovery, rate limits, session invalidation and old-client behavior must be exercised before rollout.
### Planned saved-review key migration

Managed accounts with a portable, client-opened vault can enroll an independent hybrid recipient. Keep the original RSA profile and its key ID so existing message reviews, labels, thread assessments, reports and browser bookmarks keep their current decryption path. New records select an explicit envelope version and bind the tenant, recipient, mailbox, record type, object and encryption key. The browser restores hybrid private material from an authenticated vault wrap. The worker only receives the public recipient. A mixed deployment must reject an obsolete writer attempting to save a classical envelope after hybrid activation. The candidate suite uses the Go standard library implementation of HPKE with MLKEM768-X25519, HKDF-SHA256 and ChaCha20-Poly1305. The PQ HPKE group is currently specified in an IETF draft.

The planned historical upgrade is an owner action in Security. The service
encrypts the exact persisted RSA JWE inside a recipient-bound hybrid envelope.
Both layers authenticate the original object and purpose. This keeps
worker-authored reports and their source snapshots intact and gives the client
no API for supplying replacement report content. The operation reuses live
review grants and report/source checks, compares each old ciphertext before
replacing it, preserves thread source generations, and can restart after any
committed batch. The reader keeps the RSA key for these nested historical
objects. Follow-ups live only in the browser and upgrade locally after the
reader verifies each old entry. Existing backups retain their original format.

#### Hybrid deployment and rollback

Deploy WI-001 compatibility checks and WI-002 (migration 038) before WI-003.
On a rolling installation, set `SEMALITY_HYBRID_ENROLLMENT=paused` on every
dashboard before upgrading. Apply database migration 040 after 038, then deploy
the dual-format dashboard, review assets, gateway and workers to every replica.
040 marks earlier OPAQUE vaults as requiring hybrid encryption. Such accounts
pause new writes until recipient activation. Pre-OPAQUE accounts retain their
existing wire format. Exercise a synthetic old review and verify both browser
worker assets across serving replicas before setting the dashboard variable to
`active` and restarting those processes. A completed installation defaults to
`active`. Reload open pages to receive the matching reader before enrollment.

To pause a rollout, restore `paused` on all dashboards. This prevents enrollment
begins, finishes and historical upgrades. Accounts with hybrid ciphertext keep
the same decryption path, and an already-enrolled writer uses its hybrid key.
Stop background workers if all new writes must pause. Keep migrations 038/040,
the OPAQUE sign-in path, both readers, the archived RSA recipient and the hybrid
seed wrap. Reverting to a v1-only reader would make newer records unavailable.
An owner can choose **Security → Upgrade saved review encryption** again after
an interruption. The browser verifies the exact prepared envelope and original
JWE before each replacement. Previously exported copies and backups retain their
original protection.

### Action Items startup and mobile navigation

The managed reader must await recipient setup and surface a retry if the encryption worker or enrollment request fails. A retry fetches the current profile and reuses the saved recipient. Existing key bindings and the database restriction on writes during hybrid activation still apply. Preview launchers must keep the dashboard and its worker on the same isolated database when Node repeats startup imports in a worker.

While review cards load, the summary should show the checked and total message counts. Updating that count must preserve the mounted conversation rows, keyboard focus and SVG icons.

On narrow screens the workspace menu contains the appearance control. The header keeps the navigation button and current location. Ordinary personal views omit the redundant status label. In an organization, the workspace selector shows the current organization in place of a duplicate breadcrumb. Sample views retain their explicit label.

### Password-first sign-in with optional passkeys

The account password remains the primary sign-in and portable vault unlock method. An enrolled passkey can authenticate the account. If its authenticator supports PRF, the owner can also link it to the portable vault after confirming the current password in the browser. The browser binds the encrypted vault key to its owner, vault and credential and verifies the wrap before saving it. Opening that same vault gives access to its active hybrid and historical recipients. Legacy credentials retain their existing recipient wrap. Lock, sign-out and session replacement must fence in-flight passkey unlocks.

## Passkey sign-in and review unlock

Registration commits the credential and its audit record together. The signup shortcut is valid for one attempt within the challenge lifetime. Expiry or a failed attempt requires fresh password confirmation. Retrying after review enrollment reuses the committed recipient. A credential linked to a retired recipient can still sign in. Only matches for the current key ID enable review unlock, and local status is cached by key ID and wrap version.

Browser key writes must respect cancellation and locks across tabs. The browser captures a lock generation before an unlock or link starts and checks it in the same IndexedDB transaction as the write. Lock changes the generation and deletes the saved key together. Only a current reader may use a temporary key if persistence fails. Security reports restoration only after storage succeeds, refreshes the reader after linking, and skips the remember prompt for a key already on the device. Sign-in without PRF output offers recovery instead of another unsupported passkey attempt.

The account password is the primary action. Compatible browsers offer a secondary passkey button below it.

Passkey enrollment defaults to linking the review key. Owners confirm their password to link a portable vault or supply their recovery phrase to link a pre-migration recipient. They may also choose sign-in only. On a locked device, Action Items offers an enrolled passkey alongside the account password. For a sign-in-only credential it points the owner to the linking step in Security.

For pre-migration recipients, if a verified passkey assertion supplies no PRF output, setup offers to remember the already-opened review key in this browser. This is an explicit device-local choice. It uses the same non-extractable key storage as phrase recovery. The credential remains sign-in only, and Lock Action Items clears the remembered key. Recovery phrase entry is masked.

Security shows whether this browser has the current account’s review key alongside each passkey’s capabilities. The browser checks the same local key that Action Items uses. This status stays on the device.

The account dashboard prefers discoverable WebAuthn credentials with user verification on its configured HTTPS hostname. Enrollment requires an active account session and password confirmation. Each ceremony uses a short-lived, browser-bound, single-use challenge and validates the configured origin and relying party. Successful assertions enter the existing account session lifecycle. Password sign-in and the offline recovery kit continue to work.

A browser with WebAuthn PRF support can use a credential-specific secret to encrypt a copy of the portable vault secret or a pre-migration review private key. This requires opening the original review key locally and confirming that the new encrypted copy opens. Only ciphertext and public credential metadata reach Semality. Recovery-phrase encryption remains independent. A new browser with access to the same PRF-capable credential can use that passkey to sign in and open the same saved reviews. A credential without PRF supports sign-in. The account password opens a portable vault, while a pre-migration account can use its recovery phrase.

For the phone preview, one private Tailscale Serve hostname terminates trusted HTTPS and forwards requests to a loopback account dashboard. That hostname is the relying party ID and must stay stable for enrolled credentials.

A workspace mapping, vault enrollment and recipient registration each enforce the hybrid requirement regardless of creation order. Thread archive preparation and confirmation hold the active collection grant and mailbox connection while verifying the source fingerprint. An enrolled reader opens the portable vault before displaying hybrid content.

Password unlock captures the browser lock generation before starting the account exchange. Lock advances that generation in the transaction that clears the saved session key. Saved reports and recovery-phrase rotation use the account password to open an enrolled vault, including when the owner skipped the optional backup.

Password reset revalidates its selected recovery factor inside the locked transaction. OPAQUE credential rejections enter the failed-login audit. Vault transfer requires a real recipient change. Account creation and sign-out complete independently of local key storage, and only the active reader may resume enrollment or update its unlock screen.

Portable vault profile reads and password worker calls have a 30-second deadline. A failed or unresponsive worker is terminated so a fresh password attempt can succeed.
Review encryption workers retire on initialization failure, unexpected runtime exit or timeout. Clearing a recipient cancels its pending opens. When an older browser key opens only some local follow-ups, listing preserves the readable records. Thread assessment checks the active recipient before invoking inference.
Vault unlock and lock queue generation reads and deletions in the same origin-wide order. Explicit locking reports a storage failure so the owner can retry. A stale session probe cannot erase another session’s key. Once account adoption or vault recovery commits, Security refreshes even if a concurrent lock cancels the local unlock.

Two archive preparations for the same session and original ciphertext share the same unexpired staged envelope. Confirmation always refers to the ticket that was persisted for that record.
The paged queue regression checks row and icon identity during loading. It checks the combined source, provider and historical limit notices after the final page has rendered.

Vault, workspace and recipient registration serialize changes to the hybrid write requirement. An enrollment response applies only to the challenge that produced it. Encrypted reports and pending unlocks recheck the local lock before displaying content. A backup phrase opens the matching portable vault locally. The reader offers that backup alongside password and linked passkey unlock when the account has a portable recipient.

A vault lock cancels the active archive decryptor and prevents further batch confirmations in that browser. Archive upgrades check ticket expiry at consumption, retain unreadable records and continue verifying the rest of the page. The owner can retry a changed follow-up. Server encryption queues independent requests and enforces the same envelope size limit as the browser bridge.
