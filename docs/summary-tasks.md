# Message and conversation summaries as tasks

The dashboard runs two read-only operations on demand. **Summarize message** uses the selected email. **View conversation → Summarize conversation** uses that email and up to seven recent messages from its readable thread. Each result selects short passages for updates, outstanding requests, earlier context or unclear details. Expanding a citation fetches the original again. The dialog reports skipped messages, limited history, incomplete imports and clipped inputs.

## What the Tasks product can reuse

| Dependency | Implemented behavior | Implication for Tasks |
| --- | --- | --- |
| Invocation | The owner dashboard accepts `message.summarize` and `thread.summarize` with an account ID and message ID. Both call `runMailboxSummary(tenant, account, message, kind)`. The core `summarize(kind, messages)` accepts redacted messages and returns cited points and a clipping flag. | A future task handler can call the operation directly. The mail subject, a browser selection and an open tab are unnecessary as identifiers. |
| Access and source resolution | The server derives the local review principal from the workspace owner and resolves the anchor and thread in its readable collection. It reads each original through the existing provider adapter, applies current folder and history restrictions, and checks the grant and source snapshot before and after inference. A stale snapshot withholds the result. | A background invocation needs an explicit execution principal. The count scheduler currently checks the owner's grant, which may cover different mail than the review app. |
| Redaction and inference | The worker-side mailbox adapter provides original text in memory. The summary path requires redaction and uses the system chat model when configured, with loopback inference as the deployment default. The selector can emit only a role and a passage index. The application constructs each displayed quote from the redacted source. With deployment defaults, `SUMMARY_MODEL` overrides the summary reader. The configured Action Items reviewer is the default, falling back to the primary reader. | Reuse current inference routing and cancellation. Summary selection runs once with thinking off and a 350-token output cap. It is independent of the dual-reader attention decision. |
| Coverage and evidence | Points carry the message ID, subject, received time and exact redacted quote. The request supplies account scope. Recent context is bounded, fetched sequentially and ordered chronologically. One missing sibling can yield a partial result. An unavailable anchor, redaction failure or invalid citation prevents delivery. | Decide how partial output and retryable failures appear in task history. Source revision and collection scope matter if results can be reopened later. |
| Execution and output | Today a summary returns to the signed-in requester and stays in the dialog. Closing the dialog cancels the request. The existing scheduler computes counts while holding a database transaction. Its run history and signed webhooks carry operational count data. | Long provider/model calls need execution outside that transaction. A durable summary would need an owner-encrypted result, source-linked retention/deletion, a grant check on retrieval and content-free run/audit data. |
| Follow-ups | The reader keeps encrypted message references and dispositions in the browser. Open requests it has seen carry beyond the review window. Each displayed source is read again under its current grant. Private mail uses the owner's key. An indexed-only workspace uses a key derived from the review credential, so rotating that credential starts a new local history. | Browser-local follow-ups provide no unattended trigger or cross-device task state. Copying a reply and viewing a summary leave the follow-up open. |

The implementation entry points are [the summary operation](../src/tasks/summarize.ts), [authorized mailbox input](../src/workspace/summaries.ts), [the existing count runner](../src/workspace/store.ts), and [the storage decision](decisions/0005-zero-access-review-storage.md).

## Decisions for the Tasks discussion

1. What invokes a summary: an owner click, a new message, a changed thread, or a schedule? For a changed thread, should each revision replace the previous summary or create a new result?
2. Who may configure and run a task, which mailbox grant does it use, and who may open the result? How should revocation or narrowing a folder selection affect previous runs?
3. Should results disappear after viewing, remain available across devices, or create follow-ups? For saved results, decide the lifetime and how to handle deletion of one contributing message.
4. What should users see on incomplete imports, changed mail, cancellation and retries? An execution ID and source-version policy will determine deduplication.
5. What should a webhook receive when a summary is ready? A scoped result reference and a delivered copy of the contents have different recipients and retention implications.

## Verification

The browser tests cover closing and reopening a private review, carrying a previously seen request outside the seven-day window, both summary commands, and opening the cited source. The task tests reject an unavailable citation and withhold a result if access changes during generation. A local-model smoke test used fictional mail in which a later confirmation resolved an earlier signature request. Live Outlook.com acceptance remains deferred.
