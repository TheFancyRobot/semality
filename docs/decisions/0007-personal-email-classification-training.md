# ADR 0007 · Personal email-classification training data

**Accepted · 1 December 2026**

## Context

Semality's owner plans to build a small language model with Specific AI for email classification. In the near term, the training examples will come only from the owner's own mailbox and will be reviewed on the owner's machine before export. Specific AI accepts JSON, JSONL or CSV examples, lets the owner define the labels and prompt, and supports examples with more than one label.

The existing training form collects an email category and Semality's attention-routing label. That does not capture the priority and recommended action needed by the future classifier. Some examples have already been contributed with only the older fields.

## Decision

- The model task is **multi-label email classification**. A message can have one label for each of three dimensions: category, priority and recommended action.
- Category uses the choices in `src/review/email-types.js`, which retain Semality's existing email types and include the seed dataset's category values verbatim. Priority uses `urgent`, `high`, `medium` or `low`. Action uses `reply`, `forward`, `archive`, `flag`, `mark_read` or `ignore`.
- Export labels with dimension prefixes so they cannot be confused: `category:promotion`, `priority:low`, `action:archive`. Retain category, priority and action as separate fields in the export for inspection and import mapping.
- Keep Semality's existing attention label (`attention`, `uncertain` or `information`) as routing metadata. It is not one of the three Specific AI classification targets.
- The owner reviews each mailbox example and its labels. Updating an already contributed example preserves the previously submitted text and replaces its labels after explicit approval. Examples without all three target labels are omitted from the training export until relabeled.
- Use a dedicated, reviewed benchmark from the owner's own email. Keep messages from the same thread and near-duplicates together when separating training and benchmark examples. If Specific AI's dedicated benchmark is not supplied, its demo describes a 90/10 training/evaluation split; that fallback is not the preferred benchmark for judging inbox performance.
- Personal examples and the resulting model remain exclusive to the owner. Prepare and review examples on the owner's machine, export the complete JSONL dataset, and use it in the owner's Specific AI classification project.

## Dataset candidate and open decision

[Email Triage Action Seed](https://huggingface.co/datasets/weijianzhg/email-triage-action-seed) is the leading public starting-point candidate. Its card describes 3,905 synthetic examples with category, priority and action labels, published under Apache 2.0. The contribution form includes the seed's category values verbatim while preserving Semality's existing choices. Where labels overlap in meaning (for example, `personal` and `correspondence`, or `finance` and the more specific receipt/bill types), use the seed label for seed examples and apply the existing Semality choices consistently to personal examples. The seed examples should not replace reviewed examples from the owner's inbox. The owner has not yet confirmed that this dataset will be included in the final Specific AI training set.

The Enron corpus is not the default base because its maintainer calls out privacy concerns and the public dataset page does not specify a license. The Avocado Research Email Collection is not an open-download substitute; it is distributed through LDC under a separate agreement. These are comparison findings, not a prohibition on future use.

## Consequences

The submission forms and reference collector need the three classification fields, namespaced labels, and a supported way to replace an earlier mailbox contribution. Exports must exclude incomplete legacy rows and report how many still need labels. Specific AI receives an owner-selected export; Semality does not automatically start a training run or upload the dataset to Specific AI.

This record supplements [ADR 0006 · Interim routing and training consent](0006-interim-action-items-and-training-consent.md). Mailbox access, per-example approval, storage and collector scope remain governed by ADR 0005 and ADR 0006.
