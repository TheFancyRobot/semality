# Action Items routing and training examples

A superadmin can use **Instance → Inference settings** to run the readers on the system inference provider. The local settings below apply when the deployment supplies inference. [System provider configuration](inference.md)

Personal email-classification labels, the dataset candidate and benchmark split are recorded in [ADR 0007](decisions/0007-personal-email-classification-training.md).

## Understand size notices in Action Items

Select **Partial coverage** in the Action Items header to open **Review coverage**. The dialog counts affected messages in the current window by cause.

- **Semality reached its text or HTML processing limit.** Semality could not prepare the whole message for inference. The body limit is 1,048,576 UTF-16 code units. HTML parsing also has limits of 256 KiB and 20,000 nodes. A larger model context cannot change these limits.
- **The inference provider rejected the request size.** The server rejected the prepared review request. Check the server or gateway’s request-size limit and the context configured for the running model.
- **Older reviews have limited detail.** These records lack a reason. Earlier versions also set this flag when shortening the supporting quote for storage. New private reviews keep up to 320 UTF-16 code units of the quote, and a shortened quote alone leaves the assessment complete.

## Run and configure the temporary classifier

The production default runs Qwen3.5-4B and Gemma 4 E2B on the gateway computer. Both receive the same recipient-triage prompt. It asks who owes the outstanding step and which passage establishes it. Paired examples distinguish sales invitations from requests about existing commitments. The original dual-reader comparison used 184 fictional emails. They must agree on the queue. For agreement on Action Items, the primary reader supplies the action subtype. The dashboard leads with a short requested step, followed by any condition and the original subject. It uses the agreeing reader’s wording and citation together when that reader identifies an additional prerequisite or elective goal. Timing appears only when supported by the cited passage. Optional replies have their own view and count. Each optional vote must cite wording inviting the reader to respond. Links to view a job or manage alerts supply no such evidence. An invitation to respond only if interested goes there when the readers agree, while an expected reply about existing work counts as an open request. Otherwise disagreement goes to Uncertain. A primary Uncertain result determines the queue, so the second attention call is skipped. A message that reaches a processing or request-size limit goes to Uncertain, as does an unreadable verdict. Transport outages remain retryable and do not advance a private import. [Benchmark and limitations](classification.md#testing-higher-recall-and-the-uncertain-view)

For a single-message assessment, each reader receives numbered passages from the full prepared subject and current author’s body, plus Gmail’s Promotions hint when available. Semality removes recognized quoted history, markup and invisible HTML padding. The candidate keeps inline answers separate so a cited passage cannot span another author's words. Redacted imports that previously discarded those answers cannot reconstruct them from saved reviews. A thread that exceeds the model context falls back to its message assessments.

The reader returns a verdict and a supporting passage number. Semality retains promotion evidence from either reader. If neither reader nor Gmail identifies marketing and a passage is available, the last model used gets one additional marketing-only prompt. It must cite a valid passage to identify a primary or secondary offer. The attention votes determine the queue. An approved human label takes precedence. [Model instructions and output schema](../src/attention.ts)

Links to view an upcoming automatic debit or adjust AutoPay preferences are self-service options. A confirmation with only those links belongs in Information. A transfer confirmation that lists a scheduled repayment and encourages on-time payments belongs in Information. An explicit instruction to make a manual payment, including after a failed scheduled debit, can still create a request. A routine billing reminder belongs in Information, including when it gives an amount, a due date, a payment link or an option to enroll in autopay. A failed debit with a request for a replacement payment, or another explicit step the recipient must take, belongs in Action Items. The same distinction applies when several reminders appear in one conversation. The reader verifies the timing against the current request when a passage also lists an original installment date. A canceled shipment can still require a billing update for future deliveries. A callback about an existing account retains any stated exceptions for prior payment or an existing plan.

In the candidate, both readers get short reminders when the message mentions a payment instruction, a routine bill, a personal offer, an unresolved assignment or a sign-in. This uses the same calls and redacted inputs. A request for one unspecified volunteer goes to **Uncertain** without a personal deadline. A request to every recipient or a separate request to confirm something can still belong to the reader. For a short conversation quote, Semality checks the surrounding sentence for the intended assignee. These checks do not send examples for training.

To test the billing, cancellation, callback and assignment cases on the configured local models, run `TEST_LOCAL_ACTION_MODELS=1 node --env-file=.secrets/mailbox/worker.env --test test/attention-model-regressions.test.ts`. The fixtures use fictional email. The standard offline suite also covers context rejections, retryable outages, and deadline validation.

The workspace service checks imported conversations in the background while it is running. A new or changed message invalidates the saved thread assessment. The worker processes one conversation at a time, newest first. Each local reader sees the authorized messages in date order with quoted history removed. The reviewer checks the proposed requests against those messages. Each outstanding request cites the email that first made it. A reminder keeps the original citation, and a later fulfillment or withdrawal removes the request. An optional reply stays outside the Action Items count.

Opening Action Items reads the saved results in batches. A conversation awaiting assessment is visible in All mail and stays out of the active queues until its assessment is ready. The open dashboard checks for updates automatically. If the two readers disagree, or the thread exceeds eight messages or the text budget, the reader shows the individual message assessments and explains the limit. Temporary provider and inference failures are retried. Human labels take precedence. Private mailbox results are encrypted to the review owner's public key before storage. Explicitly indexed local mailboxes use the existing local content key.

Each conversation appears in one active queue. Required requests take priority over unclear work, then optional replies. Attention counts open obligations. During per-message fallback, copies with the same complete reviewed subject and body (apart from whitespace) count once in their mailbox conversation. The earliest actionable copy carries the request. Different transaction details keep requests separate, and both messages remain available in the timeline. The comparison fingerprint is saved inside the encrypted review when the classifier runs. Older reviews without a fingerprint keep their individual counts until reassessed. All mail and Reviewed remain available for history. The reader keeps previews, drafts, training labels and completion tied to their source email. Each read checks the current grant and source versions before returning a saved result.

Install a local Ollama release supporting both families (tested with 0.40.19). Set `OLLAMA_NO_CLOUD=1` on the model server and use locally installed weights. Start Ollama and install the model tags with `ollama pull qwen3.5:4b` and `ollama pull gemma4:e2b`. To reproduce the benchmark quantizations, download the [Qwen Q4_K_M](https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/tree/e87f176479d0855a907a41277aca2f8ee7a09523) and [Google E2B QAT Q4_0](https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/tree/675cff42a74c774d6cb76f76d8eacb49b48c9b93) text GGUFs, use a Modelfile containing `FROM /absolute/path/to/file.gguf` for each, then run `ollama create TAG -f Modelfile`. Set the following variables consistently in the API and mailbox worker environments (`.secrets/mailbox/api.env` and `worker.env` for the personal installation).

| Variable | Default | Purpose |
| --- | --- | --- |
| `ACTION_ITEMS_MODEL` | `qwen3.5:4b` | Primary reader tag |
| `ACTION_ITEMS_REVIEWER_MODEL` | `gemma4:e2b` | Second reader tag. Set an empty value for single-model operation. |
| `ACTION_ITEMS_URL` | `http://127.0.0.1:11434/v1/chat/completions` | Loopback Ollama endpoint for both readers. Single-message assessment uses its matching `/api/chat` route. |
| `ACTION_ITEMS_BATCH_SIZE` | `12` | Indexed worker only. Number of emails to schedule together (1–32). |

The local Ollama adapter requests a 16,384-token context and retries the same message at 32,768 tokens if Ollama rejects its size.

Restart the API and worker after changes. The next private sync detects the policy, model or endpoint change and reconciles saved reviews. For an indexed mailbox, a background worker stores each assessment encrypted and queues existing redacted messages when the policy changes. Opening Action Items reads the saved results. The candidate rechecks legacy indexed assessments when the source includes a quoted reply, an assignment to a group or a topic covered by the new instructions.

### Isolated Ollama deployment

Use [compose.inference.yaml](../compose.inference.yaml) to run Ollama on an internal Docker network and publish only the authenticated inference proxy. In `.secrets/mailbox/inference.env` with mode `0600`, configure `SEMALITY_OLLAMA_IMAGE` (the approved image tag or digest), `SEMALITY_OLLAMA_MODELS` (the host model directory), `INFERENCE_PROXY_TOKEN` (32 random bytes in lowercase hex), and `INFERENCE_PROXY_MODELS` (comma-separated local model names). Include the active classification, summary, report and embedding models. Set `INFERENCE_PROXY_ORIGIN=http://127.0.0.1:55252`, or set `INFERENCE_PROXY_PORT` and use the matching origin. Point any existing explicit `ACTION_ITEMS_URL`, `CLASSIFIER_URL` or `EMBEDDING_URL` at that origin with the original operation path.

Start the isolated deployment with `docker compose --env-file .secrets/mailbox/inference.env -f compose.inference.yaml up -d`. The supervisor loads this file for the Semality processes and skips its legacy native launcher while the proxy origin is configured. Stop the old runtime before using the same port and confirm there is no separately reachable backend. The model directory is relative to the Docker host and is mounted read-only. Install and update models as an operator before starting the isolated runtime. On macOS, measure Linux-container memory and inference performance before moving an existing native workload. `SEMALITY_OLLAMA_CONTEXT_LENGTH` sets the runtime's default context, and `SEMALITY_OLLAMA_MAX_LOADED_MODELS` caps the number of resident models.

On the Semality Mac, the `com.semality.inference-vm` LaunchAgent starts the dedicated Colima profile with `/Volumes/Ext/sem-vm` as its home. Keep `/Volumes/Ext` mounted. Use the `colima-semality-inference` Docker context to inspect this deployment.

```sh
docker --context colima-semality-inference compose \
  --project-name semality-inference --env-file .secrets/mailbox/inference.env \
  -f compose.inference.yaml ps
```

The model store lives on the VM data disk and the only shared Mac directory contains the proxy script. When updating the proxy, install the updated `scripts/inference-proxy.mjs` in `/Volumes/Ext/Semality/isolated-ollama/deploy` and recreate the `inference-proxy` service in the dedicated context. Lima's override permits loopback forwarding for ports 55252 and 55253 and disables automatic forwarding for the other guest ports. Port 55253 is reserved for staging. [Lima port forwarding](https://lima-vm.io/docs/config/port/)

For a native installation, the personal supervisor defaults to `OLLAMA_MAX_LOADED_MODELS=1` and `OLLAMA_NUM_PARALLEL=1`. Set both to `1` in `.secrets/mailbox/action-items-runtime.env` to apply that limit even if the shell supplies different settings. Restart the supervisor to apply it. Qwen and Gemma then take turns using memory. The second opinion can take longer when the weights have to reload. Run benchmark commands one at a time against the same local server.

The indexed worker groups ready requests for the same model and prompt. Each request contains one email, and each worker sends one inference call at a time. Each result is saved as soon as its required passes finish. Larger groups reduce model switches during a backlog and can increase the wait for the first result. The worker starts immediately with however many emails are available. A group size of 1 processes one email through every pass before taking the next. Changing the group size takes effect when the worker restarts and preserves completed classifications.


The Action Items calls use temperature `0`, `reasoning_effort=none` and a 2,048-token output limit. To compare thinking on the same fixtures, set `ATTENTION_EVAL_REASONING=low` for the `eval:attention` command. That switch applies only to the evaluator. If the model exhausts the output limit before supplying a readable verdict, the message goes to Uncertain.

A four-message local comparison used a cold sales pitch, a blocked reservation, a subscription problem with an upsell, and unclear ownership. With the 2,048-token cap, Qwen produced four readable verdicts with thinking disabled and exhausted the cap on all four with low reasoning. Gemma produced four readable verdicts in each mode. Low reasoning corrected its sales-pitch label, raising its score from two to three correct. Both Gemma modes treated the unassigned task as actionable. This small diagnostic used fictional messages and preceded the final prompt edit for casual questions.

With the revised prompt, the pair routed 48 of 50 obligations to Action Items and two to Uncertain on the 96-message fictional comparison. Of the 46 informational messages, one entered Action Items, three went to Uncertain and 42 went to Information. The previous pair had 47 obligations in Action Items, three in Uncertain and two false alerts. These cases informed prompt revisions. On the separate 16-message marketing regression set, the dashboard filter improved from four of ten offers to ten of ten, with zero false positives among six nonmarketing examples. All 16 reached their expected queue, including a paid order that needed an address and also contained an offer. Reproduce the latter run with `node --env-file=.secrets/mailbox/api.env scripts/evaluate-marketing.ts`.

### Single-model test, 1 December 2026

Gemma 4 E2B ran locally as the only reader, including any marketing follow-up. Both modes used the same application prompt, 96 fictional triage emails, and 16 marketing fixtures. The cap was 2,048 output tokens, with temperature zero, 4,096 tokens of context, and a schema-constrained response. No recipient mailbox was accessed.

| Gemma mode | Genuine obligations in Action Items (of 50) | Obligations filed as Information | False alerts (of 46) | Median output tokens | Median seconds per triage call | Correct marketing-fixture queues (of 16) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Reasoning off | 50 | 0 | 4 | 31 | 0.34 | 16 |
| Reasoning on | 48 | 2 | 4 | 533 | 4.63 | 14 |

Both modes cited a valid passage on all 96 messages, recognized all 10 marketing offers and left all six nonoffers out of the Marketing filter. A message can be tagged Marketing and still be routed to the wrong attention queue. With a schema supplied in the prompt and an 8,192-token cap, Gemma with reasoning found 49 obligations and raised three false alerts. The response format matters when comparing runs.

Qwen3.5-4B reasoning was stopped after 63 attempts at an 8,192-token cap using the model author's general-thinking sampling settings. Median usage was 2,906 tokens and 45.8 seconds per attempt. One attempt exhausted the cap. The interrupted run has no full-set accuracy score. The larger-context runs used one resident model and one request at a time. [Qwen sampling settings](https://huggingface.co/Qwen/Qwen3.5-4B#best-practices)

## Choose the dataset scope

The Microsoft 365 work and school pilot excludes connected work mail from both collection modes. Do not submit work mail as an independently sourced example.

| Deployment | Eligible connected messages | Who can use the examples and resulting model |
| --- | --- | --- |
| Personal on the owner’s computer | That owner's authorized Gmail and Outlook.com messages | Only that owner, for their personalized Action Items classifier |
| Shared OSS deployment | Authorized Outlook.com messages, plus independently sourced examples | The operator collecting approved examples for the shared classifier |

**Personal setup.** Set the following in both the dashboard environment and the loopback reference collector environment. Use a separate SQLite file, bearer token and storage key for this person. Keep the collector on the owner's trusted machine. The owner holds the local collector key. Do not use a hosted shared dashboard for this setup.

```dotenv
TRAINING_MODE=personal
TRAINING_PERSONAL_TENANT_ID=<OWNER_TENANT_ID for this one-owner workspace>
```

**Shared setup.** Set `TRAINING_MODE=shared` or omit it. The operator configures its destination as described below. Users must opt in separately for this purpose. A purpose change or recipient change invalidates the previous consent. The reference collector binds each database to one scope and rejects reuse across owners or between personal and shared modes, including on export. Personal delivery checks the local collector's dataset identity before sending example text.

## Contribute during normal use

Sharing is off by default. An operator configures a collector, then each workspace owner separately enables **Workspace settings → Training examples → Allow me to contribute training examples**. An enabled owner can:

- Open an eligible message in Action Items, choose **Label for training** and choose an email type and an attention label. Confirm or change the suggested type when one is available. Choose **Review training text** to edit the proposed text. For private reviews, the browser offers the subject and decrypted saved passage. For indexed mail it can offer the available body. Text is capped at 7,000 characters.
- Choose **Contribute an independent example** in Workspace settings for material the owner authored or is otherwise authorized to use within the chosen training scope. Enter the text, choose its label and attest to permission. This form starts empty.
- Choose **Approve and send example** to send that exact text and label to the displayed recipient. The receipt identifies the submission for removal. Turning sharing off blocks subsequent sends, including a previously opened form. Changing the collector URL requires fresh consent.

Loading mail, correcting a classification and running a sync do not submit examples. The gateway stores consent metadata. The collector is a separate readable destination for an expressly approved contribution, with its own retention and access controls. The request omits email addresses from headers, provider identifiers, links to the originals, credentials and model outputs. Any identifying details the owner leaves in the text are part of the contribution.

In personal mode Gmail data stays within one owner’s collection. The resulting model, adapters and examples must stay exclusive to that owner. In shared mode Gmail API material is ineligible. Google's Limited Use policy restricts training on Workspace API data to the specific user's personalized model. The shared contribution UI excludes Gmail messages and the server checks the provider and current grant for mailbox submissions. Operators handling Outlook data must also honor the applicable consent, retention and deletion terms. [Google Workspace policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy#limited-use) · [Microsoft API terms](https://learn.microsoft.com/en-us/legal/microsoft-apis/terms-of-use)

## Configure a collector

Set `TRAINING_COLLECTOR_URL` and `TRAINING_COLLECTOR_TOKEN` in the **dashboard** process environment. The personal supervisor also loads `.secrets/mailbox/providers.env` for the dashboard. Omitting the URL disables the feature. Use HTTPS for a remote collector or HTTP on loopback for development. New examples contain the editable `input`, an `emailType` category, the existing attention label, a `priority`, an `action`, a namespaced `labels` array such as `["category:promotion","priority:low","action:archive"]`, and for mailbox examples an opaque conversation key used only to keep a thread on one side of the benchmark split. Specific AI can use `input` as the email and `labels` as its multi-label classification target; attention is retained separately for Semality routing. The reference collector accepts older rows without the new labels; revisit those emails through **Update labels** before including them in a complete training export. The export omits incomplete examples and reports how many still need labels. Owner-approved mailbox submissions use the stable per-message receipt as the collector key and can replace older rows, including contributions predating receipt tracking. Custom collectors must support the `x-semality-replace: true` header for mailbox submissions. The collector receives a bearer token, an `X-Semality-Dataset` scope and an `Idempotency-Key`. The shared scope is the literal `shared`. A personal collector must authenticate a HEAD request to the same path and return the matching `X-Semality-Dataset: personal:<tenant>` header. The POST also verifies the scope. Return 2xx only after durable acceptance, honor duplicate keys, and reject reuse of a key with different content unless the explicit replace header is present. Redirects are disabled; uncertain delivery is retried only on user action.

When an owner updates labels for an existing receipt, the dashboard sends the new labels with `x-semality-replace: true` and `x-semality-preserve-input: true`. It omits `input`. The collector must keep the approved text attached to that receipt and reject the update if the example has been deleted.

The included Node reference collector binds to loopback. Place the following in a mode-0600 `.secrets/mailbox/training-collector.env` to have `npm run mailbox:run` start it. Generate each secret independently, for example with `openssl rand -hex 32`. Configure the dashboard URL as `http://127.0.0.1:3489/examples` and give the dashboard only the matching bearer token. An operator hosting the collector remotely should terminate HTTPS at a reverse proxy and keep request bodies and authorization headers out of access logs.

```dotenv
TRAINING_DB=/absolute/private/path/approved-examples.sqlite
TRAINING_COLLECTOR_PORT=3489
TRAINING_COLLECTOR_TOKEN=<random token shared with dashboard>
TRAINING_STORAGE_KEY=<separate 64-character hex key held by collector operator>
```

The reference collector stores AES-256-GCM ciphertext in SQLite. Keep its key separate from backups, publish a retention period and deletion contact, and expire exports and backups under that policy. The operator can export approved rows to a new private plaintext JSONL file or remove a row by its receipt.

```sh
node --env-file=.secrets/mailbox/training-collector.env scripts/training-collector.ts export /private/path/approved.jsonl
node --env-file=.secrets/mailbox/training-collector.env scripts/training-collector.ts delete RECEIPT_UUID
```

## Optional publish hook

The collector can run an operator-supplied command after a new or relabeled example, after a receipt deletion, and once at startup. The checked-in collector does not bundle a dataset implementation; a private publisher stays outside the product source so the application does not depend on local tooling.

```dotenv
TRAINING_PUBLISH_COMMAND=node .dataset/publish-cli.ts
TRAINING_PUBLISH_DELAY_MS=5000
TRAINING_PUBLISH_RETRY_MS=60000
TRAINING_PUBLISH_AUTO=true
```

The command inherits the collector environment. `TRAINING_PUBLISH_REASON` is `change`, `start` or `delete`. On macOS, `npm run mailbox:service -- install` keeps the collector and this hook running at login. A deletion also sets `TRAINING_PUBLISH_ALLOW_EMPTY=1` and runs strictly: if the command fails, the delete command exits nonzero. Writes are debounced, and a failure retries after `TRAINING_PUBLISH_RETRY_MS` without blocking the collector. Set `TRAINING_PUBLISH_AUTO=false` to run the command only for explicit deletion or manual invocation. The local instance keeps its publisher in the gitignored `.dataset/` folder.

Any publisher must preserve the approval, scope and deletion rules above: send only individually approved examples, keep personal Gmail examples exclusive to their owner, refuse a public destination, and honor the collector's retention policy. A normal dataset publish does not rewrite the destination's history; deletion and retention terms must be handled by the destination's own policy.

## Replace the dual readers

Use the approved text as input and the namespaced category, priority and action labels as the multi-label classification target in Specific AI. The existing attention choice is retained separately for Semality routing. Specific describes a prompt-and-labeled-data workflow. The export is Semality's portable interchange format. Check the import mapping in the operator's Specific workspace before uploading. For a personal Gmail dataset, use an exclusive personal project and verify that the processor’s terms, human access, retention and training controls preserve the user-specific purpose before sending any examples. A shared or vendor-wide training job is ineligible. The app does not upload examples to Specific or start a paid training run. [Specific AI platform](https://specific.ai/platform/)

Gather examples across all three queues, including correctly classified mail, missed obligations, promotional language and ambiguous ownership. Keep near-duplicate messages and related conversations together when splitting data. Reserve reviewed real examples before training. Score the SLM and the deployed pair on that same untouched split, recording genuine obligations in each queue, false alerts, review volume, latency and how often the cited passage supports the label. Replace the pair after the owner accepts the measured tradeoff and the SLM has a verified evidence path. A label-only SLM still needs a way to cite the message before it can replace the review shown in the dashboard.

### Reviewing a message before labeling

The signed-in owner sees the original subject, From header and a read-only message preview in the reader and labeling form. Semality resolves the selected message against the provider on demand. It checks the workspace review grant, current folder selection and history cutoff. The original stays in memory. HTML previews preserve message structure and supported inline styles. Remote images display their alternative text where available, and **Open original** opens the provider's rendering.

The training payload contains the editable text, category, attention choice, priority and action. In All mail, the Marketing filter uses provider or classifier evidence until the owner explicitly labels the message. Saving a mailbox example applies the owner’s attention choice to routing and their category choice to filtering. Private reviews store those choices in a separate envelope encrypted for the owner. Explicitly indexed accounts encrypt the choices under their existing content key. Preview headers, HTML and links are display-only. After the collector confirms delivery, **Contributed**, **Update labels** and **View receipt** appear for that message and destination, including after reload. The workspace stores the receipt and opaque identifiers. This records a past contribution even if the collector subsequently deletes the example. Earlier submissions did not retain a message-to-receipt association; the stable per-message collector key lets an owner relabel those older rows by opening and approving the updated example.
