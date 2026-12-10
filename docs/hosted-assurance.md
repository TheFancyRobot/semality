# SOC 2 readiness for the paid SaaS

**Established requirement:** the paid service must be able to undergo an independent SOC 2 examination. The examination covers a described system operated by the service organization. The open-source gateway supplies controls that the operator can configure, test and demonstrate. [AICPA system description criteria](https://www.aicpa-cima.com/resources/download/get-description-criteria-for-your-organizations-soc-2-r-report)

**Recommended target:** a Type 2 report, which examines control design and operating effectiveness over a specified period. Start scoping with Security and Confidentiality because the service holds delegated credentials and processes private correspondence and derivatives. Evaluate Availability, Processing Integrity and Privacy against actual customer commitments. Management and the CPA firm should confirm the criteria in force, scope and reporting period before the evidence period begins. The report type, categories beyond Security, and delivery date are proposals pending that review. [AICPA Trust Services Criteria](https://www.aicpa-cima.com/resources/download/2017-trust-services-criteria-with-revised-points-of-focus-2022) · [Illustrative Type 2 report](https://www.aicpa-cima.com/resources/download/illustrative-soc-2-r-report-with-description-and-assertion)

## System boundary and responsibilities

The hosted review service processes authorized mail in memory and stores summaries and tasks encrypted for the user. Include browser release integrity, recipient enrollment, operational metadata, provider refresh credentials and retained backups in the assurance boundary. Staff recovery applies to service availability. The owner holds the secret for decrypting private reviews. [Accepted key-custody decision](decisions/0005-zero-access-review-storage.md)

Describe the production REST and MCP endpoints, connector and inference workers, PostgreSQL and indexes, key management, backups, telemetry, support access, and the release pipeline that can change them. Document what each cloud or inference supplier can access, the controls Semality relies on, and the responsibilities customers retain for grants and downstream clients. Record how customer-managed inference changes that boundary.

| Control area | Gateway foundation | Hosted owner and evidence |
|---|---|---|
| Access and confidentiality | Enforce tenant/collection grants on both transports, redact before persistence, restrict database access to searchable vectors and lexemes, and enforce disclosure policies by destination, record disclosures and support revocation. | Security owner enforces workforce MFA, approves time-limited support access, reviews privileges and removes departing staff. Retain approvals, access reviews, identity-provider events and revocation test results. |
| Change management | Version policies and migrations; tie CI security tests and release artifacts to a reviewed commit. | Engineering owner links approved changes to production deployments and records emergency changes, reviews and rollbacks. |
| Operations and incident response | Expose content-free health, failure and security events; support key rotation and credential revocation. | Operations owner monitors alert delivery, triages incidents and vulnerabilities, and tracks remediation. Retain alert exercises, tickets, timestamps and follow-up reviews. |
| Recovery and retention | Support encrypted backups, isolated restore, deletion replay and purge of derived indexes. | Operations owner tests restore against documented recovery objectives and verifies deleted data stays inaccessible. Retain drill results, exceptions and remediation records. |
| Governance and suppliers | Maintain the data flow and inventory of components, processing destinations and permissions. | Management owns service commitments, risk assessment, security policies, personnel training, supplier reviews and oversight. Record control owner, cadence or trigger, evidence location, exceptions and corrective action. |

## Evidence acceptance

An auditor's sample should be traceable from an authorized production action to its observed outcome. For example, a support engineer's temporary grant should link the approved request, identity, scope, expiry, access events and revocation. Send evidence to a restricted destination where the application cannot edit prior records. Define retention with the auditor and provider-policy reviewer. Store minimal identifiers and timestamps; exclude message bodies, subjects, addresses, queries, embeddings and credentials. Keep production evidence private and publish only synthetic examples in the repository.

Before hosted launch, name the responsible people, document the system boundary and commitments, and test evidence collection. During the agreed observation period, retain evidence of actual operation and exceptions. Describe assurance to customers using the issued report's system, period, scope and findings.
