# Connect Gmail, Outlook.com and Microsoft 365 to Semality

This profile runs on your own computer. Each provider grants read-only access to an operator-run sync worker. New connections store encrypted reviews for your browser. The optional indexed profile supports historical PostgreSQL searches when the providers are offline. A separate owner credential manages the connected mailboxes. Keep that credential private. The synthetic demo credential has no access to this database.

| Connection | Imported scope | Changes after import |
|---|---|---|
| Gmail | Messages with any selected label, or all eligible messages including archived mail when you choose **all**. Spam and Trash are excluded. | Gmail history changes since an anchor taken before the initial enumeration. Leaving the allowed scope removes the local record. |
| Hotmail / Outlook.com | Messages in the selected regular folders, which can include Inbox, Archive, Sent Items and nested custom folders. Deleted Items, Junk, hidden and virtual folders and their subtrees are excluded. | A delta cursor per folder. Each polling round discovers new folders and checks current membership when messages move. |
| [Microsoft 365 work or school pilot](#microsoft-365-work-or-school-setup) | The signed-in user's Exchange Online mailbox in the configured directory. The same regular-folder rules apply. Account dashboard and private reviews only. | Separate consent, per-folder checkpoints and review access. Pausing work reviews leaves personal mail independent. |

Microsoft folder discovery is bounded to 512 eligible folders and 2,048 inventory pages per round. An account exceeding those limits reports a sync error. An Exchange Online separate archive mailbox is outside this personal-account profile. [Microsoft folder list](https://learn.microsoft.com/en-us/graph/api/user-list-mailfolders?view=graph-rest-1.0) · [Child folders](https://learn.microsoft.com/en-us/graph/api/mailfolder-list-childfolders?view=graph-rest-1.0)

## Start the local services

Use Node 26+, npm, and Docker Compose. From the project root run:

```sh
npm ci
npm run mailbox:setup
npm run mailbox:up
```

Setup creates private files under `.secrets/mailbox/` and preserves them on subsequent runs. Compose starts PostgreSQL with pgvector on loopback port 55440 and a local English Presidio Analyzer on port 5002. A TCP proxy makes the isolated analyzer reachable on loopback. The personal database uses a persistent Docker volume. Use encrypted storage for Docker's data and for backups. Keep a separate, protected backup of the generated keys. Search terms and vectors are visible to the running database and sensitive in backups.

PII and secret redaction always runs for private reviews. In the optional self-hosted indexed profile it defaults on. To disable it for an indexed mailbox, add `PII_REDACTION_ENABLED=false` to `.secrets/mailbox/worker.env`, then restart `npm run mailbox:run`. Unset the setting or set it to `true` to enable redaction. Connection setup displays the configured policy before sign-in. An invalid value stops connection and sync. With redaction disabled, Semality encrypts the provider text and makes it searchable only by explicit keyword search in a signed-in owner session. Results identify these messages as `unredacted`. Application reads, semantic and hybrid search, and model workers use redacted mail. Changing the setting affects newly imported or updated messages. Use `npm run mailbox -- rescan gmail --rebuild-local` and the corresponding `hotmail` command to rebuild stored history under the new setting.

Existing installations keep their generated `.secrets/` settings, database, and Compose volume across the rename. New personal installations use the `semality-personal` Compose project and the `semality` database.

Semantic and hybrid search require the local analyzer even if you disabled import redaction. New setups put `PRESIDIO_URL` in both `api.env` and `worker.env`. When the API has no analyzer setting, `npm run mailbox:run` uses the existing worker URL. If you start the API separately with a custom analyzer port, set the same URL in its `api.env`.

## Connect and search

On a configured installation, start the dashboard, API, sync watcher and embedding worker together.

```sh
npm run mailbox:run
```

The local CLI connects Gmail and personal Outlook.com. For work or school mail, use the [account dashboard](#microsoft-365-work-or-school-setup).

In a second terminal, connect one provider at a time. First choose how much history to import. Press Enter for the past 30 days or enter a number of days, a start date, or `all`. On a supported local interactive terminal, Semality opens the provider in your browser. It also prints a link you can open **on the same computer**. At the provider, sign in to the intended account, and review the read-only consent. The browser redirects the result directly to Semality. Back in the terminal, choose the folders to import. Semality saves the selection before it starts importing mail. An interrupted import resumes at its last committed page.

```sh
npm run mailbox -- connect gmail
npm run mailbox -- connect hotmail
npm run mailbox -- status
npm run mailbox:review -- issue gmail hotmail
```

New connections wait for the browser to create a review key. Open **Action Items** and create a strong passphrase, then the watcher can import encrypted reviews while the tab is closed. For an indexed self-hosted mailbox, choose `--local-index` at connection time, for example `npm run mailbox -- connect gmail --local-index --folder INBOX --days 7`. Search that profile with `npm run mailbox:search -- "chainring"`. Its first imported page is searchable. As embeddings become available, semantic and hybrid queries can use them. Coverage reports a partial semantic index while other messages are still waiting for vectors. Keyword search uses PostgreSQL English full-text search. For a query with several concepts or paraphrases, use hybrid search with a running local embedding model. The built-in search command requests hybrid and reports its effective mode for each mailbox. The default endpoint is a local Ollama instance using `all-minilm:latest` (384 dimensions).

`npm run mailbox -- status` shows the redaction setting this invocation loaded for imports. Each account row shows its `storage` (private or indexed), `sync_state` and counts stored messages, embeddings, completed classifications (including empty label sets), and unavailable items.

| State | Meaning |
|---|---|
| `awaiting_key` | Open the review in the browser to create the owner’s recipient key. |
| `awaiting_access` | Select Microsoft 365 in **Workspace settings → Action Items access**. The watcher skips this mailbox and operator health counts it as paused. |
| `pending` | The first import is pending or a previous round still needs to finish. |
| `syncing` | A worker holds a sync lease. If the worker crashed or lost its database connection, `lease_expires_at` shows when the watcher can retry from the last checkpoint. Leave the watcher running or run `npm run mailbox -- sync gmail` once the lease expires. |
| `idle` | The last round finished. `synced_at` gives its coverage checkpoint. |
| `paused` | The owner selected no folders. |

In account mode, `POST /v1/search` on the dashboard origin uses your sign-in session. [Search API request format](interfaces.md#shared-search-contract) Standalone REST at `http://127.0.0.1:3472/v1/search` and MCP at `http://127.0.0.1:3472/mcp` use a scoped bearer credential. Keep these endpoints and admin files local. The watcher polls each connected account about once a minute when caught up. The watcher rereads OAuth client settings before each poll. Restart the host processes after changing database or key configuration.

## Check deployment health

The candidate includes a local operator command. Run it from the installation with PostgreSQL online and the normal worker and operator settings available.

```sh
npm run --silent mailbox:health
MAILBOX_MAX_SYNC_AGE_SECONDS=900 npm run --silent mailbox:health
```

The second example flags a checkpoint more than 15 minutes old. Pick a limit for the installation. An unset or empty value imposes no age limit. Use a positive whole number of seconds. On the first import the check measures from the start of that round. Before the first round it reports incomplete coverage with no known age.

| Output | Meaning |
|---|---|
| `sync` | Active, paused and disabled connections, incomplete rounds, gaps, latest errors, detector failures and oldest completed checkpoint in seconds. Paused and disabled mailboxes are excluded from active sync statistics. |
| `index` | Outstanding embedding and classification work for eligible current revisions, including exhausted jobs. Disabled owners are excluded. `inferenceErrors` counts unavailable inference calls. `sourceChanges` counts changed sources and destinations. `sourceCheckErrors` counts failed access checks. Operational check failures count toward the five-attempt limit. After fixing the database permissions or configuration, explicitly retry exhausted jobs. Attention retries are pending rechecks. |
| `reports24h` | Finished report runs in the last 24 hours by outcome. A partial report may need review even after later work succeeds. |

Exit **0** covers `ok` and `partial`. Check for `partial` before treating silence as a quiet inbox. Exit **1** means `attention` because a sync failed, a configured age limit was exceeded or indexing exhausted its retries. Exit **2** with `mailbox_health_unavailable` means the snapshot failed. Check configuration, migrations and database connectivity. The command runs read-only queries and makes no provider or inference calls. It reports installation-wide aggregates without mail or identifiers. Keep this operational data local. Apply your own alerting policy for queue growth and report outcomes.

## Sign in with an account

The dashboard runs in account mode (`DASHBOARD_MODE=accounts`, the default) and serves only its configured origin (`DASHBOARD_ORIGIN`, default `http://127.0.0.1:3473`). Over HTTPS behind a trusted loopback proxy, set `DASHBOARD_TRUST_PROXY=true`. The dashboard accepts `http` origins only on its loopback socket. Sessions expire after eight hours or thirty idle minutes. Signing out revokes the current session. Changing or resetting a password, or disabling an account, revokes all of that account's sessions.

### Sign in and unlock reviews with a passkey

Sign in with your account password. It also opens your portable review vault on a new device. To add a passkey, open **Security → Add a passkey** and confirm your password. During signup, you can also choose **Set up a passkey after signup**. Follow the device prompts and check the credential’s status in Security.

Choose **Sign in with a passkey** to use a registered credential. A credential labeled **Sign-in and review unlock** can also open your saved reviews on a new device when its provider supports PRF there. Use **Unlock with a passkey** in Action Items after locking the reader. A credential labeled **Sign-in only** authenticates your account. Use your account password to open the portable vault.

On an older account with a phrase-protected review key, enter your recovery phrase once to link that key. If your provider only supports sign-in, **Remember this browser** can store the older review key on a personal device. **Lock Action Items** clears it. To link a credential later, choose **Enable review unlock** or **Link passkey to reviews** in Security. **Remove** revokes the credential and deletes its encrypted review-key copy.

Keep your recovery phrase offline. It can restore review access if you lose your password. A reset code restores account sign-in and requires the separate recovery phrase to reconnect a portable vault.

For a tailnet deployment, dedicate a MagicDNS hostname to Semality. Run the mailbox migration, set `DASHBOARD_ORIGIN` to the full HTTPS origin, and point Tailscale Serve at the loopback account dashboard. For a default local instance the command on that dedicated node is `tailscale serve --bg http://127.0.0.1:3473`. Open the same hostname on your phone with Tailscale connected. The hostname scopes the passkey and changing it requires enrollment again. [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)


First-run ordering:

1. Migrate the database (`npm run mailbox:migrate`). This provisions the dedicated `gateway_dashboard` login in `.secrets/mailbox/dashboard.env`. The dashboard requires that role and the migrated schema. Workers continue using the separate database credential in `worker.env`.
2. Provision the default account with the superadmin role using `npm run mailbox:accounts -- bootstrap <username>`. The command needs an interactive terminal and prints a one-time `/dashboard/#invite=<token>` link. The token is stored only as a digest, expires after 24 hours, and can never be shown again.
3. Open the link and choose a password. It signs you in and opens your saved reviews on a new device. Your browser also generates an optional backup kit. Save the 24-word phrase if you want to recover encrypted reviews after losing your password. The independent `smr1_…` reset code restores sign-in access. Each is available as a separate download. The phrase stays in your browser.

### Account and organization roles

For the permission matrix, invitation rules and server-side access checks, see [Dashboard roles and permissions](rbac.md).

| Role | Scope | What it can manage |
| --- | --- | --- |
| Superadmin | Deployment | Accounts, invitations, creation of organizations, feature flags and system inference settings. |
| Admin | Own account and personal tenant | Sign-in password, recovery kit and personal billing contact. Every enrolled account has these capabilities. |
| Organization owner | One organization | Organization settings, member roles, workflows and shared billing contact. |
| Organization admin | One organization | Member invitations, workflows and shared billing contact. |
| Organization member | One organization | Shared counts and the member’s own mailbox approvals. New invitees join with this role. |

The first account enrolls through the operator’s bootstrap invite and automatically becomes the primary superadmin. Public signup, account invitations and legacy claims open after that enrollment. A person can administer their own account and be an ordinary member of several organizations. Organization roles grant access only in the named organization. Reading saved reviews requires the mailbox owner's unlocked review key.

**Additional superadmins** require manual server configuration. Copy the account UUID shown next to the username in **Administration → Accounts**. Set `DASHBOARD_SUPERADMIN_IDS` to a comma-separated list of those UUIDs in `.secrets/mailbox/dashboard.env`. Restart every dashboard process after adding or removing an ID. For example:

```dotenv
DASHBOARD_SUPERADMIN_IDS=8bc9a171-3ea8-4670-a824-d3501844081e
```

An empty list leaves the primary owner as the only superadmin. Removing an ID returns the account to admin on its next request after restart, including requests from existing sessions. The primary owner stays enabled through dashboard account management. An upgrade identifies the primary owner by earliest account creation time, using account UUID to break ties. Previous dashboard promotions expire, and existing disabled accounts stay disabled.

Administration identifies server-configured superadmins. At startup the dashboard logs which configured accounts are active and warns about missing or disabled accounts. Another superadmin can disable a server-configured account, which revokes its sessions. Remove its UUID from the configuration before re-enabling it if it should have regular admin access.

**Billing contact** in **My account** stores the invoice email for the personal tenant. The organization page has a separate contact for owners and organization admins. Saving an empty field clears the contact. Changes require the caller’s sign-in password. Payment collection, invoices and subscription management are outside this billing baseline. [Inference profile configuration](inference.md#select-a-deployment-profile)

Slack reserves certain operations for its primary owner and scopes other administrative roles to the workspace or organization. GitHub scopes billing authority to a particular organization and supports delegating it separately. Semality uses these distinctions for deployment ownership and shared billing, with organization billing currently assigned to owners and admins. [Slack role definitions](https://slack.com/help/articles/360018112273-Types-of-roles-in-Slack) · [GitHub billing permissions](https://docs.github.com/en/organizations/managing-peoples-access-to-your-organization-with-roles/adding-a-billing-manager-to-your-organization)

**Public signup** and **Organizations** initially follow `DASHBOARD_PUBLIC_SIGNUP` and `DASHBOARD_MULTI_TENANT`. Both default to off. Superadmins can enable either feature, disable it or restore its deployment default. The next request uses the saved setting. Public signup opens after the bootstrap account enrolls. Pending invites reserve their usernames. Disabling organizations pauses their scheduled work and preserves their membership and workflows.

An explicit database setting takes precedence over the environment. If either feature should stay off after a restore, clear its enabling environment setting on every dashboard and restart those processes. A restored `NULL` or **Deployment default** then resolves to off.

Organization members join through username-bound invitations. Each shared count task uses one mailbox that its owner explicitly approved. Members see counts and coverage.

Recovery limits, consistent with [ADR 0005](decisions/0005-zero-access-review-storage.md):

- The recovery phrase resets the sign-in password **and** can reopen the saved-review key. The reset code resets the password only; it cannot reopen saved reviews.
- Consuming either factor is final: a used phrase cannot reset the password again until it is rotated in **Security**. Consuming the last remaining factor is refused.
- New managed accounts use the account password to open reviews on each device. **Lock Action Items** clears the local unlock and locks other open review tabs in that profile. Enter your account password to reopen them. An older account can enable one-password sign-in in **Security** after opening its existing recipient key. [Managed upgrade steps](security.md#upgrading-a-managed-instance)
- Existing review passphrases still open the keys they originally protected. In **Security**, an account with an older key can rotate the recovery phrase to link it to saved reviews. After the phrase opens reviews in a fresh browser, use **Retire old review passphrase** to replace the old wrap without changing the saved reviews.
- Saved reviews stay zero-access. Restoring the key opens the same saved ciphertext. If all working unlock methods are lost, the operator and database backups cannot recover the reviews. Keep a copy of the backup phrase available in case you lose your account password.

### Connect from the account dashboard

**Release candidate.** Back up the installation, stop existing services, and apply migrations through 055 with `npm run mailbox:up` before starting the updated dashboard and watcher. Keep the dashboard and workers on the same revision. Older workers assume only one account per provider. Existing mailbox IDs, sync checkpoints and grants stay in place.

Use web OAuth for sign-in from other devices. For local Gmail with an existing desktop client, see [desktop reconnection](#reconnect-gmail-with-a-desktop-registration). In `.secrets/mailbox/providers.env`, set each provider's values from the same registration. Existing installations can add these names manually. Restart the dashboard and watcher after editing. Keep the secrets on the server.

| Provider | Registration and delegated access | Client ID and secret | Callback path |
|---|---|---|---|
| Gmail | [Google web application](https://developers.google.com/identity/protocols/oauth2/web-server) with the Gmail API and `gmail.readonly` | `GMAIL_WEB_CLIENT_ID`, `GMAIL_WEB_CLIENT_SECRET` | `/api/account/oauth/gmail/callback` |
| Personal Outlook.com or Hotmail | [Microsoft web application](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) supporting personal accounts with `Mail.Read` and offline access | `HOTMAIL_WEB_CLIENT_ID`, `HOTMAIL_WEB_CLIENT_SECRET` | `/api/account/oauth/hotmail/callback` |
| [Microsoft 365 work or school](#microsoft-365-work-or-school-setup) | Single-tenant Entra Web app with delegated `Mail.Read` and offline access | `MICROSOFT365_TENANT_ID`, `MICROSOFT365_WEB_CLIENT_ID`, `MICROSOFT365_WEB_CLIENT_SECRET` | `/api/account/oauth/microsoft365/callback` |

Register the full redirect URI by appending the path to the exact dashboard origin, including any nondefault port. For example, a dashboard at `https://mail.example.org` uses `https://mail.example.org/api/account/oauth/gmail/callback` for Google. Existing desktop connections keep refreshing with their own registrations. Leave the corresponding settings in place.

1. Open **Integrations → Add connection**. Choose **Gmail** or **Outlook**. For Outlook, choose **Personal** for Outlook.com or Hotmail, or **Work or school** for Microsoft 365. Give the connection a name you will recognize, such as Personal or Billing.
2. Continue with Google or Microsoft. Choose the intended account and approve read-only access in the same browser profile within five minutes. If you cancel, sign out or restart the dashboard, start again from Integrations.
3. Check the new card. Each mailbox starts with private reviews, Inbox only and a fixed start date covering the last 30 UTC days. Use **Configure** to rename it or change folders, dates and retention. Adding the same mailbox twice leaves the original intact.
4. Choose **Set up Action Items** on the card, or open **Workspace settings → Action Items access**. Select the mailboxes you want, save and confirm. Use **Sync now** on the card or let the watcher run. Open **Action Items** and check a request against its cited passage. **Open original** opens the provider's copy.

Repeat **Add connection** for more accounts, including another account with the same provider. New connections do not gain access through an existing app or Action Items grant. Personal count tasks retain the selected mailbox after disconnect. You can still rename or pause a task. Choose another mailbox explicitly to resume counting. **All personal mailboxes** includes future personal connections. Work accounts stay outside those counts.

If a personal count task shows **Choose a mailbox** after upgrading, open **Custom tasks → Edit**, select the intended mailbox and choose **Save task**. Older versions kept only the provider name. If no account was connected at upgrade, Semality cannot tell whether the task previously used a different mailbox. Scheduled runs report no mailbox until you make a selection. If you create a task for Gmail before connecting an account, **Waiting for Gmail** means the task will use the first Gmail mailbox you connect. The same rule applies to personal Outlook accounts.

### Reconnect Gmail with a desktop registration

On the computer running Semality, open the account dashboard in a browser. Keep the matching [Google desktop client](#publisher-and-administrator-setup) values in `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET`. When both web settings are absent, **Add connection → Gmail** offers desktop sign-in. A partial web configuration needs correction before sign-in. A complete web registration takes precedence.

Choose **Continue with Google**. Semality opens a temporary local callback on `127.0.0.1` and returns you to Integrations. Keep the browser on this computer through consent. No verification code or client secret belongs in the connection form. On another computer or phone, use a deployment with a Google web registration.

If a revoked or expired refresh grant already removed the local mailbox, reconnecting creates a fresh connection. Recheck folders and dates, select the new mailbox for Action Items and confirm the first import. This does not restore previously deleted local reviews. The originals remain with Google.

[Simulated connection and timing evidence](validation.md#managed-browser-onboarding)

### Microsoft 365 work or school setup

**Pilot candidate under review.** Use an organization-approved Exchange Online test mailbox in Microsoft's global cloud. Confirm that the organization permits read access, local processing, the selected inference destination, retention and backups. The model can see selected text after best-effort redaction. A Web app registration alone does not establish that approval.

1. Back up the installation, then [start the local services](#start-the-local-services) on the reviewed build. `npm run mailbox:up` applies the database migrations. The candidate requires migrations through 055 and `DASHBOARD_MODE=accounts`. Verify the HTTPS dashboard and the configured `DASHBOARD_ORIGIN` before consent.
2. In the [Microsoft Entra admin center](https://entra.microsoft.com/), open **Entra ID → App registrations → New registration** in the mailbox directory. Choose **Accounts in this organizational directory only**. Use a dedicated registration for this pilot. [Register an app](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)
3. Under **Authentication**, add a **Web** redirect using the exact dashboard origin and `/api/account/oauth/microsoft365/callback`. For a dashboard at `https://mail.example.org`, enter `https://mail.example.org/api/account/oauth/microsoft365/callback`. Keep the personal Outlook.com callback on its own registration. [Configure a redirect](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri)
4. Under **API permissions**, choose **Microsoft Graph → Delegated permissions → Mail.Read**. Remove unrelated permissions such as the default `User.Read` from this dedicated app. Semality requests [offline access](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc#the-offline_access-scope) during sign-in. Follow the directory's consent policy. The connector needs no send, write, shared-mail or application permission. [Delegated Mail.Read](https://learn.microsoft.com/en-us/graph/permissions-reference#mailread)
5. In the server's private `.secrets/mailbox/providers.env` file, set `MICROSOFT365_TENANT_ID` to **Directory (tenant) ID** and `MICROSOFT365_WEB_CLIENT_ID` to **Application (client) ID**. Both must be GUIDs. Under **Certificates & secrets**, create a client secret and immediately save its **Value** as `MICROSOFT365_WEB_CLIENT_SECRET`. The Object ID and Secret ID cannot substitute for these values. Keep the file owner-only, out of version control, logs and chat. [Microsoft credential guidance](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials)
6. Restart the dashboard and watcher. Sign in to Semality and use **Integrations → Add connection → Outlook → Work or school**. Complete any Microsoft verification in that browser. Confirm the selected Inbox, history and rolling retention in **Configure**. The initial 30-day window has a fixed start. Set a rolling limit if required.
7. Choose **Set up Action Items**, select the named work mailbox alongside the other mailboxes to keep, and confirm. Open **Action Items** to complete key setup if prompted. Start **Sync now** or allow the watcher to run. Check the first review and **Open original** against the intended work account. [Live pilot checks](validation.md#microsoft-365-work-mail-pilot)

**Manage access.** Deselect that work mailbox to stop new work review processing and withdraw queue access. Existing encrypted items remain subject to retention. **Disconnect** removes the local mailbox, saved reviews and refresh credential. Revoke Microsoft consent separately when retiring the integration. These steps leave the original messages at Microsoft. During sync or folder discovery, an `invalid_grant` without a recognized sign-in challenge or a refresh with excess scope also clears the affected local connection. A later connection needs new consent and a new Action Items grant.

**Troubleshooting.** For **Setup needed**, check all three values and restart both processes. For a failed sign-in, check the redirect, expiry, consent policy, mailbox licensing and organization sign-in logs. If Microsoft requests another verification step, complete it with your organization and retry. Semality keeps the local connection and encrypted reviews for recognized challenges. If fresh consent still requires disconnecting, plan for a new import. Keep sign-in codes and raw callback URLs private. Rotate a secret on the same registration before expiry. Changing the directory or application prevents reuse of the stored refresh credential. Restore the original registration or deliberately disconnect and reconnect.

## Set up indexed Gmail for the Tasks pilot

Use a fresh self-hosted installation and an owner-controlled Gmail test account. Follow [Start the local services](#start-the-local-services) and register a [Google desktop client](#publisher-and-administrator-setup). Keep `PII_REDACTION_ENABLED` unset or set to `true`. Run Ollama on loopback with `all-minilm:latest` available (`ollama pull all-minilm`). Keep the API and the worker on the same loopback embedding configuration.

1. With Ollama running, install the report model using `ollama pull qwen2.5:7b` and add `REPORT_MODEL=qwen2.5:7b` to `.secrets/mailbox/worker.env`. Start with `DASHBOARD_MODE=legacy-local npm run mailbox:run` and wait for the workspace URL. That creates the local workspace the pilot owner will claim.
2. In a second terminal run `npm run mailbox -- connect gmail --local-index --folder INBOX --days 62` and approve read-only access for your test account. The extra days cover the template's 60-day lookback across time zones and daylight-saving changes. Run `npm run mailbox -- status` and check that storage says `indexed` and the embedded count catches up with the message count. Try `npm run mailbox:search -- --mode semantic "<paraphrase of a test email>"`. Try the default hybrid mode if embeddings are still pending. Coverage shows which search mode ran, the import boundary and the latest sync checkpoint.
3. Run `npm run mailbox:stop`, then `DASHBOARD_MODE=accounts SELF_HOSTED_GMAIL_TASKS=true npm run mailbox:run`. In the second terminal run `npm run mailbox:accounts -- bootstrap pilot-admin` and enroll the superadmin. Then run `npm run mailbox:accounts:legacy -- invite-legacy pilot-owner` directly in that terminal. Open the owner's link in a separate browser profile. Finish sign-up and save the recovery kit. This account receives the imported Gmail mailbox and a browser review key. Sign in as the pilot owner for Tasks. After claiming the mailbox, use `POST /v1/search` on the signed-in dashboard origin. The earlier CLI search credential is retired.
4. Open **Custom tasks → New task → Weekly bills**. Choose the indexed Gmail mailbox if several are available. Confirm your time zone, Gmail labels and history window. Switching mailboxes clears the labels, preview and approval. Editing the labels also clears the old preview and approval. Choose **Preview** to check the next scheduled report period, approve access and save. **Run once** reports on the current week. Keep the mailbox service running when you close the browser so the report worker can finish the run. Reopen **Custom tasks** to see the report in run history.

To repeat the search after claiming, run this from the browser console while signed in to the owner's dashboard. Replace the query with a phrase from your pilot Inbox. [Search API contract](interfaces.md#shared-search-contract)

```js
const response = await fetch("/v1/search", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Semality-Workspace": "1" },
  body: JSON.stringify({ mode: "hybrid", query: "upcoming utility payments" }),
});
console.log(response.status, await response.json());
```

Reports use the system chat model when a provider is configured. With deployment defaults, `REPORT_MODEL` selects an installed model on the local Action Items Ollama endpoint. **Start blank** opens the same editor with one empty prompt. The pilot accepts Liquid output variables for the run date, week boundaries and previous bill results. Preview substitutes an empty bill list until the first step runs.

Open a saved run from its history to unlock the encrypted report with your review key. Coverage shows the last sync, import boundary, effective mode and pending embeddings. The latest complete run stays accessible alongside newer partial or failed runs while its citations remain current. Choose **Open original** on a citation to resolve it against Gmail with the current mail grant. Folder or history changes require reapproving the task scope. **Withdraw mail access** pauses the task and removes access to its saved reports.

### Run the report worker

With `SELF_HOSTED_GMAIL_TASKS=true` and the accounts dashboard enabled, `npm run mailbox:run` starts the report worker and restarts it independently after a crash. To run just that process against the same local database, use `npm run mailbox:report-worker`. Both paths use `node src/main.ts report-worker`, the worker database role, the workspace storage key, the content key, and the configured inference connection. Apply `npm run mailbox:migrate` before starting the updated worker.

Each worker process defaults to two report slots. Set `REPORT_WORKER_CONCURRENCY` in `.secrets/mailbox/worker.env` to an integer from 1 to 16. PostgreSQL coordinates claims across all processes and allows one active lease per workspace. A stopped worker releases its claim on graceful shutdown. After a crash, another worker can retry when the last 60-second lease expires. Each attempt renews its lease every 15 seconds, with an eight-minute deadline and up to three attempts per run. Retries preserve the original occurrence.

The same entry point fits an always-on Railway worker service using a private PostgreSQL connection and the same keys as the dashboard. Set the worker's replica count independently of the dashboard. The Gmail pilot uses loopback inference by default. A superadmin can configure a [system provider](inference.md) for all workspaces. A real-mail Railway pilot also requires the [hosted storage approval](decisions/0005-zero-access-review-storage.md) before launch. Keep workers stopped during a restore until grants and deletions are reconciled.

For a Gmail account already connected in private mode, use a separate self-hosted pilot installation and explicitly consent to indexed import there. Give the pilot its own configuration, database volume and service ports if it shares a host. The dashboard's normal Connect action creates a private connection. The pilot setup leaves existing private ciphertext and its recovery key in the original installation.

From a separate checkout, choose a unique project name and available ports when you first run setup. This example uses a separate project named `semality-pilot`.

```sh
COMPOSE_PROJECT_NAME=semality-pilot MAILBOX_DB_PORT=55483 MAILBOX_API_PORT=23472 \
  DASHBOARD_PORT=23473 MAILBOX_PRESIDIO_PORT=15002 OAUTH_CALLBACK_PORT=23482 \
  npm run mailbox:setup
```

Then run `npm run mailbox:up` from that checkout. Setup saves the port choices for subsequent commands and preserves settings that already exist. A Microsoft desktop client must register the chosen callback port if you use Outlook.com in that installation.

The index retains redacted subject and body ciphertext, PostgreSQL search terms and vectors. The configured history start establishes an inclusive lower bound. Without an optional [rolling limit](#rolling-retention), imported mail stays in scope as it ages. Narrowing the date or labels removes excluded projections from the active database. Disconnect purges the local connection and its index. Backups follow the operator's retention policy and can contain sensitive search terms and vectors. Keep backups encrypted and reconcile deletions and revocations before restoring search access. Attachments and original mail stay at Gmail. [Storage rules](security.md) · [Recovery and retention verification](validation.md#local-backup-and-crash-recovery)

This pilot uses Gmail's read-only API for sync and the local index for retrieval. Google lists February 1, 2027 for enforcement of its published external agent access requirement. Before running a real-mail pilot under those terms, confirm which access route and retention provisions apply to the deployment. [Google Workspace quotas and rollout](https://developers.google.com/workspace/guides/quota-usage-tiers) · [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools/)

## Adopt an existing local installation

An unclaimed personal installation keeps working unchanged. To move it under an account, run `npm run mailbox:accounts:legacy -- invite-legacy <username>` with `worker.env`, `operator.env` and `owner.env` loaded. The command verifies `OWNER_TOKEN` against the stored workspace owner and prints a one-time claim link. Claiming attaches the existing workspace — mail, ciphertext, keys, tasks and settings are untouched — rotates the old owner credential and its review bearer, and refuses every legacy entry point afterwards. `DASHBOARD_MODE=legacy-local` keeps serving only unclaimed installations and never handles account sign-in.

## Use the personal dashboard

Open the dashboard and enter the value of `OWNER_TOKEN` from `.secrets/mailbox/owner.env` on the gateway computer. The owner session lasts eight hours. **My account** stores the display name and time zone. Its **Appearance** control offers light, dark and system settings. This browser remembers the choice for the dashboard and Action Items on the same origin. **Workspace settings** stores the workspace name and the mailboxes included in **Action Items**. Changing those grants rotates the review credential while preserving the browser's encryption key. A credential rotated or revoked with the CLI must be explicitly reissued for dashboard access. [Personal dashboard](http://127.0.0.1:3473/dashboard/)

**Integrations → Add connection** connects Gmail or personal Outlook.com through read-only provider consent in the local owner dashboard. Use the account dashboard for work mail. New connections start in private review mode with Inbox selected and a fixed start date covering the last 30 UTC days. **Configure** changes the folders and history start. Narrowing the scope removes excluded local items. **Sync now** starts a background import or shows the import already in progress. You can leave Integrations while it runs. **Saved items** increases as private reviews are committed. If the import fails, the card displays the last failure and the next attempt resumes at the saved checkpoint. For a review model failure, superadmins can open **Model selections** from the card. **Disconnect** removes the local connection and its mail data. Existing indexed mailboxes have an explicit **Switch to private reviews** action. It deletes the local searchable projection and reimports reviews after key enrollment. Older backups retain their previous storage format. [Storage decision](decisions/0005-zero-access-review-storage.md)

**Action Items** groups emails from the selected mailboxes by what they may need from you, including replies, decisions, and follow-ups. Reloading the page or returning with the browser’s Back button restores the same queue tab, Marketing filter and number of expanded rows. Saved reviews appear once the browser verifies access, while new reviews load in the background. Moving around the dashboard keeps an open draft available in the same tab. **Sign out** closes the review and clears the draft. **Lock Action Items** also forgets the browser's saved key in account mode.

**Custom tasks** counts messages by mailbox, read status and a rolling lookback of 1–365 days ending at the latest completed minute. Paused folders and mailboxes outside the owner's read grants are excluded. Each run records its count and coverage. An unfinished import, stale checkpoint, coverage gap, or unknown read status relevant to the filter produces a partial result. Tasks run on demand, every hour, or every 24 hours from when the schedule starts. The dashboard process runs schedules and delivers events even when the browser is closed. After downtime it runs an overdue task once and schedules the next interval from that run.

**Webhooks** sends `task.completed` or an explicit `webhook.test` to a configured public HTTPS endpoint. A task event contains its event ID and timestamp, task and run IDs, match count and coverage. The signing secret appears once on creation or rotation. The receiver verifies the `semality-signature` header as `v1=` followed by the hexadecimal HMAC-SHA256 over the timestamp from `semality-timestamp`, a literal period and the exact UTF-8 request body. Use the entire signing secret as the key. Check timestamp freshness and deduplicate by `semality-event-id`. A 2xx response completes the delivery. Other outcomes retry after one minute and then five minutes. Failed deliveries can be retried from their history. Pausing an endpoint holds its queue. Removing it also removes its delivery history. During backup recovery, keep outbound delivery disabled until schedules, grants and deliveries have been reconciled.

The personal dashboard listens on loopback port 3473. Set `DASHBOARD_PORT` to change it. The local read API uses the `PORT` value from the owner settings. For automatic mailbox import and Action Items with search indexing workers paused, run `npm run mailbox:run -- --action-items-only`. For manual mailbox synchronization only, run `npm run mailbox:run -- --dashboard-only`. This starts the API and dashboard scheduler and leaves automatic mailbox imports and embedding jobs paused.

Gmail sync spaces requests by their quota cost. Its default budget is 5,400 units per minute. A typical eligible message needs a metadata read and a full read, which together use 80 units. That gives about 0.9 seconds per message before other work. To target five seconds per message, set `GMAIL_SYNC_UNITS_PER_MINUTE=960` in the worker environment and restart the service. The minimum supported budget is 120. [Gmail API quota costs](https://developers.google.com/workspace/gmail/api/guides/quotas)

In the account-mode candidate, the watcher runs up to four mailbox syncs at once. A slow sync uses one slot. Other waiting connections can use each free slot in turn. A completed connection waits at least one minute before the watcher polls it again. When all four are busy, the next connection waits for a slot. Manual syncs still use the same database lease.

If Gmail throttles a running sync, Semality pauses and retries the same page automatically. Consecutive throttles on that page increase the wait from one minute up to fifteen minutes, with a small random delay. A longer provider-supplied wait takes precedence. Integrations shows the mailbox as syncing during the wait. Completed pages stay saved. In manual mode, if you stop the service, **Sync now** resumes from the saved cursor after restart.


<a id="open-the-daily-review"></a>

## Open Action Items

For a size warning, open **Review coverage** for a count by cause. [Action Items size notices](action-items-training.md#understand-size-notices-in-action-items)

Action Items uses the system chat model and optional second reviewer. The deployment defaults run Qwen3.5-4B and Gemma 4 E2B locally. The selected review names its assessment model or pair. [Install the models, configure the queue and manage optional training contributions](action-items-training.md)

In account mode, sign in to the dashboard and select your mailboxes in **Workspace settings**. Open **Action Items** from the sidebar. Use **All mailboxes** above the conversations to filter by connection name. If a name is shortened on a small screen, open the list to see the full name. Renaming a connection updates the label without closing your draft. For a new or migrated account, signing in with your password unlocks the review key on that device. An older account continues to use its recovery phrase or original review passphrase until you enable one-password sign-in in **Security**.

For a standalone local review, issue a credential with `npm run mailbox:review -- issue gmail` and paste it into [the local Action Items queue](http://127.0.0.1:3472/review/). Use `hotmail` for a connected personal Outlook.com mailbox. Each issue replaces the preceding credential and its scope. `npm run mailbox:review -- revoke` withdraws access. Private mailboxes in this mode use a review passphrase that stays in the browser. Another browser can use the same passphrase and a valid review credential.

**Open original** opens the conversation in Gmail or the message in Outlook on the web using your provider session. **View conversation** shows excerpts from the messages this review can read in the same conversation, newest first. In the sample workspace, **Open original** opens the full fictional email in a separate sample mailbox tab. Disconnecting the final private mailbox also retires its encrypted key from the active database.

Upgrading the schema preserves existing indexed mailboxes. To convert one intentionally, run `npm run mailbox -- private-review gmail --replace-local-index` (substitute `hotmail` for Outlook.com). This atomically deletes the mailbox's existing indexed text, terms, vectors and jobs from the active database and resets its sync cursor. The worker reimports from the provider once a public key is registered. Existing backups follow their own retention policy. [Storage decision](decisions/0005-zero-access-review-storage.md)

**Attention** contains open tasks, decisions and personal replies identified by the Action Items review. **Uncertain** has its own count and shows messages whose next step or owner is unclear. Select **Add to Attention** to take one on. News, completed requests and optional sales invitations are available in **All mail**. The reader quotes the passage selected by the model and shows a deadline only when that passage contains one.

The private importer assesses redacted text in memory and encrypts the result for your browser. After a classifier upgrade, the next sync revisits the authorized folders and date range. Existing encrypted items remain readable and older rule-based entries appear in **Uncertain** until reassessed. An unavailable model leaves the current private import page available for retry. Indexed self-hosted mail is assessed in the background, newest first, including in dashboard-only mode. The worker saves an encrypted result for each verified redacted message. Changes to the source or classifier policy queue another assessment. Pending mail appears in **All mail** as **Awaiting classification**. An open dashboard checks for completed results. **Refresh** reads the saved assessments. The review window runs from local midnight six days ago through the latest completed minute.

In the candidate, open **Edit labels** on a message to correct its topic or attention status. **Needs action** highlights a missed request. **No action needed** removes a false alert. Choose **Uncertain** when the passage does not support the suggested request or deadline. You can still check the passage. **Use original** clears the override for that field. Choose **Apply labels** to update this tab. The correction leaves the provider, saved review and any approved training example unchanged. [Training consent](action-items-training.md) is separate.

Edit a **Reply draft** and choose **Copy reply** to use it in your mail client. Copying leaves the follow-up open. **Remove from Attention** marks the item as **No action needed** in this review. Choose **Undo** immediately, or find it later in **All mail** and choose **Add to Attention**. Both restore its previous review category. **Mark done** and **Dismiss** move an item to **Reviewed**, where you can reopen it. The **Refresh** button preserves edits to the same source version. Draft edits and label corrections last for the tab session. A source revision, loss of access or a locked review clears them. The browser remembers completed and dismissed decisions across reloads and tab closures. Previously seen open requests carry beyond the seven-day window while their sources remain readable. Clearing site data removes this local history. Indexed installations start a new local history after a review credential rotation.

Choose **Summarize message**, or open **View conversation** and choose **Summarize conversation**. Expand a cited subject to read the original. Each summary runs on demand using the configured model and redacted inputs. Summary text stays in the open reader. [Summary task behavior and dependencies](summary-tasks.md)

## Choose how much history to import

A new connection defaults to 30 UTC calendar days, including today. For example, to start small, these commands import only Gmail Inbox mail received in the past seven days, or prompt for Hotmail folders and import the past 30 days:

```sh
npm run mailbox -- connect gmail --folder INBOX --days 7
npm run mailbox -- connect hotmail --days 30
```

The start date is inclusive. Semality saves it once and continues syncing new arrivals. Unless you set a rolling limit, previously imported messages remain searchable as they age. Folder and history choices apply together. Each mailbox has its own settings.

| After connecting | Command |
|---|---|
| Show the saved Gmail start date | `npm run mailbox -- history gmail` |
| Change the Hotmail start date interactively | `npm run mailbox -- history hotmail --edit` |
| Include Gmail history from January 1, 2020 | `npm run mailbox -- history gmail --since 2020-01-01` |
| Limit the existing Hotmail import to the past seven days | `npm run mailbox -- history hotmail --days 7` |
| Include all Gmail history in the selected folders | `npm run mailbox -- history gmail --all-history` |

An earlier date makes more mail eligible for the next sync. A later date immediately removes older messages, their search entries and their embeddings from Semality. Both operations leave the source mailbox untouched. The `status` command shows the effective date. The `history` command shows the fixed date. REST and MCP search report the earliest eligible date in `coverage[].historyStart`. A query reaching further back reports `history_start_limit`.

Gmail filters the initial list by date. Hotmail may still scan message IDs and received dates across the selected folders to establish its change tracking. It skips older bodies, redaction and embeddings. A busy mailbox can still have many messages within even a short date range.

### Rolling retention

The self-hosted candidate adds an optional **Rolling retention (days)** field in **Integrations → Configure** for each mailbox. Existing mailboxes have no rolling limit. Enter a whole number from 1 to 36,500. Today counts as day one, in UTC. With a seven-day limit on Wednesday, messages from the previous Thursday onward are eligible. A later fixed start still applies. The CLI option `--days 7` continues to set a fixed date.

**Before saving**, check whether you need any of this mailbox's previous reports. Changing retention clears their saved contents and source snapshots and removes mail outside the new window. It also stops app access to that mailbox and invalidates the current report grant. Review the narrower scope before authorizing clients or scheduled reports again. The provider keeps its originals. Clearing a limit allows the next import to retrieve older messages again if the fixed date and selected folders permit them.

At midnight UTC the database excludes expired items from new reads, including while sync is stopped. A saved report becomes unavailable at the first deadline among its checked sources. The watcher starts a cleanup pass each minute independent of provider connectivity. Cleanup removes expired encrypted content, search terms, vectors, jobs, labels and thread assessments. The scheduler keeps occurrence times and states. For a one-time sweep across this installation, run `npm run mailbox -- expire` with the candidate database online. It reports mailbox and removal counts. Investigate `retention_cleanup_failed` in the watcher log and repeat the sweep after correcting the problem.

The browser rechecks saved references and skips persistent card caching for mail with a deadline. Previously delivered copies, offline browser storage, independently approved training examples, audit IDs, database logs and backups have separate lifetimes. A row deletion cannot securely erase physical media. Restrict and encrypt backups, limit their lifetime, and replay deletions and scope changes before reopening a restore. [Restore procedure](applications.md#limits-and-recovery)

## Choose or change synced folders

During sign-in, the terminal lists the available folders or Gmail labels. Enter their numbers separated by commas, type `all` to include current and future eligible folders, or type `none` to connect without importing mail. Pressing Enter at initial setup cancels. Choosing individual folders limits synchronization to those selections. For Hotmail, select each nested folder you want, even if you selected its parent. For Gmail, a message with several selected labels appears once.

To review or change a connected mailbox, run one of these commands. The picker shows your saved selection. Enter the complete new set of numbers, or press Enter to keep the existing selection.

```sh
npm run mailbox -- folders gmail
npm run mailbox -- folders hotmail
```

Use `folders hotmail --list` to print names, IDs and current selections without changing them. For scripts, both `connect` and `folders` accept repeated `--folder ID` options, `--all`, or `--none`. For example, `npm run mailbox -- folders gmail --folder INBOX` replaces the selection with Inbox alone.

Removing a folder immediately removes messages held only by that folder from local retrieval and search, including their vectors. Messages still covered by another selected label remain available. Selecting `none` clears the mailbox's local message cache and pauses imports while keeping the connection. Adding a folder imports its history on the next sync. Run `npm run mailbox -- sync gmail` or `npm run mailbox -- sync hotmail` to start it immediately. These settings leave the source mailbox untouched and existing backups follow their own retention policy.

**Upgrading an existing personal installation.** Stop the application and workers with `npm run mailbox:stop`. Keep the database running, apply `npm run mailbox:migrate`, then start the updated services with `npm run mailbox:run`. Migration 030 removes vectors, pending embedding jobs and automated categories from raw or unverified revisions. Encrypted message payloads and owner labels stay in place. The embedding and classification worker verifies older redacted ciphertext before those revisions rejoin the indexes. Connections made before history limits retain their full history until you set a start date. Connections made before folder selection start with all eligible folders. The first time you narrow a selection, older cached messages without recorded folder membership are removed immediately. Selected mail is restored as history is imported.

## Rotate the provider refresh key

This self-hosted candidate uses `MAILBOX_REFRESH_KEY` in the private `operator.env` for new installs. Existing installs continue to open provider tokens with `OAUTH_STORAGE_KEY` until the first explicit rotation. Keep `OAUTH_STORAGE_KEY` unchanged. It also protects workspace data, folder selection and stable mailbox identities. The search API never needs the refresh key. Offline rotation uses the database directly and works independently of named inference profiles.

1. Stop all dashboard, watcher and worker processes. For the local supervisor use `npm run mailbox:stop`. Keep PostgreSQL running. Apply `npm run mailbox:migrate` and make an [encrypted backup](recovery.md) with the matching current secrets stored separately. Keep third-party supervisors from restarting a worker during the operation.
2. Stage a new random key in a private file. Run the following commands from the checkout in a shell without key or database overrides. The first command refuses to replace an existing staged file.

   ```sh
   node --input-type=module <<'JS'
   import { randomBytes } from "node:crypto";
   import { writeFileSync } from "node:fs";
   writeFileSync(".secrets/mailbox/next-refresh.env",
     "MAILBOX_NEXT_REFRESH_KEY=" + randomBytes(32).toString("hex") + "\n",
     { mode: 0o600, flag: "wx" });
   JS
   npm run mailbox:rotate-refresh-key
   ```

3. A successful run prints the token count. A new installation can rotate before connecting its first mailbox and will report zero tokens. If the command was interrupted, keep the staged file and repeat the rotation command with the same keys. `alreadyActive` confirms that the staged key is already in effect. A wrong key for existing tokens or a damaged token aborts the transaction. Resolve the error before changing settings.
4. After success, use a private editor or secret manager to replace or add the single `MAILBOX_REFRESH_KEY` value in `.secrets/mailbox/operator.env` with the staged value. Update every operator process. Archive the matching keys with the appropriate backup access controls, then retire the staging file. Restart the usual service and check `npm run mailbox -- status` and the next sync for each provider. A stale worker refuses to refresh.

This operation leaves existing browser vaults, content keys and provider permissions intact. If a refresh token was exposed, revoke the provider grant and reconnect the affected mailbox. Older backups still require their own keys. [Restore quarantine](applications.md#limits-and-recovery)

## Run at login on macOS

Install a per-user `launchd` agent that starts the mailbox supervisor at login and restarts it after a nonzero exit:

```sh
npm run mailbox:service -- install
npm run mailbox:service -- status
npm run mailbox:service -- restart
npm run mailbox:service -- uninstall
```

The agent runs `npm run mailbox:run` from this checkout, so the dashboard, sync watcher, workers, collector and the optional dataset publish hook start together. Its output goes to `.secrets/mailbox/service.log`. A clean `npm run mailbox:stop` exits successfully and stays stopped; a crashed required child exits nonzero and `launchd` retries after 10 seconds. PostgreSQL and Docker must be available when it starts. The installer is macOS-only.

## Stop the local mailbox service

From **any terminal** in the project, run `npm run mailbox:stop`. On macOS you can also double-click **Stop Semality.command** in the project folder in Finder. This stops the dashboard, sync watcher, embedding worker and local API together, and confirms when they have exited. PostgreSQL and the local privacy detector keep running. Start the service again with `npm run mailbox:run`. The next sync resumes from its saved checkpoint.

New supervisors listen for stop requests in the owner's private mailbox settings directory. For an older instance, the stop command on macOS or Linux checks the process owner, exact supervisor command and project directory before asking it to exit. Run it on the host that started the service.

The dashboard and standalone Action Items use the same frontend build. Run `npm run build:frontend` to check the build and write it to `dist/frontend/`. The dashboard mounts Action Items within its own page.

For local dashboard development, start the service with `DASHBOARD_LIVE_RELOAD=1 npm run mailbox:run`. CSS changes apply in place. A JavaScript or HTML change reloads the dashboard, including Action Items, and can clear unsaved edits. Start with `npm run mailbox:run` to turn live reload off.

## Recovery and removal

- Run `npm run mailbox -- sync gmail` or `sync hotmail` for an immediate pass. Each account allows one active importer. A stopped worker's lease can take up to 15 minutes to expire.
- A provider-expired sync cursor causes the gateway to clear the affected local index and rebuild from history. Internal message IDs stay stable for that connection. A temporary network or detector outage leaves the last committed page intact.
- An unsupported or oversized message creates an unavailable-item record. The rest of the page can proceed. Coverage reports `messages_unavailable` and omits complete intervals. For a fresh enumeration after resolving such issues, run `npm run mailbox -- rescan gmail --rebuild-local` (or use `hotmail`). This clears that local index before rebuilding. File attachments, images and remote resources are excluded. [PII limits](security.md#personal-mailbox-import)
- When the local embedding model rejects a message for length, Semality splits the sanitized text and combines the chunk vectors, weighted by text length. It caps processing at 256 chunk requests per attempt. For an embedding outage, keyword search remains available. Inspect failed jobs with `npm run mailbox:jobs` and use `npm run mailbox:retry -- <job-id>` after restoring the local model.
- `npm run mailbox -- disconnect hotmail --purge-local` deletes its local normalized content, grants, vectors, saved refresh token, cursor and pending jobs. Substitute `gmail` for that mailbox. An invalid refresh grant or an overprivileged refresh response also purges the local connection. Disconnect does not edit the source mailbox. To withdraw the provider grant itself, remove the app in the provider's account settings. Existing backups and content-free disclosure audits have their own retention lifecycle. [Google connections](https://myaccount.google.com/connections) · [Microsoft app permissions](https://account.live.com/consent/Manage)

## Publisher and administrator setup

Register Semality once per provider and deployment type. Mailbox owners use the provider's consent page. The source checkout ships without live Semality registrations.

For the local CLI, a release publisher can provision its registered public client IDs in `deploy/oauth-public-clients.json` during packaging, or mount that file using the `SEMALITY_PUBLIC_CLIENTS_FILE` environment variable. Its optional `gmail` and `hotmail` fields are strings containing the respective native client IDs. Both consent and refresh use the same registration. Keep client secrets, tokens and endpoints out of this public-ID file. Validate both initial consent and offline refresh with the actual registered app before distributing a release. Google's desktop flow documents an optional client secret. If your registration requires one, supply its matching client ID and secret in the private operator settings. [Google desktop authorization](https://developers.google.com/identity/protocols/oauth2/native-app)

An independent operator can configure provider credentials in `.secrets/mailbox/providers.env`. A nonempty local client ID overrides the published ID for that provider. Keep registrations stable while accounts are connected because grants belong to the issuing client. Private operator settings stay outside version control.

**Gmail**

1. In Google Cloud Console create or choose a personal project. Enable the Gmail API. [Google Gmail quickstart and console links](https://developers.google.com/workspace/gmail/api/quickstart/nodejs)
2. Open Google Auth Platform. Set up Branding and Audience. For an external app in Testing, add your Gmail address under Test users. Select the Gmail read-only scope under Data Access.
3. Under Clients, create a **Desktop app** OAuth client. Copy the client ID to `GMAIL_CLIENT_ID` and its client secret to `GMAIL_CLIENT_SECRET`. The CLI uses its configured callback port. The account dashboard uses a temporary port on `127.0.0.1`. [Google desktop OAuth setup](https://developers.google.com/identity/protocols/oauth2/native-app) · [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)

Google normally expires an external Testing app's refresh token after seven days for this scope. An invalid refresh grant causes Semality to purge the affected local mailbox. Reconnect to import it again. A public hosted deployment needs its own provider-policy and verification review. Google has announced Workspace AI access changes effective February 1, 2027. Review the product's access route before enabling such downstream use. [Token expiration](https://developers.google.com/identity/protocols/oauth2#expiration) · [Provider review](providers.md) · [Google's announced changes](https://developers.google.com/workspace/guides/quota-usage-tiers)

**Hotmail / Outlook.com**

1. In Microsoft Entra **App registrations**, create an application whose supported account types include personal Microsoft accounts. The person registering the app needs permission to create app registrations in an Entra directory. The mailbox you connect can still be your existing Hotmail address.
2. Under Authentication, add the **Mobile and desktop applications** platform. Register `http://localhost:3482/callback` as a redirect URI. This is a public client using authorization code with PKCE.
3. Under API permissions choose Microsoft Graph **delegated** `Mail.Read`. Remove unrelated default permissions for this dedicated app. Copy the **Application (client) ID** to `HOTMAIL_CLIENT_ID`. The sign-in flow requests offline access for sync and uses Microsoft's personal-account authority. [Register an application](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) · [Authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) · [Personal mailbox permissions](https://learn.microsoft.com/en-us/graph/api/message-delta?view=graph-rest-1.0)

## Verification

`npm test` covers OAuth redirects, scopes, token refresh, historical and incremental pages, interruption, redaction failures, coverage gaps and access checks with synthetic data. With Docker and Presidio running, `npm run test:mailbox-native` starts a disposable PostgreSQL instance. It verifies repeat upgrades, mailbox status, and REST/MCP access to redacted mail. An opt-out fixture verifies that raw mail stays out of application reads and model workers and becomes eligible after a redacted reimport. Provider responses and embedding vectors are fixtures. Presidio processes the redacted imports locally. Live acceptance requires completing consent with the two intended accounts and checking known historical messages in the imported scope.

With local Ollama running and `all-minilm:latest` installed, run `npm run test:mailbox-native -- --gmail-tasks` to add the indexed Gmail search pilot. It uses the real model and Presidio with synthetic Gmail and OAuth responses and a disposable database. It requires no Gmail credentials. [Acceptance checks](validation.md#synthetic-gmail-tasks-ingestion-and-search)

Run `npm run test:mailbox-recovery` with the same prerequisites to exercise encrypted backup, isolated restore, deletion replay and crash recovery on the disposable fixture. [Recovery checks and remaining production requirements](validation.md#local-backup-and-crash-recovery)
