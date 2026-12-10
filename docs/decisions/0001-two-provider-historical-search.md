# ADR 0001 · Validate historical search with Gmail and personal Outlook.com

**Accepted · 29 November 2026**

## Context

One provider could demonstrate connectivity while hiding dependencies on its folder model, cursor semantics or thread identifiers. A useful gateway must also answer questions about correspondence that existed before a customer installed it. A single-provider demo and a second adapter interface would leave both claims untested.

## Decision

Require operator-controlled Gmail and personal Outlook.com/Hotmail mailboxes containing synthetic historical correspondence for v1 validation. Both contribute results to the same authenticated search request. Use delegated read-only provider access and one internal message model, search contract and authorization implementation across REST and MCP. Expose coverage separately for each authorized account.

Personal Outlook.com was chosen over generic IMAP for this milestone because delegated Graph access provides a provider-enforced read-only permission and tests per-folder synchronization. Work or school Microsoft 365 and IMAP remain outside the initial scope. [Graph Mail.Read](https://learn.microsoft.com/en-us/graph/permissions-reference#mailread) · [Graph delta synchronization](https://learn.microsoft.com/en-us/graph/delta-query-messages)

## Consequences

The team can develop the first vertical slice with one adapter, then must repeat the same evidence-producing tests with the other. Provider restrictions can reduce coverage. They cannot silently reduce the acceptance criterion. If Gmail cannot support the required historical workflow, bring the evidence back to the product owner for a scope decision. [Provider feasibility](../providers.md) · [Release tests](../validation.md)
