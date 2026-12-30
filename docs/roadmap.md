# Product plan and implementation status

Action Items currently uses two local models as a bridge to a task-specific SLM. Personal and shared training collections have separate recipients and purposes. Both require owner opt-in and per-example approval. [Configuration and SLM replacement milestone](action-items-training.md)

## Product and first market

Semality is an open-source, self-hostable gateway that gives applications and LLM clients scoped, auditable access to email. Owners connect Gmail or personal Outlook.com/Hotmail and decide which accounts and collections each application can read. Applications use REST or MCP to search, categorize and retrieve permitted mail. They can turn that evidence into summaries, tasks or reply drafts. The gateway keeps retrieval general so several products and workflows can use the same connection.

**The first customer to test is an individual knowledge worker who coordinates commitments by email.** Start with people who control a supported inbox, such as independent professionals working with clients. Their job is to find what needs a reply or decision and prepare the next step in the inbox they already use. Shared support queues, sales routing and bespoke developer integrations have different buyers and requirements. Defer those markets and record how often work or school Microsoft 365 eligibility prevents enrollment.

**Customer promise.** “Find what needs your attention in the mail you choose. Check the source, review the suggested next step, and send replies in your own inbox.” Semality requests read-only mailbox permissions. An approved model can see selected message text. Redaction is best-effort, and revocation controls future access through the gateway.

**MVP decision.** “Does this make the user's morning easier?” Keep a customer-facing feature in the first release when it helps someone identify what matters, understand it or prepare a response with less effort. The **Action Items** queue is the first required experience in the personal reference application. A morning briefing is one way to present it. The same gateway also supports on-demand questions, individual message and thread summaries, and other applications.

## Delivery sequence

### 1. First public self-hosted release

| Required for the MVP | What a reviewer should see |
|---|---|
| Read-only access and PII-aware ingestion | Connect Gmail or personal Outlook.com with read-only consent and choose the mail an app can access. Revoke its grant independently. Redact before the first durable content write and indexing by default. A required detector failure blocks the affected operation. The reference app requires redacted inputs. The gateway has no provider permission to send or delete. |
| Triage and categorization | Apply the 15 existing default categories without setup. Identify which messages ask the owner for a decision, reply or task. Group informational mail, surface uncertainty and allow quick corrections. Each default and the separate attention judgment must meet precision and recall thresholds set before release evaluation. File-based custom categories remain available to advanced users. |
| Message and thread summaries | Explain what a message means, what changed across the readable part of a long thread, and what the person needs to do. Show the passage behind each material request or deadline. Flag ambiguous ownership, conflicting dates and incomplete coverage. |
| Action Items queue | Opening the local reference app beside the existing inbox shows a short, prioritized list without a search prompt. Include unresolved requests, show the reviewed accounts and time window, and distinguish a genuinely quiet morning from an incomplete import. Scheduled delivery is optional. |
| Drafts for human review | From an item, prepare editable reply text or an action the user can copy. The person verifies the source, recipient and wording, then acts in their usual mail client. Approval inside Semality produces no external write. |
| Fast time to value | Show the first useful partial view while history imports. Start with a suggested Inbox scope the owner confirms. Measure the full onboarding experience and returning-user latency. The proposed first-use target is five minutes from consent on a documented setup. |
| Basic evaluation and monitoring | From the first pilot build, measure category and attention accuracy, unsupported summaries or deadlines, time to value, latency, sync freshness and failures. Keep measurements content-free. Use corrections to build synthetic regression cases for the defaults. |

**Before publication**, exercise both live providers, tenant and collection isolation, per-app grant issuance and revocation during generation, rolling expiry, key rotation, TLS beyond loopback, and encrypted storage and backup recovery with deletion replay. Cover terms, vectors and first-party saved work. Complete the provider-use and retention review and publish operating limits. Semality uses the [Apache License 2.0](../LICENSE). [Application architecture](architecture.md#applications-on-the-gateway) · [Model-input policy](security.md#model-inputs-for-the-first-public-release) · [Operating limits](operations.md) · [Release evidence](validation.md#delivery-order)

**Outside the MVP** are provider sends and deletes, CRM writes, a full inbox replacement, deep personalization or long-term assistant memory, voice, autonomous handling, cross-app workflows involving Slack, Jira or Notion, and a heavy custom-category editor. Review an addition when pilot evidence shows which morning task it would improve.

#### Design references for the Action Items queue

- **Scanning the queue.** Superhuman Mail’s Important tab uses compact rows with aligned dates. Use that density for the small set of requests that need the owner, with the reviewed time window and sync coverage visible above the list. [Superhuman inbox on Mobbin](https://mobbin.com/screens/d7d9663a-1abb-4685-802e-60a49db3c99e?utm_source=codex&utm_medium=ai-assistant&utm_source_platform=mcp)
- **Checking the source.** Intercom keeps a selected conversation highlighted next to its reading pane. Keep the same place in the daily queue while the owner checks the passage behind a request or deadline. [Intercom reading pane on Mobbin](https://mobbin.com/screens/b1a806f1-b212-45a8-b525-fea3fa01b961?utm_source=codex&utm_medium=ai-assistant&utm_source_platform=mcp)
- **Reviewing a reply.** Front labels a personal draft and shows its recipient, subject and editable text together. Give the owner a labeled reply draft and a **Copy reply** action. They review the wording and send from their mail client. [Front personal draft on Mobbin](https://mobbin.com/screens/0d2a8ff4-826f-4046-80a0-a218550db62a?utm_source=codex&utm_medium=ai-assistant&utm_source_platform=mcp)

### 1a. Microsoft 365 work and school mail

**Candidate under review.** A knowledge worker with an Exchange Online mailbox should be able to review a request and open the original in Outlook on the web without mixing work and personal permissions. This is a separate self-hosted pilot with its own acceptance run. The personal Outlook.com test remains open. [Connection design](architecture.md#planned-microsoft-365-work-and-school-connection) · [Operator setup](personal-mail.md#microsoft-365-work-or-school-setup) · [Tests and remaining gates](validation.md#microsoft-365-work-mail-pilot)

| Step | Acceptance criteria |
|---|---|
| Register one organization | The operator registers a single-tenant Web app, verifies the exact HTTPS callback and configures its directory ID, client ID and secret privately. The organization approves the chosen deployment, inference destination, retention and consent policy. |
| Connect the owner | The Outlook setup asks for Personal or Work or school and routes the choice to the matching registration. Consent requests delegated read-only mail and ongoing access. A denied, stale or mismatched attempt creates no connection. A changed registration cannot reuse a saved refresh token. |
| Review selected mail | Start with the localized Inbox. Verify folder selection, limited history, background refresh, moves, removals and recovery after an interrupted delta page. Require explicit review access and confirm that only the owner can unlock the saved review and open its work original. |
| Withdraw access | Exercise grant withdrawal, organizational revocation, disconnect, deletion and reconnect. Confirm personal mail still works and existing tasks, webhooks, organization members, external apps and training collections receive no work mail. |
| Qualify the pilot | Run the above on an approved build with a real consenting owner under the organization's sign-in policies. Record content-free outcomes, time to first useful review, sync freshness, failures and recovery. Require maintainer review before release. |

The pilot covers owner-authorized work mailboxes in one configured directory on the global Microsoft cloud. Shared mailboxes, other clouds, cross-directory enrollment, app-only access, sending, provider writes and work-mail indexing require separate decisions.

### 1b. Multiple mailboxes and desktop Gmail recovery

**Candidate under review.** The owner can add multiple Gmail or Outlook accounts, identify them by name, and choose folders, history and Action Items access for each one. Outlook uses one setup form with personal and work or school options. An installation with a Google desktop registration can reconnect Gmail on the computer running Semality.

- **Tested in isolation.** Upgrade with existing data, add a second account, reject duplicate consent, sync, rename, pause, restrict or disconnect one mailbox, and verify the other. Check desktop Gmail through an HTTPS dashboard and an encrypted review. [Validation record](validation.md#managed-browser-onboarding)
- **Pending.** Review and merge the candidate, upgrade the installation and confirm live read-only consent, refresh, import and a cited Action Item with the mailbox owner. Qualify distinct live accounts on each provider before release.

### 2. Inbox integrations and paid pilot

The local owner dashboard also provides the surrounding workspace for the personal pilot. Owners manage mailbox scope, their profile, scheduled count tasks, and signed outbound webhooks. The overview links to Action Items. The sidebar and workspace navigation draw on Vapi and Devin, and the delivery history draws on Hashnode’s webhook settings. [Vapi workspace](https://mobbin.com/screens/c8d89b3e-009b-49ee-91e7-05b07712fef5) · [Devin navigation](https://mobbin.com/screens/8326f7ed-4e69-4aa6-afd8-cc82e04b60c4) · [Hashnode webhook history](https://mobbin.com/screens/168e320b-3c66-467c-a88f-16ce90cb6959)

Put the most-used workflow one click away with a thin browser extension or mail add-on. Choose the first panel by where eligible pilots work and by the permissions the host requires. Both providers keep the local reference application. Expand opt-in co-triage as owners see repeated correct decisions. Consider richer personal rules or a standalone desktop client only when repeated feedback identifies a problem the existing inbox integration cannot solve.

Test a specific paid offer. The open-source edition includes the gateway and reference application. The proposed per-person subscription adds managed setup, reliable availability, backup, recovery and support for the same workflows. Compare assisted and unassisted mornings for time spent, messages opened and important requests missed. Measure repeat use and commitments at a stated per-person price and billing interval. If users get little value or decline the offer, investigate missed requests, noise, setup burden or price before expanding. [Pilot decision criteria](validation.md#workflow-evaluation-and-pilot-measures)

### 3. Paid hosted service

Use zero-access storage for saved summaries and tasks. Mailbox processing occurs in memory and the browser decrypts saved work. The original remains in Gmail or Outlook.com. [Accepted storage decision](decisions/0005-zero-access-review-storage.md)

Open a managed pilot after the demand test and hosted safeguards. Require provider approvals, tenant-specific inference consent, tested cross-tenant isolation, quotas, managed keys, audited staff access, and deletion and recovery across backups. Name incident owners and agree the SOC 2 examination scope. Review actual paid conversion, renewal and cost to serve before expanding availability. Hosting can proceed independently of a desktop client. [Hosted operating controls](hosted-assurance.md)

## Current implementation status

**The self-hosted candidate is under review.** The [validation record](validation.md#delivery-order) separates local exercises from release evidence. Four questions still determine whether to publish.

1. **Can both providers be connected and kept in sync?** Repeat the [live protocol](validation.md#two-real-mailboxes) with owner consent, including folder changes, removals and reconnects. The [move and replay tests](validation.md#moves-and-checkpoint-replay) use simulated accounts.
2. **Can owners trust the queue?** Agree [quality criteria](validation.md#checking-release-criteria) before judging new mail. Measure missed requests, false alerts and unsupported deadlines alongside time to the first useful result. The [development results](validation.md#self-hosted-candidate-measurements) include mistakes.
3. **Can an operator recover safely?** Verify [storage, backup and deletion replay](recovery.md) on the intended deployment with its actual keys. Confirm isolation, off-host recovery, retention, remote TLS and performance limits there.
4. **Is distribution approved?** Complete the [provider and data-use review](providers.md#data-inventory-for-review), verify the installation from the reviewed revision and obtain maintainer approval.

The [personal pilot](validation.md#workflow-evaluation-and-pilot-measures) will inform the first inbox integration and paid offer.

| Area | Status |
|---|---|
| Effect, PostgreSQL, REST, MCP, scoped access, and local synthetic demo | Implemented in the local foundation. |
| Gmail and personal Outlook.com/Hotmail OAuth, historical import, and ongoing sync | The [managed browser candidate](validation.md#managed-browser-onboarding) checks registration, consent and localized Inbox selection with simulated providers. Live Gmail sync and search have been exercised, and a three-message Inbox sample verified the new listing. The personal Outlook.com run is deferred until the owner can complete Microsoft Entra MFA and register the application. Provider approvals and the remaining live scenarios are open. [Live mailbox evidence](validation.md#two-real-mailboxes) |
| Microsoft 365 work and school mail | The [single-directory candidate](#1a-microsoft-365-work-and-school-mail) passed synthetic authorization, encrypted review, folder delta, access withdrawal and revocation tests. Organization policy, live sign-in, mailbox behavior and release approval remain open. |
| Keyword, semantic, hybrid search, message reads, and generic email classification | The candidate includes [development measurements across all 15 categories](validation.md#topic-coverage). An [offline check](validation.md#checking-release-criteria) compares complete case lists with agreed criteria. Release thresholds, fresh evaluation data and real-account behavior still need validation. |
| Default-on, explicitly optional PII redaction | Connection setup and mailbox status show the configured import policy. Native tests verify that raw mail stays out of application reads and inference, then becomes eligible after a redacted reimport. Signed-in owners can use explicit keyword search for raw imports. |
| Application-neutral search | Local keyword search uses caller-supplied terms, including exact addresses present in an authorized projection. A [controlled comparison](validation.md#search-after-name-masking) showed that masking can make name-only queries identical. The candidate skips those embeddings and explains how to narrow the search. Category filters are explicit. Upgrades remove legacy purchase indexes and preserve general embedding work across repeat runs. |
| Application grants | The [self-hosted candidate](applications.md) adds expiring app grants, independent rotation and revocation, shared REST/MCP limits and cited redacted reads. Verified on synthetic mail with Hermes, REST and the MCP SDK. Live provider citation checks and maintainer approval remain open. |
| Owner dashboard | Overview, Action Items, mailbox integrations, custom count tasks, signed webhooks, profile and workspace settings run locally. The personal profile uses the existing mailbox database. The separate fictional studio uses temporary storage and a local webhook receiver. [Operating guide](personal-mail.md#use-the-personal-dashboard) |
| Persistent deployment safeguards, live provider acceptance, recovery drills, key rotation, and release evidence | The candidate passed local encrypted restore, deletion replay, crash recovery, [rolling retention](personal-mail.md#rolling-retention), restored app revocation and [refresh-key rotation](personal-mail.md#rotate-the-provider-refresh-key) on synthetic data. Other deployment keys, production recovery and both live providers still need release evidence. |
| Message and conversation summaries | The candidate retains inline answers, checks cited requests and flags some omitted dates. Three [local runs](validation.md#summary-quality) each found 47 of 47 requests and 24 of 24 current deadlines on 58 development examples. Earlier runs varied. Some updates and ambiguities were missed, and one canceled ride triggered a warning. Independent release evaluation remains open. |
| Personal reference application and subsequent inbox panel | New connections use private review storage. In Action Items, the browser unlocks encrypted review content and shows requests with links to the originals at the provider. Existing self-hosted indexes can be converted explicitly. The candidate adds local topic and attention corrections, including a way to flag an unsupported request or deadline. Draft edits and corrections last for the tab session. Encrypted browser-local follow-ups survive reopening. Message and conversation summary tasks run on demand with cited, redacted passages. Scheduled summary runs, cross-device state and pilot quality measurements are open. [Tasks discovery](summary-tasks.md) The inbox panel follows the personal pilot. [Open Action Items](personal-mail.md#open-action-items) |
| Model inputs under a redaction opt-out | Semantic queries require local PII analysis and secret masking before embedding. Classification and document embedding require a redacted source. Migration 030 retires derivatives of raw and unverified revisions. The candidate redacts report instructions and tests synthetic secret removal. The [candidate measurements](validation.md#self-hosted-candidate-measurements) cover twelve privacy cases, a forced embedding retry and a local draft. More diverse inputs and deployment-specific storage verification remain open. [Model-input policy](security.md#model-inputs-for-the-first-public-release) |
| Paid hosted service | Planned after the personal pilot and hosted readiness review. |

### Earlier baseline

On 30 November 2026, type checking, 70 automated tests, four Chromium workflows, and the native mailbox and recovery drills passed locally. The native run used PostgreSQL 16, pgvector, a local Presidio analyzer and simulated provider accounts. The installed personal dashboard also passed owner sign-in, Gmail configuration display and sign-out in Chromium. Earlier live Gmail testing exercised read-only grant refresh and historical search through REST and MCP. Live Outlook.com acceptance is deferred. The local Ollama search evaluation reproduced its synthetic baseline. [Search baseline](validation.md#synthetic-search-baseline) · [Listing evidence](validation.md#workflow-evaluation-and-pilot-measures) · [Recovery drill evidence](validation.md#local-backup-and-crash-recovery)
