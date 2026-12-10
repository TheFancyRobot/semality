# ADR 0005 · Zero-access storage for saved email reviews

**Accepted · 30 November 2026**

## Context

Semality needs to run tasks against a connected Gmail or Outlook.com mailbox while the owner is away. The owner should be able to open the dashboard in an ordinary browser. The existing local search gateway can decrypt imported messages with its service key and can query their keyword and semantic indexes. Hosting that design would let the operator read stored mail. Requiring an always-online device owned by the user would make scheduled tasks harder to use.

## Decision

Keep original messages and attachments at the mailbox provider. Process authorized mail in memory. Before the first durable write of review content, encrypt each saved summary or task for the owner's public key. This includes the subject, extracted text and link to the original. Keep plaintext bodies, excerpts, search terms and embeddings out of the hosted database, queues, logs and backups.

The browser creates the key pair. It protects the private key with a locally entered secret before uploading it. Opening the dashboard unlocks the key in the browser. Selecting a review item displays its decrypted contents. **Open original** opens the provider's copy. A service administrator or a database restore can recover only ciphertext for stored review content. Account identifiers, synchronization progress and other necessary operational metadata remain visible.

## Consequences

This is zero-access encryption of **stored review content**. The worker can read mail during authorized processing. While a mailbox grant is valid, it can fetch the original again. The design relies on a trusted browser client. Losing the unlock secret and every means of recovering it makes saved reviews unreadable. Account access alone cannot recover them. [Proton's explanation of zero-access storage](https://proton.me/security/zero-access-encryption)

This decision supersedes the hosted review storage and indexing portions of [ADR 0002](0002-local-email-index.md) and [ADR 0003](0003-encryption-at-rest.md). Their historical search design remains available to explicitly indexed self-hosted mailboxes. Existing copies and backups retain their original protection until the owner retires them under the applicable retention policy.
