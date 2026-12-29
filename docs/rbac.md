# Dashboard roles and permissions

The dashboard uses role-based access control (RBAC) in account mode (`DASHBOARD_MODE=accounts`). Each user has one account role and can hold a different membership role in each organization. For example, a user who joins an organization as a `member` can still change their own password and personal billing contact. Only an `owner` or `admin` of that organization can see or change its shared billing contact.

## Who can do what

| Scope | Role | What it allows |
| --- | --- | --- |
| Own account and personal tenant | `admin` | Manage the sign-in password, recovery kit and personal billing contact. Every user has these capabilities, including a superadmin. |
| Deployment | `superadmin` | Open **Administration**, issue or revoke account invitations, enable or disable eligible accounts, create organizations, set feature flags and configure the system inference provider and select a deployment inference profile. |
| One organization | `member` | View shared task counts and coverage, authorize or revoke use of their own mailbox for a shared task, and leave the organization. |
| One organization | `admin` | All member capabilities, plus manage shared billing, invite existing accounts, revoke invitations, remove ordinary members, and manage shared workflows, webhooks and delivery retries. |
| One organization | `owner` | All organization admin capabilities, plus rename the organization, assign membership roles and remove admins or other owners. At least one active owner must remain. |

A superadmin creating an organization nominates an active account as its first owner. Only that account joins automatically. The same membership rules apply to a superadmin who wants to manage that organization's workflows or billing.

Billing currently stores a contact email per scope. Clearing it removes the contact. For mail access, each shared count task requires the source owner's consent. Opening an encrypted saved review requires the mailbox owner's unlocked review key. [Zero-access review storage](decisions/0005-zero-access-review-storage.md)

## How accounts acquire a role

| Entry point | Who issues or enables it | Result |
| --- | --- | --- |
| Bootstrap invitation | The server operator runs `npm run mailbox:accounts -- bootstrap <username>` in an interactive terminal. | The named user enrolls as the **Primary owner**. This step is required even when public signups are enabled. |
| Account invitation | A superadmin selects **Administration → Create invite** for an unused username. | The named user signs up once and gets `admin` and a personal workspace. A pending invite reserves its username against public signup. |
| Public signup | Only a superadmin can enable **Public signup** from the dashboard. It defaults to off. | After bootstrap, a user can register without an invite while the setting is on. They receive `admin` and a personal workspace. |
| Organization invitation | An owner or admin invites an existing, active account by username. | Only the intended signed-in user can accept. They join that organization as a `member`. Acceptance checks that the issuer still holds an owner or admin membership there. |

Account and organization invite links expire after 24 hours, can be revoked and are single-use. The server stores token digests. Previewing an account invitation leaves it available for enrollment. An operator adopting an existing personal workspace can issue a separate legacy claim after bootstrap. [Enrollment and legacy adoption](personal-mail.md#sign-in-with-an-account)

### Primary owner and additional superadmins

PostgreSQL assigns the first account the stored role `superadmin` under a lock. A unique index allows only one such row. Later accounts receive the stored role `admin`. On upgrade, migration 035 chooses the earliest account by `created_at`, breaking ties by account UUID, and preserves disabled status. The dashboard database login lacks permission to write the role column. Neither signup nor Administration offers a global role assignment. [Ownership migration](../migrations/035-owner-and-account-admin.sql)

To grant another account deployment access, copy its UUID from **Administration → Accounts**, add it to the comma-separated `DASHBOARD_SUPERADMIN_IDS` in `.secrets/mailbox/dashboard.env`, and restart every dashboard process. The account then appears as **Server-configured superadmin**. To withdraw the grant, remove the UUID and restart every dashboard process. Existing sessions use the resulting role on their next request. An empty list leaves the primary owner as the sole superadmin.

## How the server authorizes a request

1. **Identify the caller.** The dashboard hashes the opaque session cookie and looks up its digest in `user_sessions`, joined to the active account in `user_accounts`. It checks the eight-hour absolute expiry and 30-minute idle limit. The session probe does not extend the idle window.
2. **Resolve the scope.** Personal operations derive the user ID from the session and the tenant from `user_workspaces`. Deployment operations combine the stored role with the configured superadmin UUIDs. Organization routes take the organization ID from the URL and look up the caller in `organization_members` for that organization.
3. **Authorize the operation.** The account permission map grants `password.self` and `billing.self` to both account roles. Administration maps each write to one of `accounts.manage`, `organizations.create`, `flags.manage` or `inference.manage`. Organization actions use the membership role. The server requires the caller's current password for Administration writes, password changes, billing edits and organization actions. Accepting an organization invite requires a valid session and the bound token.
4. **Apply the change.** Administration writes recheck the session, account status, password hash and effective permission inside the database transaction. Shared billing writes lock the organization and recheck membership before updating `billing_contacts`. Administrative changes record the action and actor in `identity_events`, with the organization or target user where applicable. [Permission map](../src/identity/rbac.ts) · [Account and Administration routes](../src/identity/routes.ts) · [Organization routes](../src/identity/organization-routes.ts) · [Organization permissions](../src/identity/organizations.ts)

### Session revocation and access checks

| Event or request | Observable result |
| --- | --- |
| A regular admin requests `GET /api/admin/state` with a valid session | `403 forbidden`. A superadmin receives `200` and the Administration data. |
| A superadmin disables an eligible account | The status change and deletion of **all** its session rows commit together. The same cookie now gets `401 account_session_required` from the Administration endpoint. In the self-hosted candidate, disabling also retires application grants and prevents new sync, embedding, categorization and Action Items claims. Expiry cleanup continues. After re-enablement, the user must sign in again and issue fresh app credentials. Background processing can resume. A disable cancels the workspace's live indexing leases. It restores the reserved category and embedding attempts, leaving expired fifth attempts for operator retry. |
| A superadmin tries to disable the primary owner, themselves, or an organization's last active owner | The server refuses the change with `409`. Another superadmin may disable a server-configured superadmin subject to the same owner protection. Remove the server grant before re-enabling the account if it should return as a regular admin. |
| An account signs out, changes its password or resets its password | Sign-out revokes the current session. A successful password change or reset revokes every session for the account. |
| A user requests an organization outside their memberships, or organizations are disabled | The scoped organization endpoint returns `404 organization_unavailable`. |
| An organization member tries to change shared billing | The server returns `403 forbidden`. The member's organization view also omits the billing email. |

### Deployment settings

**Public signup** and **Organizations** inherit `DASHBOARD_PUBLIC_SIGNUP` and `DASHBOARD_MULTI_TENANT`, respectively. Both default to off. A superadmin can override either under **Administration → System settings**. The saved value in `system_settings` takes effect on the next request. Choosing **Deployment default** clears the override. Turning off Organizations pauses organization jobs and preserves memberships and workflows.

A superadmin can configure the system-wide inference endpoint, protocol, models and API key under **Inference settings**. The server checks the current password and `inference.manage` permission. **Change profile** selects the deployment defaults for indexed inference. [Inference provider setup](inference.md)

## Verify the policy

Run `npm run test:accounts` for the account and organization authorization tests. They cover bootstrap, invitations, owner protections, configured superadmins, session revocation, feature flags and billing isolation. [Account tests](../test/accounts.test.ts) · [Organization tests](../test/organization-workflows.test.ts)
