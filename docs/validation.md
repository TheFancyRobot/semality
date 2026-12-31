# Acceptance tests and implementation sequence

**Foundation status.** The synthetic integration suite covers REST/MCP parity, keyword/vector/hybrid search, encrypted fixture ingestion, tenant and collection boundaries, inference outages, signed pagination, audit and grant revocation. The worker tests cover retry exhaustion, failed-job recovery, ciphertext integrity failures and competing workers after lease expiry. Direct-read tests cover REST/MCP parity, separate read grants, audit failure and immediate revocation. Both live providers, production recovery, broader quality evaluations and agreed performance targets remain open. The candidate measurements below use synthetic fixtures.

The native smoke test imports 2011 Gmail and Hotmail fixtures through loopback OAuth callbacks into disposable PostgreSQL with pgvector. It uses live local Presidio and captures the text sent to a deterministic embedding fixture. It compares REST and MCP search, message reads and on-demand classifications under the restricted API role. It checks default redaction, explicit opt-out, reimport under a changed setting, mailbox status, repeat upgrades, incremental removal and disconnect. [Run the native test](personal-mail.md#verification)

## Offline retrieval and clean installation

The self-hosted candidate passed a fresh installation on 29 December 2026 with Node 26.13.1 and Docker Desktop. A separate checkout and Compose project ran `npm ci`, setup, startup, migration, status and manual expiry. A synthetic owner enrolled in Chromium, viewed both connection actions and signed out. After an encrypted dump, refresh-key rotation with no connections and an idempotent retry, the same owner could sign in again. The drill included the empty-installation fix. It made no provider connection. On a 2 GiB Docker VM the initial startup with a second analyzer stack and other database tests running hit a statement timeout. The isolated run succeeded.

The install audit on 29 December flagged [a Lambda adapter advisory](https://github.com/advisories/GHSA-fchq-xxfc-3c5m) in Hono 4.13.23, installed through the Node MCP server. The candidate keeps the server and its declared dependency range and locks Hono 4.13.28. After `npm ci`, `npm audit` reported zero advisories. The isolated transport checks and HTTPS client passed again. Repeat the audit before distribution.

For H9, perform `npm ci` first. From a clean checkout without local settings, mount just the source and installed dependencies. The example uses the tested Linux Node image.

```sh
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,nodev,size=128m --user "$(id -u):$(id -g)" -w /app \
  -v "$PWD/node_modules:/app/node_modules:ro" -v "$PWD/src:/app/src:ro" \
  -v "$PWD/scripts:/app/scripts:ro" -v "$PWD/migrations:/app/migrations:ro" \
  -v "$PWD/test:/app/test:ro" -v "$PWD/package.json:/app/package.json:ro" \
  node@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 \
  node --test --test-concurrency=1 test/foundation.test.ts test/application-grants.test.ts test/message-list.test.ts \
    test/embedding-worker.test.ts test/cloud-inference.test.ts test/inference.test.ts
```

Twenty-three tests passed with only loopback networking, embedded PostgreSQL and deterministic inference. Cloud providers used local request doubles. REST and MCP agreed on both pages, stale coverage and an empty complete range in every ranking mode. The checkpoint and job count stayed unchanged. The foundation tests also passed outside the container with `REAL_MODEL=1 node --test test/foundation.test.ts` and local Ollama embeddings. The native smoke test captured identical redacted content on a rejected document embedding and its retry. It also checked the term vector, ciphertext, job metadata and a query with a synthetic reset code. The workflow fixture counted one model dispatch before the second grant check failed and none after detector failure. A Chromium draft marker was present in the requested clipboard copy and absent from the observed requests, console, web storage and IndexedDB snapshot. The separate native Gmail Tasks fixture rejects provider calls during retrieval and checks the PostgreSQL connection version, sync timestamp and pending work. These drills use synthetic mail.

## Synthetic Gmail Tasks ingestion and search

Run `npm run test:mailbox-native -- --gmail-tasks` with Docker, local Presidio and Ollama `all-minilm:latest` (384 dimensions). The test uses read-only Gmail OAuth and history responses generated from an authored fixture. It runs the actual import worker, PostgreSQL 16 with pgvector, the embedding worker and the shared REST and MCP search service.

| Acceptance check | Expected observation |
| --- | --- |
| Ingest an explicitly indexed Inbox | A pre-cutoff message and a message in another label never reach a full-body read. The importer skips the PDF. An unavailable privacy analyzer leaves the index empty and the sync checkpoint unset, and the import succeeds on retry. |
| Redact before storage and inference | Stored ciphertext decrypts to a redacted projection for the current revision. The address, name, verification code and quoted-text canaries stay out of decrypted projections, search terms and inputs sent to Ollama. The bill retains its amount, date and reference. |
| Report the coverage gap | Hybrid search reports keyword fallback before any vectors exist and partial semantic coverage while jobs remain. A query reaching before the import start carries `history_start_limit` even after vectors are available. A simulated embedding service outage also falls back to keywords. |
| Retrieve paraphrases and exact references | The reworded heating notice ranks first in semantic and hybrid search and has no keyword match. Exact invoice search finds the original water notice, its duplicate reminder and the later failure. The broadband confirmation matches its invoice, and the equal-amount installment has its own reference. |
| Check grants and provider traffic | REST and MCP agree. Withdrawing the collection grant removes its hits and coverage. Search and embedding use the local index without a Gmail request. |

Add `--gmail-report` to exercise the scheduler, both report steps, and owner-encrypted history in the same disposable database. The report test interrupts a claimed occurrence, restarts execution against the same calendar, and races two workers. It checks the later failure, payment confirmation, distinct installment, coverage gaps, missing recipient key, stale source, citation reopening, and scope changes during inference. It also checks that a partial run preserves the earlier complete report and that only opening an original makes a Gmail request. The report test uses a deterministic selection fixture. Add `--report-model` with `REPORT_MODEL` set to a locally installed model to exercise the live selector against the same expectations.

The synthetic pilot passed with Ollama `all-minilm:latest` for retrieval and `qwen2.5:7b` for report selection. The selected model recovered the reworded heating bill and distinguished the failed transfer, confirmed payment, and equal-amount installment.

On 4 December 2026, a walk-through from a clean self-hosted install exercised the CLI OAuth callback and imported and embedded nine synthetic Inbox messages. Direct REST and MCP agreed on the redacted paraphrase result. Signed-in keyword, semantic and hybrid search passed after the owner claimed the mailbox. A manual run and a scheduled run saved encrypted results with the browser closed. The scheduled run resumed after a local database stall and service restart. After Chromium restarted, the owner opened both reports and followed the failed-transfer citation to the fixture's Gmail original. The attachment-only statement correctly produced partial coverage. The provider responses and consent were simulated. [Fresh Gmail pilot setup](personal-mail.md#set-up-indexed-gmail-for-the-tasks-pilot)

`npm run test:mailbox-native -- --gmail-tasks --gmail-report --report-worker` also runs the dedicated worker entry point in a child process. It stalls a synthetic local model request, observes a lease renewal, and kills that worker. A replacement reclaims the occurrence after the test expires the lease. The test then checks that graceful termination releases the claim immediately and an independent worker publishes the report for the original week. The burst test uses two PostgreSQL runtimes to dispatch 97 same-minute occurrences and checks concurrent claims, the per-workspace limit, catch-up, retry exhaustion, and an unreadable schedule. The burst test also runs independently with `--report-worker` and uses no live report model.

For staging load tests, measure scheduled-to-finished latency from `report_runs.occurrence` and `finished_at`, and time waiting for a first claim from `queued_at` and `started_at`. Track the oldest due item, expired leases, failed runs, and partial reports alongside inference latency. The local burst test verifies queue correctness. Production capacity depends on the deployed PostgreSQL and inference hosts.

`npm run test:accounts-browser` covers enrollment, editing and previewing a report, queuing a run, and opening its owner-encrypted result after restarting Chromium. `npm test` covers the calendar calculations and existing count, access and search regressions. [Accepted Tasks plan](https://chatgpt.com/space/page_dce11bb26b0c81918ea907a3a309fb33) · [Pilot setup and key enrollment](personal-mail.md#set-up-indexed-gmail-for-the-tasks-pilot)

## PgBouncer before a Railway deploy

Run `npm run test:mailbox-pgbouncer` with Docker, local Presidio and Ollama `all-minilm:latest`. The test starts disposable PostgreSQL 16 and Railway's PgBouncer 1.25.2 image in transaction mode. It runs the Gmail search and dedicated report worker checks above. Two synthetic users alternate search and direct reads through one reader backend. Each user sees only their own mailbox, and the backend carries no tenant or principal scope after a request ends. Two writer backends exercise concurrent claims. Both database roles retain the five-second statement timeout and 20-second idle transaction timeout.

Everyday local commands connect directly by default. For a configured transaction pooler, set `DATABASE_TRANSACTION_POOLING=true` in each Semality process that uses it and supply a private pooled `DATABASE_URL` for that process's role. Preserve `gateway_api` for the read API and `gateway_writer` for the dashboard and workers. Semality disables named prepared statements in this mode. Apply migration 029 directly to PostgreSQL before switching over, and use Railway's direct `DATABASE_UNPOOLED_URL` for subsequent migrations. Confirm both role identities and timeouts on the hosted endpoint during staging. [Railway connection pooling](https://docs.railway.com/databases/postgresql-pgbouncer)

## Private review storage

On 30 November 2026, the browser and native PostgreSQL regressions passed with synthetic Gmail and Outlook.com fixtures. The browser test registers the wrapped key, opens a review from a second browser, checks an incorrect passphrase, and rejects a damaged or misplaced item. It checks the network requests for private text and the database for message bodies, search rows and embedding jobs. It also exercises legacy conversion, removal from a folder, grant revocation and retirement of the last mailbox key. Run `npm run test:review-ui`.

The native regression exercises real database roles, JSONB public-key retrieval, client-side decryption and disconnect. The recovery drill also covers the historical indexed profile. Run `npm run test:mailbox-recovery` with local Presidio available. These checks use simulated provider connections. [Storage decision](decisions/0005-zero-access-review-storage.md)

## Rolling retention candidate

Run `node --test test/mailbox-history.test.ts test/hybrid-history.test.ts`, `npm run test:review-ui`, `npm run test:dashboard-ui` and `npm run test:mailbox-native -- --gmail-tasks --gmail-report`. The candidate passed these checks on synthetic mail. The tests advance a browser clock and move selected fixture deadlines into the past. They do not wait for a calendar day to pass.

The tests verified the inclusive UTC boundary, rejection of stale edits and pre-upgrade workers, independent peer access, search and read denial before cleanup, and idempotent removal of indexed records, membership, jobs and folder mappings. An injected transaction failure left only the failed mailbox pending. Retrying removed the remaining record. Private source deletion and report clearing discarded pending browser upgrades without removing a peer's staged item. The provider fixtures preserved the original checkpoint scope across a moving cutoff while rejecting bodies below the new date. A simulated day change retained the local owner annotation. Chromium removed an older conversation subject while preserving the selected draft, then cleared the open message and draft at a shortened deadline with unchanged content. The native test checked private ciphertext removal and a saved report bounded by a checked source. Its snapshot and encrypted contents disappeared while the occurrence remained. No provider account was modified. Timing under sustained load and physical backup retention still require deployment evidence.

## HTTPS dashboard candidate

Run `npm run test:https` with Node 26 and an OpenSSL executable supporting `req -addext`. The test creates a private temporary key and a certificate for `mailbox.test`. It starts the managed account dashboard behind a loopback TLS proxy. Only the synthetic client trusts the test certificate. The test removes the temporary files on exit.

On Docker Desktop with the mailbox analyzer image already available, run `HTTPS_DOCKER_CLIENT=1 npm run test:https` to repeat the authenticated search from another network namespace using the image's Python standard library and `host.docker.internal`. No container port is published. Both clients retrieved one permitted fixture message. The Node checks rejected an untrusted certificate, a mismatched hostname, an unexpected Host and a foreign Origin. They verified the secure host-only session cookie and rejected the logged-out session. This exercise covers the dashboard proxy. It does not qualify a public endpoint, a particular operator's certificate management, a phone, or a hosted deployment. Direct app REST and MCP remain on loopback.

## Owner dashboard

The [local health command](personal-mail.md#check-deployment-health) returned `partial` for a synthetic connection without a checkpoint. A two-hour-old checkpoint exceeded a 600-second budget. The CLI returned exit 1, withheld a planted error string and recovered to exit 0 with a valid budget and the error cleared. An invalid setting returned exit 2. `node --test test/mailbox-health.test.ts` covers paused and disabled connections, retry exhaustion, logical expiry and API-role denial.

The owner dashboard regressions cover session and grant revocation, gateway role separation, cross-workspace writes, concurrent scheduling, expired delivery leases, failure fencing, retries, and content-free signed events. The Chromium test exercises profile persistence, mailbox configuration, creating and pausing a task, webhook tests and signing-secret rotation, opening the original, locking private reviews, keeping drafts while navigating, and mobile navigation. The browser fixture simulates both mail providers and delivers signed events to a local receiver. Run `npm test` and `npm run test:dashboard-ui`.

## Local backup and crash recovery

On 29 December 2026 UTC, the [operator rehearsal](recovery.md) used PostgreSQL 16.14 with the personal Compose profile on Docker Desktop. The active VM disk was on APFS with FileVault enabled. The data directory and resolved `pg_wal` shared its named volume. No external tablespaces, temporary tablespace overrides or active WAL archiving were found. Statement logging was off. SQL text on errors was limited to panic and parameter logging on errors was disabled. This is evidence for this test host only.

The original operator drill upgraded through migration 049 twice. The native tests now distinguish a database initialized with all migrations from one upgraded by the operator script. The script previously stopped at 049. `npm run test:accounts-native` upgraded a pre-account database through 052, checked the report cleanup trigger, embedding error constraint, owner pause trigger and inference lock, then repeated the upgrade without changing schema objects or existing workspace data. A separate Compose rehearsal started at 049. Running `npm run mailbox:migrate` applied 050 and 051, and the second run preserved the constraint and trigger identities. A separate upgrade from 051 to 052 verified that the API and writer could use the new helper and that neither could change inference settings. A second migration preserved the function identity. The health check passed with no connected accounts. The OpenSSL CMS backup of a synthetic installation restored into a separate Docker container with networking disabled. Quarantine preserved the connection, retired the one app grant and left zero runtime logins enabled. A modified archive and an incorrect private key failed decryption. This operator procedure is separate from the two-mailbox crash test below.

The 13 December 2026 drill restored the current schema with the API, writer and dashboard roles present. All three were unable to log in. The dashboard inherited the writer role. The fixture deletion replay and crash-restart checks passed.

On 30 November 2026, `npm run test:mailbox-recovery` passed with PostgreSQL 16 and pgvector. The drill backed up two synthetic mailboxes before a Gmail message deletion and an Outlook.com disconnect. It verified and decrypted the archive in memory, then restored it into a separate database with networking disabled and both application roles set to `NOLOGIN`. A wrong backup key and a modified archive both failed authentication. The restored message decrypted with its original content key and retained its keyword index and embedding.

The drill replayed the two confirmed changes from records supplied by the fixture. It checked what the owner could read under the restricted API role after each change. It then killed PostgreSQL with one transaction committed and another still open. After restart, only the committed transaction survived. The removed mail, its derived records, and the disconnected account's credentials and grants stayed absent.

The restored workspace contained the original task run and its in-flight delivery ID. The drill disabled schedules and webhook endpoints in isolation. The delivery kept its ID and attempt count across the crash, and both controls stayed disabled after restart.

Production recovery still requires an independently retained source of deletion and revocation records, off-machine backup and key recovery, and a timed restore at mailbox scale. Keep a restored database isolated until the operator has reconciled current grants, provider membership and deletions.

## Two real mailboxes

Use an operator-controlled Gmail test mailbox and a personal Outlook.com/Hotmail test mailbox. Load synthetic correspondence through the owners' normal mail clients or a separate test fixture mechanism before connecting Semality. Keep seed privileges and provider writes outside the gateway. Record actual provider-received UTC timestamps and connection time in a private pilot manifest; choose a query interval that includes the seed messages. Synthetic replay fixtures support every contributor without real accounts. Run opt-in provider tests separately from ordinary CI. Build permanent evaluation datasets from authored synthetic source text, independently of data pulled back from providers. This validates mailbox access and search; it does not make domain-specific receipt or spending behavior part of Semality.

| Fixture | Owner's setup | Expected observation for an authorized application principal |
|---|---|---|
| G1, M1 | Add one pre-connection message in each account containing a known search term. Include distinct amounts as seeded test content. | One query returns both stable gateway IDs and provenance on REST and MCP. The gateway does not calculate totals or classify the messages as receipts for a caller. |
| G2, M2 | Add messages describing related concepts without the literal query phrase. | Semantic and hybrid queries find the relevant pre-connection message from each provider. Record ranks. |
| G3, M3 | Add a private reply to a visible thread in each mailbox, with a unique synthetic marker. Include a quoted reply in a visible fixture. | Hidden reply and markers do not appear through lookup, thread metadata, filters, ranking, snippets or accessible counts. The configured projection handles quoted text consistently. |
| S1, T2 | Add a fake reset URL/code to one message and a similarly worded message to a separate tenant. | With default redaction enabled, sensitive fields are suppressed; no T2 identifiers, hits or coverage appear. |

For a fixed corpus and policy, compare the ordered message IDs, fields, per-account coverage and effective modes from both transports. Ignore only transport envelopes, correlation IDs and time sampled between calls. Use a frozen clock and index generation in CI. A provider-unavailable or partial-coverage example passes the transparency test only. The v1 historical-search gate requires successful keyword, semantic and hybrid retrieval of relevant pre-connection mail from both real providers.

On 30 November 2026 a live Gmail check queried an owner-selected Inbox interval that ended before local setup. For five messages found directly through Gmail, the derived local IDs and exact received timestamps matched the stored rows. On another live page, the adapter checked eight messages using metadata-format reads before fetching their bodies. All eight satisfied the saved folder and date selection.

Google enforced a per-user, per-minute quota during incremental import. Pacing the test requests allowed the worker to resume from its saved checkpoint and finish. A subsequent ordinary `npm run mailbox -- sync gmail` also finished. Mailbox status showed an idle connection, an embedding for every imported message and zero recorded import gaps.

Comparing the complete five-day ID lists exposed three differences from Gmail's date-filtered search. One provider result had an `internalDate` outside the interval. A broader Inbox listing found both messages seen only in the local interval, and their provider timestamps exactly matched the stored times. Checking the timestamps accounted for all three differences.

REST and MCP agreed on two keyword pages, an empty keyword result, the message read, regex classification, and the first 25 semantic and hybrid hits. With completed embeddings, all three modes reported complete coverage for the historical interval. A paraphrase returned three of the first 25 keyword hits in each ranked mode. The first keyword hit appeared in both modes when constrained to its timestamp and fell outside both broad top-25 results. The search process made zero non-loopback HTTP requests. Independently seeded relevance, live move and deletion scenarios, and the personal Outlook.com run remain open.

The same Gmail grant was used to check the new chronological listing on three live Inbox messages. For each message, a separate Gmail metadata read confirmed the adapter’s read state and received time. An in-memory database stored the locally redacted sample and exposed identical references, read states and timestamps through REST and MCP. Both reported partial coverage for the sample. Listing made zero external HTTP requests. The personal mailbox database stayed on its existing schema.

A separate browser run opened three live Gmail messages in the Action Items queue through an in-memory, read-scoped copy. Each displayed read state matched an independent Gmail metadata read. The UI reported partial coverage and made zero external requests. The separate local preview contains authored synthetic mail.

## Required scenarios

The [self-hosted limits](operations.md) and [data inventory](providers.md#data-inventory-for-review) describe this candidate. Use the following checks to reproduce the local evidence. A fixture pass leaves the live portions of each scenario open.

- **H1–H3.** Run `npm test` for `mailbox-adapter`, `mailbox-sync`, `oauth` and `mailbox-history`. Run `npm run test:mailbox-native -- --gmail-tasks` for cross-provider history, [move and replay checks](#moves-and-checkpoint-replay) and the indexed Gmail cases. Repeat the [two real mailbox protocol](#two-real-mailboxes) before qualifying either provider.
- **H4–H6.** Run `npm test` for `foundation`, `embedding-worker`, `message-list`, `application-grants` and [withdrawal cases](#withdrawal-during-processing). Repeat the [Hermes check](applications.md#check-the-same-source-with-hermes) and test the actual client deployment.
- **H7.** Use the [interrupted import benchmark](#interrupted-imports). Set budgets on the intended hardware before release evaluation.
- **H8–H10.** Run `npm test`, [offline retrieval](#offline-retrieval-and-clean-installation), `npm run eval:privacy`, `npm run test:https` and [native recovery](#local-backup-and-crash-recovery). Repeat the [storage checks](recovery.md) on the deployment, including all external copies.

| ID | Exercise | Passing evidence |
|---|---|---|
| H1 | Query the seeded range and an empty range. Repeat during initial import and embedding backfill. | Historical IDs from both providers on the completed run; account-specific mode, scope, intervals and as-of time. An empty full scan and an incomplete scan are distinguishable. |
| H2 | From each provider's own client, add a message, update a label/folder, move a message and delete it. Duplicate a change page and interrupt a worker around commit using replay fixtures. | Stable IDs for supported within-account moves, idempotent writes, no missed updates on restart, and deleted data excluded from all read paths. |
| H3 | Use fixtures for expired Gmail history, expired Graph state, provider throttling, token refresh failure and missing upstream approval. | Reconcile the affected scope, surface coverage gaps, retry transient failures with backoff, and request user intervention where needed. No silent fallback to a broader path. |
| H4 | Disable classification and query embedding independently. | Ordinary reads and keyword search work. Hybrid fallback and affected accounts are identified. Semantic-only calls signal unavailability when necessary. |
| H5 | Revoke a client, remove a collection grant, tighten a field policy and disconnect each provider independently during a queued import. | Old cursors and pending workers cannot disclose stale data. The other authorized account continues working. Purge/restore evidence matches retention policy. |
| H6 | Exercise authenticated HTTP MCP with Hermes and an independent SDK client; run the same query with a small REST client using OpenAPI. | Scope, row, field and quota enforcement agree. Clients never need a provider token. |
| H7 | Run a large synthetic historical import concurrently with foreground reads; cancel and restart it. | Record hardware, corpus, peak memory, p50/p95 API latency, error rate, queue age, recovery time and per-tenant fairness. Agree numeric budgets on the reference machine before release. Benchmark Semality using replayed data. |
| H8 | Apply the cases in the [threat model](security.md), including required audit and detector failure. | Zero unauthorized disclosures in the release fixtures and no unexpected outbound request, privileged operation or raw secret in logs. |
| H9 | After import, pause sync and deny the search process network access to both email providers. Search through REST and MCP in each mode, including misses, stale coverage and pagination. | Authorized indexed mail remains searchable with the configured local inference service. Zero provider requests and zero search-triggered sync jobs, including on empty results. |
| H10 | Seed synthetic PII and secrets in headers, body, quotes and a semantic query. Force detector failure and an embedding retry. Exercise both redaction modes and a policy change with old raw rows present. | Inspect the default-mode payload, terms, model inputs, queues and logs for planted secrets. Detector failure blocks the affected write or inference. In the release configuration only the local owner can retrieve raw content by keyword. Agent reads, search excerpts and all model paths require a redacted source. Verify encrypted storage, WAL and backups. |

On 7 December 2026 the migration and access regressions verified that raw ciphertext and owner labels survive the upgrade, old incompatible vectors and leases are retired, and verified legacy redacted mail can be reindexed. Owner keyword search returned a raw fixture. Bearer-authenticated REST and MCP reads and searches, semantic and hybrid ranking, count workflows and model workers excluded raw fixtures. The native smoke test reimported the Outlook.com fixture with redaction enabled and verified that it became eligible again.

### Moves and checkpoint replay

The native candidate tests simulate a Gmail label removal and an Outlook folder move. The message is outside the permitted scope in both fixtures. Only metadata may be fetched there. A test trigger interrupts the cursor write after the projection has been removed in the same transaction. Both listings remain unchanged on failure. The retry must request the original history or delta page, even when Outlook has already committed a folder inventory page.

The successful retry removes both messages from search and listing over REST and MCP. The database has no remaining messages, collection memberships, embedding jobs or folder references for this fixture. Returning the messages and replaying the duplicated events preserves both original message IDs. Replaying the return also leaves each revision, read state, encrypted payload, encrypted citation and job ID unchanged. Run `npm run test:mailbox-native` and `npm run test:mailbox-pgbouncer`. Real provider moves and reconnects remain release checks.

### Account watcher and permissions

`test/mailbox-watch.test.ts` uses seven synthetic workspaces and a controlled clock. With three syncs held open, the previous watcher left the fifth and sixth connections waiting after the fourth returned. The candidate fills the freed slot, honors the ordinary 60-second interval and a 97-second retry delay, skips the disabled workspace and interrupts the remaining jobs on shutdown. Four active jobs still use all available capacity.

For H3, `test/mailbox-adapter.test.ts` supplies a permission denial on Gmail and Graph. No message body is read. `test/mailbox-sync.test.ts` checks one refresh and retry at the same checkpoint, a visible `reauthorize` error after denial, and recovery from that checkpoint once access returns.

### Unopened reports on restore

The [unopened report drill](recovery.md#rehearse-an-unopened-report) passed with an encrypted synthetic backup. The report inherited the earliest source deadline. Expiry removed that message and the unopened report on both the source and the isolated restore. A second cleanup removed nothing and the later source remained available.

### Withdrawal during processing

Run `npm test` for these synthetic H5 and H8 regressions in the candidate.

| Change during processing | Observed result |
|---|---|
| Rotate review access while an owner preview fetches an original | The caller gets `preview_unavailable` and the link stays empty. Only a valid owner preview can repair the old indexed link. An unverified projection and a scheduled report both leave it empty. |
| Disconnect while an Outlook.com fixture page is in flight | The returned page never reaches the sanitizer. Gmail remains connected. |
| Expire one of two indexed messages while both are leased | Only the remaining source reaches the model. Its assessment commits. |
| Change the configured provider after a first pass or remove a conversation's read grant | The second reader receives no request. A separate withdrawal during a summary withholds the completed output. |
| Rotate a search credential or expire a document job lease when the embedding model asks for a smaller input | One request reaches the model in each test. The query returns 401 and the document job cannot publish. |
| Clear a report envelope, then delete a run with an older staged copy | Both operations remove staged material. The archive writer locks and checks the current report before staging. |
| Expire a named client when its authorized source read commits | Neither the direct REST model request nor automatic MCP classification contacts the model. MCP returns `unauthorized`. Repeating the same automatic call after renewal makes one model request and returns `rules+model`. Revoking access after a request has started also withholds the response. |
| Disable the owner, expire the lease, remove verified redaction or correct a topic after claim and before model dispatch | No new request leaves the worker. A separate database permission failure also prevents dispatch and leaves no automatic fallback. Concurrent simulated signed requests keep separate permissions. |
| Disable an owner or expire a lease after claim but before the first document embedding | A regression reproduced one send before the fix and zero after. Changing the provider also blocked the initial document and classification calls. Revoking a database permission at dispatch blocked both workers without sending mail to the model. After a fifth failure and restoration of the permission, each worker waited for an explicit retry. |
| Change the saved inference connection while a worker starts an HTTP request | With separate PostgreSQL connections, an update already in progress stops the request. A later update waits for the handoff, then commits before the simulated model responds. Both API and writer roles stop before dispatch during an update. Neither can write settings. Revoking the helper permission blocks hybrid search and automatic classification without a fallback. |
| Hold a category or document embedding response open in direct PostgreSQL and through PgBouncer | A second transaction takes the message lock and, for an embedding, the job lock while the provider waits. In a separate embedded run, disabling the owner after dispatch prevents the result from being saved. |
| Disable an owner during a fifth category or embedding attempt | The stale result cannot commit. The interrupted attempt remains available after re-enabling. A separate native connection skips the locked owner while an unrelated owner stays eligible. |
| Let the fifth classification lease expire during inference | The operator sees a failure. Further polls and disabling and re-enabling the owner leave it exhausted. An explicit retry permits another attempt. |
| Disable and re-enable a managed owner | A sync claim fails while disabled. Indexing jobs remain unclaimed. The owner can sync again after re-enablement. Previously issued app credentials stay invalid. |

These tests count requests and inspect stored or returned results. They do not establish what an external processor retains after receiving an authorized request.

## Long-message ranking comparison

Run `npm run eval:chunks` with the local embedding model available. It uses six synthetic emails and six labeled searches. A simulated 180-character input limit exercises Semality’s normal overlength splitter. For each query, the runner ranks the same emails twice using the same passage vectors. One column uses the length-weighted message vector and the other uses the highest cosine similarity among a message’s passages. A rank of 1 means the expected email came first. Compare the first three detail searches with the last three whole-message searches. This small diagnostic uses semantic ranking alone and can be run independently of a connected mailbox.

## Synthetic search baseline

Run `npm run eval:search` with the configured loopback model and PII analyzer available. The runner creates a disposable PostgreSQL database and searches it under the API role. The v1 corpus contains 15 synthetic messages, including a private near-duplicate and an older bicycle receipt excluded by a date filter. The 12 judgments include exact terms, phrases and paraphrases. The runner reports per-query rank and macro-averaged recall and nDCG at 3 and 10. It fails if the private or date-excluded item leaks, if the keyword control fails, or if embeddings are unavailable.

| Mode | Recall@3 | nDCG@3 | Recall@10 | nDCG@10 |
|---|---:|---:|---:|---:|
| Keyword | 0.333 | 0.333 | 0.333 | 0.333 |
| Semantic | 1.000 | 1.000 | 1.000 | 1.000 |
| Hybrid | 1.000 | 1.000 | 1.000 | 1.000 |

Measured on 29 November 2026 and reproduced on 30 November 2026 with Ollama `all-minilm:latest`, digest `1b226e2802dbb772b5fc32a58f103ca1804ef7501331012de126ab22f67475ef`, 384 dimensions, PostgreSQL English full-text search and exact vector ranking. Keyword retrieved the relevant message for each of the four exact-term or phrase cases and missed the natural-language cases. The corpus has one synthetic account and relatively distinct topics. Larger, independently judged mailboxes with harder distractors are needed before setting a production quality target.

The 7 December 2026 rerun reproduced all scores with query redaction enabled. A separate check with live local Presidio confirmed that the query projection masked a fictional person's name and verification code.

### Two-mailbox ranking

Run `npm run eval:search -- --coverage` with the local detector and embedding service. The v2 fixture syncs 23 authored messages per provider, with shared upstream identifiers and different wording. The same 17 judgments run on each account and across both. A grouped insurance conversation counts once per mailbox. The order labels are assigned in advance to test filtering independently of classification. A general travel guide, a refused return and an on-time delivery compete with the owner's boarding pass, an issued refund and a late shipment.

Three runs on 29 December 2026 gave the same aggregate results. Two more runs after the embedding and query changes reproduced all 153 individual scores. All 153 searches per run passed the access, date, category and grouping checks. This used the v1 model digest above (F16, 384 dimensions), local Presidio, secret masking, English full-text search and exact vector distance. Each short message fit in one embedding call. The two provider names identify simulated inputs to the normal sync worker.

| Scope | Keyword recall@10 | Keyword nDCG@10 | Semantic recall@10 | Semantic nDCG@10 | Hybrid recall@10 | Hybrid nDCG@10 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Gmail | 0.353 | 0.353 | 1.000 | 0.855 | 1.000 | 0.855 |
| Outlook.com | 0.412 | 0.412 | 1.000 | 0.952 | 1.000 | 0.952 |
| Both | 0.382 | 0.402 | 1.000 | 0.878 | 1.000 | 0.878 |

For the combined semantic and hybrid runs, recall@3 was 0.824 and nDCG@3 was 0.798. Opposite delivery and refund outcomes could outrank the intended result. A high top-ten recall alone does not establish that a first answer is accurate. Independently judged pilot data remains open.

### Search after name masking

`npm run eval:search-redaction` compares two versions of 12 fictional orders. Each has a distinct customer, product and order reference. The control uses those constants directly. The second version masks known participants, runs local Presidio on documents and semantic inputs and leaves keyword terms intact. Both score the same target order in disposable PostgreSQL with English full-text ranking and exact cosine distance. The script refuses a remote model, writes no mailbox records and reports aggregate counts. These measurements isolate ranking before any gateway fallback.

Three runs with the same local `all-minilm:latest` model on 29 December 2026 gave the same aggregate counts for 144 searches. Each cell counts searches that returned the intended order first, within three results and within ten results, out of 12.

| Terms | Keyword control | Keyword masked | Semantic control | Semantic masked |
|---|---:|---:|---:|---:|
| Customer name | 12 / 12 / 12 | 0 / 0 / 0 | 9 / 12 / 12 | 1 / 3 / 10 |
| Product | 12 / 12 / 12 | 12 / 12 / 12 | 12 / 12 / 12 | 12 / 12 / 12 |
| Reference | 12 / 12 / 12 | 12 / 12 / 12 | 1 / 4 / 12 | 3 / 6 / 10 |

All 12 distinct name queries became one identical semantic input. The same ranking for every person therefore scored ten hits in the first ten positions by chance. The product and reference inputs remained distinct. When the participant name is masked, search for a product or use an exact local reference and check the original at the provider. This controlled comparison cannot estimate the effect on a particular mailbox.

The candidate now skips embedding inputs consisting only of privacy markers, punctuation and whitespace. REST and MCP regressions check the same keyword fallback, incomplete coverage and `semantic_query_redacted` reason for hybrid search. Semantic-only requests report an error. A name with another searchable term still uses a masked embedding. Both tests and the raw ranking comparison use fictional values.

## Evaluation and quality gates

- Maintain versioned synthetic query judgments for lexical, paraphrase, date, account, thread and category tasks. Report nDCG@10 and recall@10 per provider and combined, against keyword-only and exact-vector baselines. Record model, quantization, chunking and policy revision. For each model change, review quality by slice before promotion.
- Maintain a multi-label classification set with ambiguous examples and custom categories. Report per-category precision/recall, macro F1 and abstention. Track whether deterministic rules save inference calls and whether user corrections persist after reprocessing.
- Maintain synthetic PII span annotations and separate expected-output policies for storage, embedding, external inference and disclosure. Report missed secrets by class and utility loss for dates, amounts and merchant names. Fail on a disclosed seeded secret or policy violation. Performance and quality thresholds beyond the fixture invariants are proposed during baseline measurement and signed off before promotion.

## Self-hosted candidate measurements

These local regression results use synthetic mail. They inform review of the candidate. They do not establish release thresholds or pilot quality. Repeating a split while developing a prompt makes it unsuitable as a blind release test.

| Command | Scope and observations |
|---|---|
| `npm run eval:privacy` | With the English Presidio analyzer, the candidate retained 20 of 20 checked facts and missed 0 of 44 planted secrets across 12 messages. The previous sanitizer left four of six new values visible in the settings example. The new test covers Gmail, Outlook.com and Microsoft 365 client secrets, provider keys and copied JSON. A separate test checks the input sent to the local detector, including wrapped values and escaped quotes. The earlier 11 messages cover inline replies, reset codes, database URLs and recovery phrases. |
| `npm run eval:categories -- --regex` and `npm run eval:categories` | Both the rules and the default local classifier with `gemma2:2b` matched 24 required assignments across all 15 labels in 24 messages. Neither returned a forbidden label. Each left two messages empty. The default classifier also returned three predictions without a judgment. Macro F1 was 1.0 on judged assignments only. Some labels have a single positive case. |
| `npm run eval:attention -- --production` | With `qwen3.5:4b` and `gemma4:e2b`, 81 of 91 three-way decisions matched the reference. All 33 requests surfaced, with three false alerts, 29 uncertain decisions and no missing verdicts. The previous candidate matched 79 decisions with six false alerts. In the 24-case reserved split the readers agreed with 19 judgments, finding all eight requests and raising two false alerts (precision 0.800, recall 1.000). The confirmation split scored 12/12. |
| `npm run eval:summaries` | [Four local summary checks](#summary-quality) cover 58 synthetic messages and threads. The latest three runs found all 47 requests and 24 active deadlines. Some updates and ambiguities were omitted. |
| `npm run eval:queue` | On an M2 Max with 32 GiB and Chromium 151.0.7922.34, the first cited request appeared in 2,087 ms including automated key setup, 1,861 ms from the create-key click. Returning to Action Items took 29/47 ms median/p95 during a paused import and 29/53 ms after completion, 20 visits each. Resuming five more messages and refreshing coverage took 179 ms. No server errors or external requests were observed. |

Use a local Ollama installation with the named models and a Playwright Chromium installation. The eight-message browser test starts in a clean profile with a fictional connected account, a deterministic reader and the first three messages already available. Provider consent, human decisions, live redaction and model latency are outside this measurement. The five-minute consent-to-value target still needs a pilot. Separate operational measurements cover [interrupted imports](#interrupted-imports) and the database recovery drill.

### Summary quality

Run each command with the same local selector. The candidate shows only the words of a verified source passage. A model can still choose the wrong passage or role. The scorer checks the message ID, the entire quote and its role. An unsupported quote or request, including a stale or disputed deadline presented as a request, fails the command. Omissions are reported separately.

| Command | Cases | Points | Requests | Active deadlines | Updates | Ambiguities |
|---|---:|---:|---:|---:|---:|---:|
| `npm run eval:summaries` | 14 | 17 | 7/7 | 4/4 | 6/7 | 3/4 |
| `npm run eval:summaries -- --coverage` | 16 | 32 | 12/12 | 6/6 | 11/13 | 3/4 |
| `npm run eval:summaries -- --confirmation` | 12 | 22 | 8/8 | 3/3 | 7/8 | 2/2 |
| `npm run eval:summaries -- --follow-ups` | 16 | 35 | 20/20 | 11/11 | 8/12 | 2/2 |

Three consecutive development runs with `gemma4:e2b` each returned 106 points. All quotes matched. There were no unsupported requests or stale deadlines. The reader found 32 of 40 updates and 10 of 12 ambiguities. The omitted-deadline notice appeared on follow-up case 6 each time. The car request was already canceled. The notice asks the reader to check the conversation and does not assert that a date is still due.

Earlier runs on the 58 examples varied between 45 and 47 requests and between 22 and 24 current deadlines. One run revived a replaced date. The candidate now checks explicit takeovers and replacement dates against the text. The follow-up set includes additions, cancellations and reassignments. Eight examples were added after the first comparison. All four sets have since informed development. Use fresh examples for release decisions, including indirect and non-English requests.

On the original 42 examples the reader found 26 of 27 requests and 12 of 13 deadlines after adding chronological input, explicit passage numbers and a separate check of the cited words. Before that check the first confirmation run had five unsupported requests, including labels prompted by instructions in the email. The missed request for availability came before a separate request for another invitation.

A separate regression checks “Submit the signed form by Friday” and similar direct instructions alongside personal statements and group requests. The cited signature request retains Friday when the same passage mentions a Monday invoice date. An attached deadline can follow a semicolon. Group wording before or after a personal request no longer hides that request. A shortened thread quote still inherits the volunteer wording of its own clause. An unpunctuated line break separates a personal instruction from a volunteer request on the next line. A weekday attached to the volunteer task is excluded from the personal deadline and a trailing date in its title.

An earlier run of the original three sets with `SUMMARY_MODEL=qwen3.5:4b` found all 27 requests but surfaced six obsolete deadlines, two per set. Changing the model or its settings requires reevaluation. A separate earlier trial with newest messages first led to four stale or disputed deadlines on the baseline.

### Temporary review corrections

In the candidate, `npm run test:review-ui` covers opening **Edit labels** with the keyboard, restoring focus, applying **Invoice** and **Uncertain** at 320 pixels, checking the cited passage, hiding the suggested deadline, retaining an edited draft and restoring the original assessment. A changed source clears both the draft and the correction. After a second edit, a delayed conversation response for the old version leaves the new subject, topic and attention label intact. A second test withdraws read access while **Copy reply** is checking the source. The previous clipboard contents survive, the draft disappears and restoring access does not bring back the rejected edit. The test also checks browser storage, requests and console output for a synthetic marker. Revoking access while the form is open blocks the edit and removes the item. `npm run test:dashboard-ui` also checks that editing a previously contributed example sends no training request and leaves its approved labels intact.

A local axe-core 4.14.1 check in Chromium found no violations for the selected WCAG A and AA rules on the fictional queue and the form, including the narrow dark and forced-colors views. This was a targeted check, with keyboard and layout inspection. Screen reader testing remains open.

### Managed browser onboarding

**Multiple connections candidate, December 30, 2026.** The following checks use fictional mail and simulated provider responses. No live Google or Microsoft consent was exercised.

- `node --test --test-name-pattern='managed onboarding' scripts/accounts-browser.test.ts` covers web Gmail, desktop Gmail, personal Outlook and work Outlook in Chromium. Separate runs passed in Firefox and WebKit. The desktop test uses an HTTPS dashboard and Semality's actual temporary loopback listener. Each case declines consent, retries in the same tab, grants Action Items access, syncs and opens the first cited review. The test checks the original link without following it.
- `npm run test:dashboard-ui` checks keyboard selection and focus return, two named Gmail cards, a long name, both themes and widths down to 320 pixels. Pausing, approving and removing one connection leaves its sibling available. The test selects the long name in Action Items and checks that the filter stays within the conversation header. The two-card scenario passed in Chromium, Firefox and WebKit.
- `node --test test/web-oauth.test.ts test/mailbox-watch.test.ts test/workspace.test.ts test/application-grants.test.ts` checks duplicate and mismatched identities, personal and work Outlook siblings, the desktop callback, per-account grants, manual imports, independent polling and single-mailbox counts. The indexed Tasks browser test switches inboxes during a pending preview, discards the outdated labels and checks the saved account ID. The dashboard tests preserve an open draft through a rename and allow editing a task after disconnect.
- `npm run test:accounts-native` applies migrations 054 and 055 to a populated PostgreSQL installation, checks task ownership and exercises independent revocation for two work mailboxes. A Gmail task disconnected before upgrade reports no mailbox on its next scheduled run. A new task saved concurrently with the first connection gets that mailbox. The browser test checks the selection prompt and explicitly assigns the old task. A rename and an older client compete for the same label in two transactions. Exactly one succeeds. The existing sign-out race still rejects a connection when sign-out wins.

For live qualification, verify the configured registration on the computer running Semality. Check denial and retry, a fresh import, subsequent refresh, an owner-approved review with a citation, and the other account's folder settings and grants after a change. Record outcomes without mailbox names, callback URLs or mail content.

#### Earlier web consent timings

Five fresh Chromium 151.0.7922.34 profiles on the M2 Max used an invitation, account and review-key enrollment, a simulated denial and retry, browser consent, one synthetic Gmail message, manual sync and an explicit Action Items grant. These measurements predate the same-tab flow.

| Automated interval | Median | Range |
|---|---:|---:|
| Invitation through opening Integrations | 1,096 ms | 1,053–1,136 ms |
| Provider approval through opening cited evidence | 644 ms | 615–665 ms |
| Whole flow including denial and retry | 2,115 ms | 2,079–2,138 ms |

The first run with five-second polling took 5,474 ms from approval to evidence. The earlier version signaled the waiting tab to reread mailbox state after the callback. The simulated provider, deterministic assessment and automated clicks exclude installation, real provider latency, model startup and human decision time. This exercise does not establish a live five-minute pilot result.

`npm run test:accounts` checks both start routes, localized Gmail and Outlook Inbox IDs, web refresh, refusal of excess scope, missing credentials, denial, callback replay, expiry during exchange and sign-out. `npm run test:accounts-native` races the final write against a concurrent sign-out in PostgreSQL. The connection stays absent when sign-out wins.

### Microsoft 365 work mail pilot

**Candidate tested with synthetic mail and simulated Microsoft responses, December 29, 2026.** No live directory, consent policy or work mailbox was exercised. Personal Outlook.com needs its own acceptance run.

| Check | Result in isolation |
| --- | --- |
| `npm run test:accounts` and `npm run test:https` | Personal and organizational registration coexist. The work flow uses the configured directory, PKCE and a separate HTTPS callback. A changed directory or client, wrong callback, denied request or excessive scope cannot install a work grant. |
| `npm run test:accounts-browser` | In Chromium, the owner declined and retried, selected Action Items access, synced the localized Inbox, unlocked the encrypted review and checked the link to the original. The same scenario passed in separate Firefox and WebKit runs. The provider and assessment were simulated. |
| `npm run test:accounts-native` and `npm test` | PostgreSQL enforced private web connections. Withdrawing access during a provider read stopped inference and the page write. Tests covered independent personal access, delta checkpoints, restricted originals, paused polling, health, sharing, training and task counts. An interactive challenge left the encrypted review intact. A subsequent revoked grant cleared the affected mailbox. |

For a live decision, use the [work mailbox setup](personal-mail.md#microsoft-365-work-or-school-setup) on a reviewed build. Agree on retention and the model destination with the organization first.

1. Confirm the registered Web callback and delegated permission. Try denial, then complete the organization's sign-in and multifactor checks. Confirm that a personal connection and its grants remain unchanged.
2. Start with limited history. Check the access prompt, first useful review, cited passage and Outlook account. Verify the next background poll after the initial access token expires.
3. Move an approved test message between selected folders, then out of scope. Interrupt one page and resume. Check for gaps, duplicates, removals and expiry.
4. Withdraw Action Items access and verify that polling pauses. Test organizational revocation, local disconnect and reconnect. Confirm personal mail still syncs and no work data appears in shared views, applications, training, task results or webhooks.

Record the build, pass or failure by step, time to first useful review, freshness and recovery. Omit addresses, identifiers, message content, provider URLs, sign-in codes and credentials.

### Topic coverage

The self-hosted candidate adds [a second category evaluation](classification.md#topic-classification-tests). We used the same 45 fictional messages and all 675 judgments to compare rules 8 and 10 with `gemma2:2b`. Each built-in label has at least three positives. The 50 expected assignments include overlaps. Five messages have no expected label. LLM and combined modes apply the same evidence checks to model findings.

| `npm run eval:categories -- --coverage` option | Expected assignments found, before → after | Extra labels | Exact messages | Empty predictions | Macro F1 |
|---|---:|---:|---:|---:|---:|
| `--regex` | 11 → 49 | 0 → 0 | 14 → 44 | 35 → 5 | 0.300 → 0.987 |
| Default combined mode | 23 → 49 | 2 → 0 | 22 → 44 | 22 → 5 | 0.557 → 0.987 |
| `--llm` | 18 → 22 | 2 → 0 | 18 → 23 | 25 → 23 | 0.442 → 0.520 |

Under rules 11, the combined classifier found 48 labels and added one extra. A trial changing the description of correspondence alone produced the same errors. Rules 13 recognize a sender's direct offer, check one-way updates against a conversation claim and verify a credit after another event. The rules also cover shortened quotes with an earlier condition. Both regex and combined mode passed the separate 24-message regression.

Rules 13 found 49 of 50 expected labels without extras in both the rules-only and combined runs. In version 1, case 11 counted “Copy of your invoice” as both `invoice` and `bill`. The [original-invoice rule](classification.md#extend-or-correct-the-taxonomy) already excluded that copy. Version 2 corrects the judgment to `bill` only. That difference comes from the reference change.

Version 2 adds an original and a copy with the same subject and amount. Rules 13 labeled both as originals. Rules 14 check the copy notice in the body even when a model quotes only the balance. The new set has 47 messages, 705 positive or negative judgments and at least three positives per label.

| Rules 14 on `category-coverage-v2` | Expected assignments found | Extra labels | Exact messages | Empty predictions | Macro F1 |
|---|---:|---:|---:|---:|---:|
| `--regex` | 52/52 | 0 | 47/47 | 5 | 1.000 |
| Default combined mode | 52/52 | 0 | 47/47 | 5 | 1.000 |
| `--llm` | 24/52 | 0 | 24/47 | 23 | 0.530 |

Rules 15 reproduced these counts in all three modes. Separate assertions check that an offer to provide a duplicate on request leaves the original eligible, while a copy notice elsewhere still excludes it. The separate 24-message regression passed in both rules-only and combined modes. These small synthetic sets informed development. Use fresh independent judgments to assess release quality.

Rules 16 also matched all 24 required regression labels and all 52 expected assignments in the 47-message coverage set with `--regex`. Receipt tests isolate the statement from earlier lines about shipping or a May statement. Conditions on the event itself and zero amounts still disqualify it.

The conversation tests preserve a signed-form request when the writer refers to what someone “wrote:” later in the paragraph. Dated reply headers, including a wrapped address or an earlier message on the same line, still exclude the earlier text. The privacy regression checks that the request survives while the earlier message stays out of the local detector. A Gmail import with only an HTML body also retained an answer between two blockquotes. Gmail and Yahoo examples kept that answer available for Action Items, summary citations and the original preview. The tests also covered hidden quotes, wrappers containing only history and the HTML node limit.

### Checking release criteria

Before seeing predictions, have the reviewers select a fresh, independently judged test set and agree on precision, recall and minimum counts of positives, negatives and predictions for each of the 15 topics and for attention. The candidate has an offline check for those decisions. It provides no default thresholds.

```sh
npm run --silent eval:quality -- --template > thresholds.json
npm run --silent eval:mailbox -- --reference > reference.json
# Fill in the plan and replace the sample judgments for a release test.
npm run --silent eval:quality -- thresholds.json reference.json > preflight.json
```

Use JSON arrays of unique positive integer case numbers with just `case`, `provider` (`gmail` or `hotmail`), `categories` (every applicable label, once each) and `attention` (`attention`, `information` or `uncertain`). Keep mail, account IDs and provider references out of both files. Preserve the preflight result with the signed plan and fixture provenance. Check the case counts and the support for each label before running inference.

For a development rehearsal only, keep the bundled reference and run `npm run --silent eval:mailbox -- --predict > predictions.json`. This sends the fixed fictional messages through the configured sanitizer and inference endpoints in a disposable database. Use local services and the same model settings as the candidate. The runner rejects fallback and incomplete model results. For an independent set, supply predictions for those cases separately.

```sh
npm run --silent eval:quality -- thresholds.json reference.json predictions.json > score.json
```

Compare the reference and threshold digests with preflight. The scorer does no inference. It fails on missing cases, missing providers, invalid inputs or unmet overall criteria. Check each provider separately in the output. Uncertain answers count as unsurfaced, so an uncertain answer to a request costs recall.

The first rehearsal used 27 simulated messages per provider, local redaction, `gemma2:2b` and both local attention models. All 54 cases returned predictions against the same reference and threshold digests. An earlier run found 54 of 58 expected topics with two extras and eight of ten requests with three false alerts.

| Rules 13 | Expected topics found | Extra topics | Requests surfaced | False alerts |
|---|---:|---:|---:|---:|
| Gmail fixture | 27/28 | 0 | 4/4 | 0 |
| Outlook.com fixture | 30/30 | 0 | 6/6 | 0 |

Six messages had no predicted topic and nine attention decisions were uncertain. The scorer correctly exited with status 1 for `invoice.recall` under the deliberately perfect dry-run criteria, because of [case 11](#topic-coverage). The attention criterion counts whether a request surfaced. It does not distinguish Information from Uncertain on non-requests. The [three-way evaluation](#self-hosted-candidate-measurements) measures that distinction. Release targets and independent judgments remain open.

The subsequent rules 14 run kept the same strict thresholds and the original 54 IDs and provider assignments. It corrected the case 11 judgment and appended the two [invoice examples](#topic-coverage). All 56 records had predictions. The reference and threshold digests matched preflight.

| Rules 14 | Expected topics found | Extra topics | Requests surfaced | False alerts |
|---|---:|---:|---:|---:|
| Gmail fixture | 29/29 | 0 | 4/4 | 0 |
| Outlook.com fixture | 31/31 | 0 | 6/6 | 0 |

The offline scorer passed. Rules 15 reproduced the table with at least three required positives, negatives and predictions per label, and perfect precision and recall as the rehearsal criteria. The reference and threshold digests matched the preflight for this run. Six messages had no predicted topic. Ten were uncertain, including eight judged informational. All judgments and mail were synthetic. The corrected reference and two new cases preclude a direct accuracy comparison with the previous run.

### Interrupted imports

Run `npm run test:mailbox-native -- --benchmark` with the local mailbox test stack. Two tenants import 5,000 synthetic records each, in pages of 50, while independent clients search and read the initial hits over HTTP. Interrupt one import after 25 pages. Verify the saved cursor on restart, final counts, partial coverage during import and the tenant-specific body on every successful read. The fixture replays provider and sanitizer responses. It enqueues embedding work without consuming it.

On a 12-core Apple M2 Max with 32 GiB, Node 26.13.1 and native PostgreSQL, first hits appeared at 179 and 185 ms. The interrupted import resumed in 121 ms. Throughput was 465 and 470 messages/s. Search median/p95 was 44/467 and 41/530 ms. Reads took 5/6 and 5/5 ms. All 294 calls succeeded. The oldest queued jobs were 11.1 and 11.0 seconds old. Peak Node process RSS was 304,688 KiB. An earlier run had three foreground failures. Looking up membership by message eliminated repeated scans during the replay. This exercise measures local contention with an idle embedding worker. Live provider throttling and full backlog recovery remain separate tests.

A second run after the retention changes completed 310 HTTP calls without errors. Initial visibility was 133 and 134 ms, restart took 136 ms and throughput was 442 and 448 messages/s. Median/p95 latency was 46/445 and 44/451 ms for searches and 4/6 and 4/9 ms for reads. The oldest queued jobs were both 11.5 seconds old. Peak Node process RSS was 306,832 KiB.

## Workflow evaluation and pilot measures

Run `npx playwright install chromium` once, then `npm run test:review-ui` for the browser regression. On 30 November 2026, desktop and mobile Chromium exercised the real listing and strict source reads across 34 accessible messages. The run recovered from a stale page cursor, opened an authorized thread with a private member, edited and copied a draft, completed and reopened a request, and corrected a category. A changed source invalidated its edit, withdrawing the read grant removed the draft, and a known empty window and an incomplete import produced different states. The browser made zero external requests. Human judgments of triage accuracy and morning time saved still require a pilot.

On 30 November 2026, the chronological listing returned identical REST and MCP pages across a 25-hour local calendar day, including messages with tied timestamps and unknown read state. Adding a message in an ungranted collection and raw or unmarked legacy projections left the result, cursor and coverage identical. The test distinguished a completed empty window from an incomplete import, rejected cursors after grant or read-state changes, and made zero external HTTP requests. Native PostgreSQL fixtures propagated a Gmail label-only update and an Outlook.com read-state delta. The Gmail row kept its content revision and embedding. These checks cover the gateway dependency for the Action Items queue. [Listing contract](interfaces.md#chronological-message-listing)

Evaluate the gateway and the personal MVP through their normal entry points. Use a versioned synthetic mailbox with independently labeled examples across both providers and all 15 default categories. Include read and unread requests, a copied colleague, forwarded mail, a long thread with a revised deadline, informational mail, a private thread member and partial sync. Label the expected assignee or uncertainty, action, deadline and supporting passage.

Open Action Items without entering a query. Check all eligible pages, local date boundaries, edits and unresolved follow-ups across two mornings. Simulate a partial import, unknown read state and model failure. An incomplete assessment must be visible. Verify a truly empty complete window separately. Open a thread summary, trace its latest request to the permitted source, and edit and copy a draft. The follow-up stays open after copying and after a reply outside the grant. Owner completion or dismissal removes it from the next view. Verify zero provider writes, including read-state changes.

Issue two application grants with overlapping collections. Exercise the chronological listing through REST and MCP with a denied row and a legacy raw row. Compare IDs, read state, counts, cursors and coverage against a fixture with both rows absent. For the current browser draft, [withdraw access during copy](#temporary-review-corrections). For applications that generate drafts, revoke a grant mid-generation and check that pending output and saved results are withheld. The reference app prepares drafts locally. The other app retains its own authorized access. Plant test secrets in a typed question and a draft edit, force a detector error, and inspect the model destination and logs. Let a saved result with two different source deadlines expire unopened. Verify that cleanup and backup restoration both honor the earlier deadline.

| Decision | Evidence to collect |
|---|---|
| Are the results useful and grounded? | Before scoring held-out fixtures, agree minimum sample sizes and precision and recall floors for each of the 15 default categories and the separate needs-attention judgment. Require each to pass before publication. Report abstentions and judge omitted messages so missed requests count. Check summaries, actions and deadlines against readable passages. An invented deadline, cross-grant disclosure or mailbox write in the release fixtures fails the run. Compare search quality before and after redaction, including searches where a name mattered. |
| Can someone get value quickly? | Measure install-to-consent, consent-to-first-view, and time until the owner confirms a useful result. Record unsuccessful starts. Measure p50/p95 for opening Action Items, including during history import. Monitor sync lag, detector and inference errors, and the share of partial views. Surface stale coverage in the app. Alert the operator when failures or latency exceed agreed budgets. |
| Do corrections improve the defaults? | Let an owner label a false alarm, missed request, wrong category or unsupported extraction. Keep the correction scoped to their account and source revision. Use recurring themes to author synthetic regressions and compare precision, recall and abstention before releasing a changed default. Record counts, versions, durations and error codes locally. Sharing aggregate product metrics requires opt-in. Exclude mail, excerpts, addresses, queries, drafts and free-text corrections from telemetry. |
| Does the product make mornings easier? | For each consenting pilot, compare ordinary unassisted mornings with assisted mornings of similar inbox volume. Measure minutes from opening the inbox to identifying what needs action, including time spent reviewing suggestions. With a short owner diary, count messages opened and important requests later found to have been missed. Report per-person differences and the cohort median. Count return visits on separate mornings. |
| Will users pay? | Offer the same managed package at a stated per-person price and billing interval after participants have used the self-hosted app. Track invitations, starts, dropouts, commitments at that price and reasons for declining. Record paid starts and renewals separately once hosted operations are ready. |

**Proposed pilot decision.** Enroll ten eligible individuals for two working weeks. Aim for a first useful result within five minutes of consent on the documented reference setup and a two-second p95 for reopening a populated Action Items queue. Measure fresh installation separately so model downloads and setup time stay visible. Advance the personal workflow when the median participant spends less time triaging, opens fewer messages, and the rate of missed important requests per labeled request does not rise. An initial demand target is six of ten participants using the tool on at least three mornings in week two and three of ten committing in writing to the priced pilot. Set the price, reference hardware and mailbox size before the run. These figures are planning targets. Use observed misses and refusals to decide whether to improve the defaults, simplify onboarding or revise the offer.

## Delivery order

1. **Close the privacy gaps.** Query embedding requires local redaction. Application search, reads, counts and document inference use redacted projections. Migration 030 and the existing worker backfill retire incompatible derivatives and rebuild eligible ones. The candidate also covers report instructions, synthetic redaction measurements and local storage verification. Production destinations and backup lifetimes still require review. [Model-input policy](security.md#model-inputs-for-the-first-public-release)
2. **Prove scoped application access.** Issue and revoke named client grants, return original-message citations on ordinary application reads, and verify independent REST and Hermes MCP lookups. Exercise narrowing, mixed-access threads, expired credentials and revocation during generation. [Product specification](product-spec.md#delivery-and-pilot-decisions)
3. **Validate both live providers.** Review the provider-use and retention decisions and complete historical, incremental, move, removal and recovery acceptance for Gmail and personal Outlook.com/Hotmail. Microsoft app registration and test-account setup can proceed during local implementation. [Provider feasibility](providers.md)
4. **Validate the personal MVP and operational safeguards.** Measure triage and summary quality, first-use time, latency, sync freshness and failures. Finish H1–H10, tenant isolation, remote TLS, key rotation and encrypted recovery with deletion replay. Verify rolling expiry for payloads, indexes and saved work. Record verified providers, retention, runtime and protocol versions. [Product roadmap](roadmap.md)
5. **Package the open-source release.** This candidate includes the [Apache License 2.0](../LICENSE), [operating limits](operations.md) and a [clean installation rehearsal](#offline-retrieval-and-clean-installation). Repeat the installation from the approved release revision.
6. **Validate distribution and paid demand.** Pilot a thin inbox integration with the same scoped gateway. Review observed use and priced commitments before investing in the managed pilot. Hosted readiness includes production key custody, operational evidence, recovery exercises and agreement on the independent assurance scope and period. [Hosted assurance plan](hosted-assurance.md)
