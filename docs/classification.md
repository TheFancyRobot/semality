# Email categories and search filters

Semality can assign multiple categories to each locally stored message. Categories are descriptive metadata for the consuming application. The service does not turn a query into a financial task, decide which messages are receipts, calculate totals, or apply implicit category preferences.

Search supports explicit category filters alongside keyword, semantic, and hybrid retrieval. All supplied category labels must match. Omit the filter or pass an empty array to search across all categories, including messages with no assignment. An empty label list is a completed classification. Category coverage is partial when some searchable messages lack a classification result. Tenant, collection, account, and date restrictions apply to every search. Applications can use categories and message reads to implement their own workflows.

## Run classification locally

1. For an existing mailbox database, run `npm run mailbox:migrate`.
2. Set `CLASSIFIER_MODEL` in the worker environment to a locally installed chat model that supports JSON Schema output. The default is `gemma2:2b` at `http://127.0.0.1:11434/v1/chat/completions`. Set `CLASSIFIER_URL` for another OpenAI-compatible endpoint. Hosted inference can be configured separately; see [inference provider setup](inference.md).
3. Run `npm run mailbox:classify -- batch 25` to classify up to 25 due messages and exit. The regular `mailbox:run` service drains classification and embedding queues. `npm run mailbox:classify -- status` shows queue progress.

Automatic mode applies matching regex rules and asks the configured model for additional labels. If model inference is unavailable, it falls back to regex. Transient failures back off. In the candidate, a failed or expired fifth attempt needs `npm run mailbox:classify -- retry` once its delay has elapsed. A worker cannot overwrite a result after its lease expires. Disabling an owner cancels live work and returns the interrupted attempt. After re-enabling the owner, classification can resume at the original due time. Classification does not grant collection membership or provider access.

In the candidate, the worker rechecks authorization, redaction, revision and lease before handing mail to the HTTP client. This covers the local endpoint, configured system provider and signed cloud requests. If the check fails, the worker withholds both the model request and the fallback labels. A changed source or model returns the reserved attempt when the job is still current. An operational failure during the check counts toward the five-attempt limit. [Model request checks](security.md#candidate-checks-before-model-requests)

## Configure methods and rules

Set `CLASSIFIER_MODE` for both API and worker processes:

| Mode | Behavior |
|---|---|
| `auto` | Combine configured regex matches with the model; fall back to regex if model inference is unavailable. |
| `regex` | Use built-in and configured rules without a model. |
| `llm` | Use only labels supported by the model's cited message text. |

An omitted request method or explicit `auto` follows the deployment setting. A conflicting explicit method returns `403 classification_method_forbidden`. The worker checks the setting before claiming a job. Changing the setting updates the classification version; run the bounded `reprocess` command to refresh prior automatic assignments.

Regex rules live in the file selected by `CLASSIFIER_REGEX_FILE`. A rule specifies a known category label, one or more selected fields, and an RE2 pattern. Sender and recipient rules run in memory during import. Subject and body rules run against the configured message projection. Patterns are case-sensitive by default and can use inline flags such as `(?i)`. Address values are not persisted; the encrypted projection stores the rule version and matching rule IDs.

## Extend or correct the taxonomy

The starter vocabulary includes common mail types such as orders, payments, refunds, bills, shipping, promotions, newsletters, appointments, travel, subscriptions, security, development, healthcare, and correspondence. A deployment can add labels with `CLASSIFIER_TAXONOMY_FILE`, a JSON object mapping lowercase slugs to short descriptions, for example:

```json
{"warranty":"A product warranty claim or coverage decision."}
```

After changing the model, prompt, rules, or vocabulary, restart the worker and run `npm run mailbox:classify -- reprocess` to queue outdated automatic assignments. Use `CLASSIFIER_REPROCESS_DAYS=90` to limit reprocessing to a rolling 90-day window, `0` to skip historical reprocessing, or leave it unset for all stored mail. Owner corrections are preserved during reprocessing.

`invoice` identifies the message that issues or delivers the original invoice for specific goods or services. It also carries `bill`. An overdue reminder can carry `bill` on its own. Set `categories` to `["invoice"]` when searching for original invoices.

Correct one message with `npm run mailbox:classify -- correct ACCOUNT_UUID MESSAGE_UUID label-a label-b`. Use `--none` to clear all labels. A changed source revision invalidates the previous assignment and starts fresh.

## Evaluate classification

Action Items uses a dedicated loopback Ollama model to determine whether the recipient owes a task, decision or reply. The topic classifier described above runs independently. Unclear ownership goes to **Uncertain**. The model selects a numbered source passage and the application displays that original text. The model’s free-form explanation is discarded.

Run `npm run eval:attention -- qwen2.5:7b llama3.1:8b` to compare installed models using the production prompt, source limits and evidence validation. Run `npm run eval:attention -- --production` to evaluate the configured local readers together, with the deployed decision rules. Each candidate sees the same 91 synthetic emails, including older examples, development cases, a reserved comparison set and a separate confirmation set. The report counts false Attention alerts, missed obligations and three-way classification accuracy. The selection metric is macro-F1 on the reserved set, with fewer false Attention alerts breaking a tie. The synthetic results describe these fixtures only.

The initial 30 November 2026 comparison selected Qwen 2.5 7B from four locally available candidates. The 24 comparison messages included eight actual obligations, eight informational messages and eight with unclear ownership. The final 12 confirmation messages used new scenarios.

| Local Ollama model | Correct queue / 24 | Macro-F1 | False Attention alerts | Missed obligations | Confirmation correct / 12 |
| --- | ---: | ---: | ---: | ---: | ---: |
| qwen2.5:7b | 19 | 0.787 | 0 | 3 | 8 |
| qwen2.5:14b | 15 | 0.533 | 0 | 1 | 9 |
| llama3.1:8b | 11 | 0.347 | 8 | 0 | 6 |
| gemma2:2b | 11 | 0.417 | 9 | 1 | 7 |

Qwen 7B sent two real obligations to Uncertain and one to informational mail on the comparison set. It identified six of eight unclear assignments. Qwen 14B identified seven real obligations but treated every unclear assignment in that set as informational.

### Compact models used for email triage

Parallel Search surfaced three firsthand comparisons relevant to the Action Items decision.

- Bhoomika Choudhury published the emails, gold labels and predictions for 96 fictional messages. Untuned Qwen3.5-4B scored 94.8% across four labels, fine-tuned Qwen3.5-4B scored 97.9%, and local Gemma 3 4B scored 76.0%. The author ran Qwen through Tinker. Both Qwen variants marked one important message skippable. [Evaluation and datasets](https://github.com/BhoomikaC15/inbox-triage/tree/91e75dde56fbae3ee62faa28efb6b25db3336c56)
- Zineb Bendhiba tried multiple sizes on an M2 Pro and preferred Gemma 3 4B for Gmail. In her examples it distinguished a task performed elsewhere from an email that needed a reply. Qwen3.5-2B missed a real assignment. These are qualitative observations. [Gmail trial](https://zinebbendhiba.com/posts/i-tested-local-llms-to-triage-my-gmail-here-s-what-worked/)
- Specific AI publishes a BERT classifier trained on about 15,000 examples. Its labels include an owed response, urgent mail, promotions, personal mail and FYI. It returns a whole-message classification. Semality also requires an exact source passage and a separate verdict for unclear responsibility. [Model card and checkpoint](https://huggingface.co/specific-AI/email-agent-triage/tree/26dfb379325dd109ee9cc785a32a5565fb017385)

To run the independent check, download the pinned public dataset and pass its path and installed model name to the evaluator. Inference runs on loopback. The command leaves the public fixture outside the project.

```sh
curl -fL https://raw.githubusercontent.com/BhoomikaC15/inbox-triage/91e75dde56fbae3ee62faa28efb6b25db3336c56/test.jsonl -o /tmp/inbox-triage-test.jsonl
npm run eval:attention -- --inbox-triage /tmp/inbox-triage-test.jsonl qwen2.5:7b
```

For this check, deadline and needs-reply map to Action Items (50 messages). Optional-interest and skippable map to informational (46 messages). An Uncertain verdict counts as a missed obligation for an actionable email and as a routing error for an informational email. The authors' four-label scores and Semality's queue counts answer different questions. The independent set has no unclear-ownership label. Only the Semality fixtures exercise that outcome as a correct answer.

### Local results and deployment decision

The first compact-model comparison retained **Qwen 2.5 7B**. On an M2 Max, it won the existing three-way selection metric against five compact Hugging Face checkpoints on the same Ollama runtime (0.40.19). Qwen3.5-4B was the best compact candidate. Both made zero false alerts on the selection split. The evaluation ran the production prompt on loopback at temperature zero with a 600-token output limit. Thinking was disabled for direct structured responses. Every candidate supplied a valid passage index on every selection and confirmation case. The score measures queue placement. A valid passage index alone does not establish that the quote explains the decision.

| Model and local quantization | Correct / 24 | Macro-F1 | False alerts | Missed obligations | Confirmation / 12 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Qwen 2.5 7B (installed baseline) | 21 | .878 | 0 | 1 | 9 |
| [Qwen3.5-4B Q4_K_M](https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/tree/e87f176479d0855a907a41277aca2f8ee7a09523) | 20 | .836 | 0 | 1 | 12 |
| [Gemma 3 4B IT QAT Q4_0](https://huggingface.co/unsloth/gemma-3-4b-it-qat-GGUF/tree/165f274ab15d1c7c8fa8ba7336e64666f4d4151c) | 19 | .793 | 3 | 1 | 9 |
| [Gemma 4 E2B IT QAT Q4_0](https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/tree/675cff42a74c774d6cb76f76d8eacb49b48c9b93) | 17 | .685 | 3 | 0 | 11 |
| [Qwen3.5-2B Q4_K_M](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/tree/f6d5376be1edb4d416d56da11e5397a961aca8ae) | 12 | .409 | 2 | 3 | 6 |
| [Qwen3.5-0.8B Q4_K_M](https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/tree/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0) | 8 | .167 | 16 | 0 | 4 |

The independent 96-email check showed the cost of that choice. Qwen3.5-4B found ten more obligations and raised five more false alerts than 7B on the same runtime. The distilled BERT used the model card's sender, subject and body format and its highest-scoring label. URGENT and NEEDS_RESPONSE counted as actionable. Its five labels do not provide an Uncertain verdict or a source citation.

| Model and runtime | Correct queue / 96 | Found / 50 obligations | False alerts / 46 informational |
| --- | ---: | ---: | ---: |
| Qwen 2.5 7B on installed Ollama 0.24.0 | 70 | 27 | 2 |
| Qwen 2.5 7B on evaluation Ollama 0.40.19 | 71 | 27 | 1 |
| Qwen3.5-4B on evaluation Ollama 0.40.19 | 77 | 37 | 6 |
| Specific AI BERT (109M), local Transformers | 62 | 25 | 9 |

The installed Ollama 0.24.0 and the evaluation runner can produce different answers from the same weights. With the explicit non-thinking chat template on 0.24.0, Qwen3.5-4B scored 20/24 with two false alerts and no missed obligations. The deployed 7B had scored 19/24 with zero false alerts and three misses. That comparison used the installed dashboard runner as its deployment baseline. A separate live-runtime check with fictional mail routed a Cyber Week lab offer and political newsletter to information, a design decision to Action Items and an unassigned signature to Uncertain. These runs used no personal mailbox content.

### Testing higher recall and the Uncertain view

The `--recall` evaluation prompt treats indirect questions, existing commitments and consequences that apply to the recipient as possible obligations. It asks for a cited next step and reserves Uncertain for plausible work whose owner, applicability or status is unclear. Each model receives the same subject and body, with the original passage limits and evidence checks. The `--agreement` option compares the first model with each later model. Both must agree on the queue for a message to enter Action Items or Information. Every disagreement goes to Uncertain. Two different actionable subtypes still agree on Action Items.

The comparison uses the same 96 public fictional emails and 88 Semality fixtures as the previous run. Google publishes two compact Gemma 4 models, E2B and E4B. The next size is 12B. The E4B run used Google's four-bit instruction-tuned checkpoint, verified before import. [Google's model overview](https://ai.google.dev/gemma/docs/core) · [Pinned E4B weights](https://huggingface.co/google/gemma-4-E4B-it-qat-q4_0-gguf/tree/4b4a2c1d584be7264f87aac328a1bc739ce81b6c)

To reproduce on the same loopback Ollama 0.40.19 runner with the three imported models, set `ATTENTION_EVAL_URL` to its chat completions endpoint. The following commands exercise the candidate routing only in the evaluator.

```sh
npm run eval:attention -- --recall --agreement --inbox-triage /tmp/inbox-triage-test.jsonl hf-qwen35:4b hf-gemma4:e2b hf-gemma4:e4b
npm run eval:attention -- --recall --agreement hf-qwen35:4b hf-gemma4:e2b hf-gemma4:e4b
```

**Where the 96 public messages landed.** The first three numeric columns partition the 50 genuine obligations. The last two show how much of the 46 informational messages a user would still have to review.

| Routing policy | Obligations in Action Items | Obligations in Uncertain | Obligations in Information | Informational in Action Items | Informational in Uncertain |
| --- | ---: | ---: | ---: | ---: | ---: |
| Previous 7B dashboard | 27 | 6 | 17 | 2 | 1 |
| Original Qwen3.5-4B | 37 | 4 | 9 | 6 | 0 |
| Recall Qwen3.5-4B | 49 | 0 | 1 | 6 | 0 |
| Recall Gemma 4 E2B | 48 | 1 | 1 | 3 | 0 |
| Recall Gemma 4 E4B | 47 | 0 | 3 | 1 | 0 |
| Qwen3.5-4B, agreement between original and recall prompts | 37 | 12 | 1 | 3 | 6 |
| Recall Qwen3.5-4B + Gemma 4 E2B | 47 | 3 | 0 | 2 | 5 |
| Recall Qwen3.5-4B + Gemma 4 E4B | 47 | 2 | 1 | 1 | 5 |

**Candidate for a trial on new data:** Qwen3.5-4B with Gemma 4 E2B. This pair surfaced all 50 obligations across both views and sent eight total messages to Uncertain. Its two false alerts in Action Items were an abandoned-cart promotion and a registration circular for a student group. The E4B pair reduced the false alerts to one but filed a genuine conversational question under Information. The public fixture has already informed model comparisons and is entirely fictional. These counts do not estimate accuracy on a personal inbox.

On the 88 Semality fixtures, the E2B pair placed all 32 genuine obligations in Action Items. Of 24 deliberately unclear assignments, 19 went to Uncertain and five to Action Items. Of 32 informational messages, 16 went to Information, 11 to Uncertain and five to Action Items. Across the three individual model runs Qwen produced one assessment without a valid cited verdict on the confirmation split, which the existing fallback routed to Uncertain. All 288 individual assessments on the public set had a cited verdict. The subsequent release adopted the E2B pair as a configurable interim classifier. [Current configuration and SLM replacement plan](action-items-training.md)

### Topic classification tests

Run `npm run eval:categories -- --regex` to evaluate regex rules offline, `--llm` for the model alone, or omit the flag to exercise the configured mode. The synthetic judgments cover different email types, ambiguous examples, and an instruction embedded in a message. They are regression fixtures, not estimates of real-mail accuracy. Database integration tests cover category filtering, abstention, retries, revision changes, corrections, and collection isolation.

For the self-hosted candidate, add `--coverage` to use [47 fully judged messages](../test/fixtures/category-coverage.ts). For example, run `npm run eval:categories -- --coverage --regex` and `npm run eval:categories -- --coverage` with an unmodified taxonomy and no extra rules. The report includes the effective method and version, counts for each built-in label, precision, recall, macro F1, empty predictions and exact matches. Exact means that the entire set of built-in labels agreed. A correct empty set counts as both an abstention and an exact match. The report identifies misses by case number and label. It omits subject lines and bodies.

The candidate recognizes flight updates when the flight number is already masked and account notices when a password change is partly masked. The rules require the surrounding travel or security wording. A placeholder on its own supplies no category. The classifier never needs the removed value.

A first message can start a conversation without a reply prefix. The candidate recognizes questions such as “Shall I book the room?” A model quote that contains only a password change, test result or prescription update is insufficient evidence of a conversation. A personal question alongside the update can support the label.

The candidate checks conditions on the event in the source, including text immediately outside a model quote. A return and a credit can be confirmed in one sentence. An “if” before both events can make the credit conditional even when the model quotes only the credit. A payment with no extra fee counts as paid. A zero-value receipt does not, even when the quoted confirmation omits the amount. A separate positive payment in the same message still counts. An order can already be confirmed even when shipment is still in the future. A refund subject to inspection remains unconfirmed. A numbered overdue reminder can indicate a bill without establishing that the original invoice was sent. Automated results using the previous rules can be reprocessed as described above. Rules 15 exclude explicit duplicate notices in the subject or body when deciding whether a message delivers the original invoice. An unpaid copy with a stated balance still qualifies as a bill. An offer to supply a copy on request leaves the original eligible, including a separate line such as “Duplicate invoice available on request.” The [development measurements](validation.md#topic-coverage) separate the corrected reference label from the rule change. These cases informed the rules. Agree per-label thresholds and use fresh judgments for release acceptance.
