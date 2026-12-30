# Semality

By default, Action Items uses two local models as a bridge to a task-specific SLM. The production collection path requires owner opt-in and per-example approval. [Configuration and SLM replacement milestone](docs/action-items-training.md)

**Personal self-hosted preview**

Semality gives applications limited, auditable access to email while people keep using their existing inboxes. Its personal preview connects read-only Gmail and personal Outlook.com/Hotmail accounts. A REST request or MCP tool searches only PostgreSQL records the caller can access and explains what history the search covered.

The **Action Items** queue scans the latest seven local calendar days, including read mail. Open a request to inspect the source passage or readable thread, edit a reply, and copy it to your mail client. The gateway also provides generic categorization and keyword, semantic and hybrid search. [Product plan and release milestones](docs/roadmap.md)

## Open the dashboard

Run `npm ci` and `npm run dashboard:demo` to open the fictional studio workspace. Its eight authored emails, scheduled tasks and webhook receiver run locally. Changes last until the demo process stops. [Open the fictional dashboard](http://127.0.0.1:3485/dashboard/)

The personal dashboard runs with `npm run mailbox:run` after mailbox setup and migration. Run `npm run mailbox:accounts -- bootstrap <username>` once to mint a one-time enrollment link. Choose an account password to sign in and open saved reviews on your devices. The browser also offers a backup recovery phrase and a separate password reset code. In **Integrations → Add connection**, name each Gmail or Outlook mailbox. Choose **Personal** or **Work or school** for Outlook. You can add multiple accounts from either provider. Select the ones you want under **Workspace settings → Action Items access**. Configure mailbox scope, run or schedule tasks, manage webhook deliveries, and update your profile. An existing owner-credential installation can be adopted without losing mail, ciphertext, keys or tasks. [Open the personal dashboard](http://127.0.0.1:3473/dashboard/) · [Dashboard operating guide](docs/personal-mail.md#sign-in-with-an-account) · [Adopting a local install](docs/personal-mail.md#adopt-an-existing-local-installation)

## Try the standalone Action Items queue

Run `npm ci` and `npm run review:demo`, then open [the sample workspace](http://127.0.0.1:3483/review/). Create a throwaway review passphrase in your browser. The demo processes eight fictional messages into encrypted review items in a temporary database. For connected mailboxes, issue a separate review credential and open the personal gateway. [Action Items setup](docs/personal-mail.md#open-action-items)

## Connect a real mailbox

Mailbox owners connect through the provider’s consent screen. The Semality publisher or installation administrator supplies the OAuth registration. This source preview has no live publisher registration. Follow the [account dashboard setup](docs/personal-mail.md#connect-from-the-account-dashboard) for web sign-in. On the computer running Semality, the dashboard also supports [an existing Gmail desktop client](docs/personal-mail.md#reconnect-gmail-with-a-desktop-registration). The [operator CLI](docs/personal-mail.md#publisher-and-administrator-setup) uses desktop clients.

The account dashboard starts with **Inbox only**, the past **30 UTC days** and private review. The worker processes mail in memory and encrypts the saved request or summary for your browser.

The [Microsoft 365 work or school pilot](docs/personal-mail.md#microsoft-365-work-or-school-setup) adds an Exchange Online mailbox in a single Entra directory alongside personal Outlook.com. Work sync starts after the owner grants Action Items access. The pilot covers private reviews only. Live organizational testing and release approval are pending.

The [self-hosted CLI](docs/personal-mail.md) lets you choose Gmail labels or Hotmail folders and the import start date while connecting. It also supports `--local-index` for historical keyword and semantic search. The persistent database and owner credential are separate from the demo. For a small initial import, run `npm run mailbox -- connect gmail --folder INBOX --days 7`. To change the date later, use `npm run mailbox -- history gmail --edit`. Change folders later with `npm run mailbox -- folders gmail` or `npm run mailbox -- folders hotmail`. Newly selected folders import their history. Removing a folder immediately withdraws mail held only by that folder from local search. Stop the local mailbox service from any terminal in the project with `npm run mailbox:stop`, or double-click **Stop Semality.command** in Finder.

The [app access guide for the release candidate](docs/applications.md) walks through issuing separate credentials for REST and Hermes, checking a citation and withdrawing a mailbox.

## Run the synthetic demo

Use Node.js 26 and npm. The shortest path starts an in-memory PostgreSQL database (PGlite) with pgvector and seeds three synthetic messages. A sample message and a distractor are granted to the demo credential. A private reply in the same thread is stored outside its collection.

```sh
npm ci
npm run setup
npm run dev:embedded
```

In a second terminal run `npm run search -- bicycle parts`. The helper reads the locally generated credential from `.secrets/client.env`. REST listens on `http://127.0.0.1:3471/v1/search`; Streamable HTTP MCP uses `http://127.0.0.1:3471/mcp` and exposes `search_emails`. Use the returned account and message IDs with `GET /v1/accounts/{accountId}/messages/{messageId}` or the MCP tool `get_email` to read the subject and body with projection provenance. Both transports require the same scoped bearer token. The demo grant permits reads in its sample collection. Existing search-only grants retain their scope. Use a valid gateway bearer to fetch the running schema from `/openapi.json`. The [checked-in search contract](docs/contracts/search.openapi.yaml) is also available. The server is loopback-only. Stopping the embedded process discards its synthetic data.

For semantic search, run a loopback Presidio analyzer and an embedding model. Semality uses `http://127.0.0.1:5002/analyze` by default. If you need a local analyzer for the demo, run `npm run mailbox:setup` and then `docker compose --env-file .secrets/mailbox/compose.env -f compose.mailbox.yaml up -d --wait privacy-proxy`. Set `PRESIDIO_URL` if you use a different loopback port. The default embedding model is Ollama `all-minilm:latest` at `http://127.0.0.1:11434/v1/embeddings`. Run `ollama pull all-minilm` to obtain it. `EMBEDDING_URL` and `EMBEDDING_MODEL` override those defaults. If the analyzer or embedding service is unavailable, keyword search works, hybrid reports keyword coverage, and semantic-only requests return an availability error. Restart the embedded demo with the model available to rebuild its ephemeral index. The native deployment can recover pending embeddings in place.

A superadmin can connect a private inference server, hosted provider or gateway under **Instance → Inference settings**. The connection applies across the deployment. Amazon Bedrock and Google Vertex AI both support direct connections using cloud credentials. Existing mailboxes can queue vectors for a new model with `npm run mailbox:reembed`. [Inference provider setup and supported integrations](docs/inference.md)

### Native PostgreSQL development deployment

After setup, run `npm run db`, `npm run demo`, then `npm start`. Compose uses PostgreSQL 16 with pgvector. It binds the database to loopback and uses a temporary data filesystem for synthetic development. `DEMO_DB_PORT` at initial setup overrides port 55439; `PORT` overrides the gateway port. Each process reads only its own environment file. The CLI uses the writer role. The API role can read granted rows through RLS and insert disclosure audits. `npm run revoke` removes the demo collection grant. Re-seeding preserves revocation. A fresh development database creates a new initial grant.

Run `npm run worker` alongside the native API to process pending embeddings. A committed message with a missing vector has a job referencing its ID and revision. Workers decrypt the stored message projection for inference. An interrupted claim expires after 60 seconds. Inference failures retry with exponential backoff up to five total attempts. An unreadable payload goes directly to failed status. Use `npm run jobs` to inspect pending and failed work and `npm run retry -- <job-id>` after correcting the cause. Jobs survive worker restarts for the lifetime of the database. Compose uses tmpfs, so stopping the database discards this development dataset.

Fresh databases load all files in `migrations/` in order. Operators upgrading a running foundation database must apply each new SQL file once, in order, before restarting the application. For example, run `docker compose --env-file .secrets/compose.env exec -T db sh -c 'exec psql -U postgres -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' < migrations/002-embedding-jobs.sql`, then repeat for `003-message-read.sql`. The first migration queues previously stored messages missing vectors. The second adds an opt-in read permission to collection grants.

The acceptance suite exercises actual HTTP REST and the official MCP SDK client with embedded PostgreSQL roles and pgvector. It uses a deterministic embedding fixture by default. Run `REAL_MODEL=1 npm test` for the local model as well. Use `npm run eval:search` for the 12-query [historical search baseline](docs/validation.md#synthetic-search-baseline).

```sh
npm run check
npm test
```

### Implementation boundary

This slice supports a top-ranked paged search, keyword/semantic/hybrid modes, date and account filters, and authorized thread grouping. Remaining draft-contract filters are rejected. The demo uses fixed synthetic fixtures. The personal profile uses provider OAuth, durable sync cursors and a local Presidio analyzer. Live account acceptance, hosted provider approvals, remote consumer OAuth issuance and key rotation remain open. Verify encrypted volumes, WAL, snapshots and backups before a persistent deployment. Keep `.secrets/` private.

## Review order

| Document | Review question |
|---|---|
| [Accepted scope decision](docs/decisions/0001-two-provider-historical-search.md) | What evidence qualifies as two-provider historical search? |
| [Accepted storage and search decision](docs/decisions/0002-local-email-index.md) | What is persisted, embedded and searched? |
| [Personal sign-in and sync decision](docs/decisions/0004-personal-provider-sync.md) | How does private history become searchable under an owner credential? |
| [Zero-access review storage](docs/decisions/0005-zero-access-review-storage.md) | Who can read a saved review and how does the owner open the original? |
| [Accepted encryption decision](docs/decisions/0003-encryption-at-rest.md) | Which data is encrypted by the gateway, and what can the running database read? |
| [Provider feasibility](docs/providers.md) | Which operations, storage purposes and retention periods can each connector support? |
| [Self-hosted operating limits](docs/operations.md) | What was tested, what can expire and which copies still need operator action? |
| [System and data design](docs/architecture.md) | How do data, permissions, search indexes and checkpoints stay consistent? |
| [Dashboard roles and permissions](docs/rbac.md) | Who can manage accounts, system settings and shared billing, and how does the dashboard enforce those permissions? |
| [REST and MCP contracts](docs/interfaces.md) | What will an inbox integration or agent see, including incomplete results? |
| [Threat model](docs/security.md) | Who can disclose a message, which fields can they disclose, and how is access withdrawn? |
| [Hosted SOC 2 readiness](docs/hosted-assurance.md) | Which controls belong in the gateway, who operates them in production, and what evidence will the SaaS retain? |
| [Product plan and implementation status](docs/roadmap.md) | What is in scope, what is implemented, and what comes next? |
| [Acceptance and delivery](docs/validation.md) | How will a reviewer verify the product using synthetic data on two real providers? |
| [Backup and recovery](docs/recovery.md) | Where do database files and WAL live, and how do I verify an encrypted backup in isolation? |

## Product requirements

- Owners can connect read-only accounts, choose permitted retention, inspect import progress, review classifications, manage grants, disconnect, export allowed data, and delete gateway data.
- In the optional indexed profile, read-only synchronization imports email into PostgreSQL with PII and secret redaction on by default. Operators can opt out for owner-only keyword search. Application reads and document inference require redacted sources. Search runs against local indexes. [Release privacy policy](docs/security.md#model-inputs-for-the-first-public-release)
- Consumers can search authorized history using keywords, semantic similarity, or both. Results, thread views, attachment metadata, and coverage obey the same grants on both transports. The gateway returns stable IDs and provenance.
- Generic email classification supports custom multi-label taxonomies, explicit uncertainty, corrections and versioned reprocessing. Inference is configurable per task. Retrieval and keyword search remain available during inference outages. Application-specific interpretation, including receipt identification and spending analysis, belongs to consuming applications.
- Self-hosting requires no gateway vendor account. One deployment can serve multiple tenants. The hosted design uses the same services with managed key custody, tenant quotas and operational isolation.
- The future paid SaaS must support an independent SOC 2 examination. Build the shared product controls and their evidence hooks into the open-source foundation. The hosted operator owns the production controls, evidence and examination. Report scope and timing require a separate hosted-product decision.
- The first public release pairs the self-hosted gateway with a small personal application offering a daily attention list, triage using 15 default categories, message and thread summaries, and drafts for review. Measure setup time, accuracy and reliability from the first pilot. A thin inbox integration and a priced pilot follow. A full desktop client is optional. Mailbox writes, billing infrastructure, enterprise SSO, IMAP, attachment content indexing and outbound webhooks are outside the initial release.

## Decisions for architecture sign-off

The agreed product scope and current implementation state are tracked in [the roadmap](docs/roadmap.md). The provider-policy interpretation, supported Gmail retention window, and benchmark targets still need owner disposition.

The implementation above covers a local self-hosted preview. The [roadmap](docs/roadmap.md) and documents below describe the broader v1 scope and its remaining release gates.

[Local email categorization, search filters, and operator commands](docs/classification.md)

## License

Semality is licensed under the [Apache License 2.0](LICENSE). Bundled fonts, icons and third-party code retain their own license notices.
