# Interim local agreement and opt-in training examples

Accepted, 30 November 2026.

Action Items uses configurable local Qwen3.5-4B and Gemma 4 E2B readers as a temporary classifier. Disagreement goes to Uncertain. The replacement target is a small task-specific model evaluated against the pair on held-out, human-labeled real examples.

A workspace owner can opt in to send individual, reviewed examples to a collector chosen by the operator. Each send requires approval of the actual text, email type and attention label. The original mailbox and encrypted stored reviews remain governed by ADR 0005. The separate training recipient can read only the explicitly contributed material. Shared-model contributions exclude Gmail API data. An owner may instead configure personal mode on their own computer, with a dedicated encrypted collector bound to their workspace. Authorized Gmail examples and the resulting personal model stay exclusive to that owner. Changing purpose requires a separate dataset and fresh opt-in.

**Amendment · 10 December 2026.** Local readers are the deployment default. A superadmin can select one system-wide inference provider for all workspaces. Action Items uses its chat model and, when configured, its second reader for the agreement check. The selected destination receives authorized, redacted inputs. This selection grants no training permissions. [System inference settings](../inference.md)

[Configuration, consent, collector contract and replacement criteria](../action-items-training.md) · [Personal email-classification training data](0007-personal-email-classification-training.md) · [Zero-access storage decision](0005-zero-access-review-storage.md)
