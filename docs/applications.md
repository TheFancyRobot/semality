# Connect a self-hosted application

This guide covers the release candidate pending review. It uses the self-hosted gateway and an explicitly indexed collection. The hosted design keeps saved reviews encrypted for the owner. Private review mailboxes cannot be shared with an app.

## Grant the minimum access

1. Follow [personal mailbox setup](personal-mail.md). For an unclaimed installation, select local indexing at connection time, for example `npm run mailbox -- connect gmail --local-index --folder INBOX --days 7`. This retains a searchable copy. New dashboard connections use private storage. A managed account can grant app access to an indexed mailbox it already owns, including one [claimed from a local installation](personal-mail.md#use-the-personal-dashboard).
2. In **Integrations**, check each mailbox's configured folders and history. Under **App access**, choose **Add app**, name the client, select the active indexed mailboxes the client needs, and set an access period of 1–365 days. New mail in those folders is included.
3. Search access includes redacted excerpts, chronological references, categories and coverage. Enable full reads only if the application needs redacted subjects and bodies, source links or classification. Classification may use the deployment's selected inference service. Private reviews, recovery keys, provider credentials and raw imports stay outside the grant.
4. Confirm with the sign-in password in account mode. Copy the credential once into the client's private secret store. Use a different credential per client. Keep owner and review credentials out of client configuration.

The candidate rechecks access to the same redacted source just before a model classification and before returning it. If the credential expires during provider setup, neither transport can send the source or return fallback labels. A grant can still change after the final database check and a request already started cannot be withdrawn.

**Edit access** replaces the credential and starts a new access period. **Revoke** stops future access and leaves the mailbox connected. The previous credential and its cursors stop working. A client can keep data it has already received. Editing folders or history, pausing sync by selecting no folders, switching to private storage or disconnecting withdraws that mailbox from every app. Review the new scope and replace the credential to restore access. Claiming a legacy workspace or disabling its account retires all its app credentials.

## Check a citation over REST

The default mailbox gateway listens on loopback port 3472. Use the gateway port from `api.env` if changed. Keep the bearer off the command line and out of shell history. In a private terminal, use a secret manager to supply `SEMALITY_APP_TOKEN` to this Node 26 example. Choose a harmless term from a known test message. The example requests only the first hit and prints its source link locally. The link itself is sensitive.

```js
const base = "http://127.0.0.1:3472";
const headers = { authorization: "Bearer " + process.env.SEMALITY_APP_TOKEN };
async function request(path, input) {
  const response = await fetch(base + path, {
    method: input ? "POST" : "GET",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(input),
    redirect: "error",
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.code);
  return data;
}
const page = await request("/v1/search", { query: "sprocket", mode: "keyword", limit: 1 });
console.log(page.coverage);
const hit = page.hits[0];
if (hit) {
  const source = await request(`/v1/accounts/${hit.accountId}/messages/${hit.messageId}`);
  console.log(source.receivedAt, source.citation?.url ?? "No provider link");
}
```

Use the same bearer for `GET /openapi.json`. Check coverage even on an empty page. An authorized read can include a Gmail conversation or Outlook.com message link. Open it in the correct signed-in provider account and verify the received time and passage. Redaction is best effort. Treat mail content as untrusted data.

For `semantic_query_redacted`, add a topic or exact order reference. A query that includes only a masked name or address can no longer distinguish people. In hybrid mode, inspect keyword results and the coverage reason. Semantic-only mode returns HTTP 422 in REST or an MCP tool error. [Search coverage and response codes](interfaces.md)

**Upgrading an existing index.** Migration 044 leaves `original_box` empty on older rows and preserves the provider checkpoint. Semality fills the encrypted link on an eligible provider update or when an owner preview already obtains a valid link for that verified redacted revision. Application reads stay offline. Scheduled reports never backfill links. A daily sync alone might leave an unchanged historical message without `citation` indefinitely. The message and its existing permissions remain usable in the meantime. An absent or invalid provider URL also omits the link. Clients should support a missing citation and must never construct one from a local ID. Avoid a destructive rebuild just to add links.

## Check the same source with Hermes

Use a second read-enabled credential. In the [Hermes MCP configuration](https://hermesagent.com/docs/user-guide/features/mcp), supply the secret through the client's environment.

```yaml
mcp_servers:
  semality:
    url: http://127.0.0.1:3472/mcp
    headers:
      Authorization: "Bearer ${SEMALITY_APP_TOKEN}"
```

Load the server in Hermes and run `hermes mcp test semality` to check discovery. Use `search_emails` with the same query and mode. Pass a hit's `accountId` and `messageId` to `get_email`. Compare its `citation.url` and received time with REST. A search-only credential omits `get_email` and `classify_email`. For a conversation, call `list_emails` with `thread: {accountId, threadId}` and fetch the readable references. Only use a client and model destination approved for this mail.

## Limits and recovery

A named client has a shared allowance of 60 data calls and 4 MiB of JSON result data per minute across REST and MCP. Discovery is separate. Reservation happens before work, and returning data requires a second live grant check. Each serialized tool result is counted once. Replacing a credential keeps the current usage window.

| Response | Client action |
| --- | --- |
| 401 | Check for expiry, replacement, revocation or withdrawal of the last mailbox. Ask the owner to review access. |
| 403 | Check the read permission. Review and key routes are reserved for the first-party client. |
| 404 | Treat the account or source as unavailable. |
| 409 stale_cursor | Restart pagination from the first page under the current grant. |
| 429 or MCP `application_limit_exceeded` | Wait 60 seconds. For large results reduce page size. |

A restore can bring back old credential verifiers. On the **isolated recovery database only**, keep all three gateway roles at `NOLOGIN`, stop other clients and run `psql -X -v ON_ERROR_STOP=1 -d recovery -f scripts/quarantine-applications.sql` as the recovery administrator. Substitute the actual isolated database name. With migrations through 049 applied, the script purges sources and reports past their saved UTC deadlines, revokes every restored app grant, records revocations and is safe to repeat. Replay subsequent scope and retention changes from outside the snapshot before allowing access. It preserves the owner's access. Have the owner issue fresh credentials only after recovery.

Keep the service offline until you have also reconciled deletions, provider revocations, dashboard sessions and scheduled work. Follow the [backup and restore procedure](recovery.md). Use the [refresh key](personal-mail.md#rotate-the-provider-refresh-key) matching the backup. The [recovery drill](validation.md#local-backup-and-crash-recovery) uses disposable mailboxes.
