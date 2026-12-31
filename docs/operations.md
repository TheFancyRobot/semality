# Self-hosted operating limits

This is the candidate under review. Use synthetic mail until the owner has an approved provider route and a retention decision for the intended use. The [validation record](validation.md) distinguishes earlier live Gmail observations from the current fixture runs. Personal Outlook.com still needs live acceptance. No hosted availability, capacity or compliance claim follows from these results.

## Choose the installation

Use [personal setup](personal-mail.md) on a trusted host with encrypted storage. The clean installation used Node 26.13.1, Docker Desktop and PostgreSQL 16 with pgvector. The gateway and dashboard default to loopback. Test the actual HTTPS origin, certificate, proxy and passkey relying party before allowing remote access. The [local TLS drill](validation.md#https-dashboard-candidate) used a disposable trust root.

New connections use **private review**. Only the browser with the review key can open the saved review text. Opening a source can contact the provider. **Local indexing** is an explicit self-hosted choice. It enables offline REST and MCP retrieval and gives the running gateway access to stored projections. A mailbox with only private reviews cannot be shared with a named application. [Storage decision](decisions/0005-zero-access-review-storage.md) · [Application setup](applications.md)

| Boundary | Candidate behavior | Operator action |
| --- | --- | --- |
| Connections | Migrations 054 and 055 support multiple named [Gmail and Outlook connections](personal-mail.md#connect-from-the-account-dashboard) and keep disconnected tasks from switching accounts. Work or school mail stays private and requires the configured Microsoft 365 directory. Live qualification is pending. | Verify the selected folders, history and storage mode before starting an import. Check **Custom tasks** for any **Choose a mailbox** prompts. |
| Import | Gmail pacing defaults to 5,400 units/minute per sync, with a configured minimum of 120. Graph inventory stops beyond 512 folders or 2,048 pages. | Check provider quotas separately. Investigate incomplete coverage before treating an empty result as definitive. |
| Message text | Local redaction accepts at most 1 MiB per subject or body. Unsupported and oversized messages can leave gaps. Attachment contents are outside this profile. | Inspect gap counts and read the original if needed. Keep redaction enabled. |
| Applications | Grants last 1–365 days. The two transports share 60 data calls and 4 MiB of serialized result data per minute **per named client**. Search and list return 25 rows by default, up to 100. | Use smaller pages on a byte limit. Restart pagination after a stale cursor. Editing the grant preserves the current budget. [Response codes](applications.md#limits-and-recovery) |
| Models | Long inputs rejected by the embedding model can trigger up to 256 additional part requests. Search stores one vector per indexed message. The interactive summary checks up to eight messages including the anchor. | Verify model identity and coverage. Check the cited passage before acting on an inferred request or deadline. |
| Scheduled reports | Up to 20 report tasks per workspace, with up to three attempts and an eight-minute limit per attempt. | Monitor the [report worker](personal-mail.md#run-the-report-worker). Distinguish partial reports from complete results. |
| Retention | No rolling limit by default. An optional 1–36,500 UTC days starts on the received date. A fixed history start can narrow it further. | Check [what gets cleared](personal-mail.md#rolling-retention) before applying a change. A received-date limit cannot implement a deadline based on when a derivative was created. |

## Before taking traffic

1. Verify the volume, WAL, snapshots, logs, model destination and backup key custody against the [data inventory](providers.md#data-inventory-for-review). Choose retention for each copy. Require a separate approval for external processing.
2. Back up before upgrading. Rehearse [isolated recovery](recovery.md) with the matching keys, an independent record of deletions and current grants. A restored copy must remain offline until revoked access and removed data have been reconciled.
3. Run `npm run --silent mailbox:health`. Check missing, paused and incomplete mailboxes as well as failures. Set `MAILBOX_MAX_SYNC_AGE_SECONDS` to the installation's agreed freshness limit. A healthy collector cannot establish which mail the provider omitted. [Health fields](personal-mail.md#check-deployment-health)
4. Use [the acceptance scenarios](validation.md#required-scenarios) before changing the audience or workload. The [10,000-message import](validation.md#interrupted-imports) measured two synthetic tenants with replayed inputs. The [queue timing and quality results](validation.md#self-hosted-candidate-measurements) are development measurements. The five-minute first-use target and release thresholds still need an agreed setup and a fresh evaluation.
