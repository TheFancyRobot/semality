# Semality product direction and Tasks specification

**Proposal · December 3, 2026**

Semality connects a mailbox once so independent professionals can use the email they authorize in their own agents and run recurring work on it. The first users already use agents such as Hermes and coordinate with clients by email. They should be able to follow the self-hosting docs unaided, ask Hermes about a past conversation, and verify its answer against the original email. The managed service should deliver that same experience with browser-based mailbox setup and reliable unattended runs.

| Product surface | Job it serves |
| --- | --- |
| **REST API and MCP** | Let Hermes and other clients search and read permitted mail on demand. Use a named, revocable grant for each client. Document and test direct REST independently of the dashboard and MCP. |
| **Action Items** | Show the owner requests that may need attention, including replies, decisions and follow-ups, with the supporting passage and a link to the original. |
| **Tasks** | Let the owner describe a recurring question about their email and get a cited report on a schedule. |

The current preview already has self-hosted REST and MCP retrieval over an explicitly enabled local index, an Action Items queue, on-demand message and thread summaries, and recurring message counts. A clickable source handoff in ordinary REST and MCP responses and a general instruction-driven task runner are proposed work. Use provider-tested links. When the provider opens a conversation, identify the exact supporting message with its date and excerpt. [Interface contract](interfaces.md) · [Product roadmap](roadmap.md) · [Summary and scheduling dependencies](summary-tasks.md)

## What a Task can do

A Task is an ordered set of steps that produces a scheduled report and can run tools the owner enables. Each model step has its own editable instruction in plain language. A follow-up step can use the results of an earlier step. The mailbox scope, schedule and delivery apply to the whole task. Users can start with an editable template, add steps themselves, or describe the task once and review the steps Semality drafts.

- **Find** matching messages and read the authorized parts of relevant threads.
- **Extract** facts such as an explicit due date, amount, assignee or decision, with evidence from the source.
- **Compare** related emails to find a change, a later confirmation or conflicting instructions. Group duplicate notices when there is enough evidence to identify the same event.
- **Summarize** what matters in a list, table or short brief. Calculate totals deterministically from validated values when the user asks for them.
- **Deliver** a saved report in Tasks. An optional notification can say that a report is ready and link to it.

The same capability supports “Which clients are still waiting for my reply?”, “Which project deadlines changed this week?”, and “Which subscriptions renew next month?” Each recipe uses the mail the owner selected. For example, a task that checks for replies needs the relevant sent and received mail. Tasks use read-only access to the connected mailbox. The owner can add an external action through a custom tool and decide which task can use it and when it can run.

Use freeform instructions for the report and give each external action an explicit tool configuration. The same preview shows the mail scope, report evidence and any proposed external calls.

## How a user configures it

Open **Tasks → New task**. Choose **Start blank** to write the first step, choose an editable template, or paste a full task description and review the draft steps. Use **Add a step** to add another instruction. Semality can suggest a **Check for updates** step when the description asks for later confirmations or changes. The user can accept, edit or remove each step.

| Field | Example |
| --- | --- |
| **Name** | Bills due this week |
| **Report period** | This calendar week, Monday through Sunday, in the task's time zone. Confirm the period in the preview. |
| **Mail to read** | One authorized mailbox, with the owner's chosen folders or labels. The weekly bills example can use Inbox. |
| **Email history to check** | The past 60 days through the run time, for notices and updates about items in the report period. |
| **Schedule** | Mondays at 8:00 a.m., America/Chicago. Use local calendar time through daylight-saving changes. |
| **Delivery** | Save to Tasks. Offer a content-free notification once delivery is available. |

### Weekly bills steps

| Step | Editable instruction |
| --- | --- |
| **1. Find bills** | Find bills due this week and payments scheduled this week. Include earlier days in the week. Show the biller, amount, date and source. |
| **2. Check for updates** | For each payment found in step 1, look for a later confirmation, failure notice or correction. Use the latest matching update and cite it in the report. |

Add the second step through **Add a step → Check for updates**. The step runs for the payments found in step 1. A matching payment confirmation can change **Scheduled** to **Paid**. If the step finds no matching update, keep the last status supported by the source.

**Preview** shows the steps in order, the mail scope, the exact report dates and the delivery setting. **Run once** executes the same sequence as a scheduled run. The owner can inspect what each step found and open its supporting emails. A weekly bills preview could show **Find bills → Check payment updates → Save report**. **Enable** confirms the schedule and the task's mail access. The task page shows last run, next run, report history, coverage, and controls to edit, pause or run now. Changes to mail access require explicit confirmation.

### Liquid variables

Users can type a Liquid expression directly in a step prompt or choose **Insert variable** to add the same expression. For example, “Find bills due through `{{ run.week.sunday }}`” renders with `2026-12-06` for a run in the week of November 30 in America/Chicago. Semality computes the date from the task's time zone and the scheduled occurrence. A retry uses the original occurrence. Preview shows the rendered value. [Liquid syntax](https://shopify.github.io/liquid/basics/introduction/)

The variable picker includes run dates and structured outputs from earlier steps. For example, `{{ steps.check_updates.output.bills }}` refers to the list produced by **Check for updates**. A later step can select that list and map individual fields to a tool.

### Custom tools and step outputs

In **Integrations → Add custom tool**, the owner enters the tool's name and purpose, HTTPS endpoint, HTTP method, credential and expected inputs. The tool definition is reusable. The owner selects which tasks or steps can use it and chooses whether calls require approval or run automatically. Semality applies the stored credential when sending the request.

| How the tool runs | How the user configures it |
| --- | --- |
| **From a prompt** | Enable **Create reminder** for **Check for updates**, then write “When a later notice confirms a failed payment, use Create reminder for that bill.” The model can call the enabled tool during the step with structured arguments matching the tool's configured inputs. |
| **As an explicit step** | Choose **Add a step → Run a tool → Create reminder**. Select the bills from **Check for updates**, run it for each bill whose status is **Failed**, and map the reminder fields to the biller, amount and due date. |

For the explicit step, **Check for updates** returns a structured list of bills with fields such as biller, amount, currency, due date, status and source references. Semality validates those fields before making them available to the next step. The report can present the same data as a readable table. Preview shows which calls would run and the fields each call would send. Run history shows the outcome of each call and follows the task's rules for protecting report content.

## What a bills report should show

A row might read **Acme Internet · $82.50 USD due December 10 · Autopay scheduled for December 10**, with the exact cited statement and any later update. Autopay scheduled and payment confirmed are different states. A missing confirmation appears as **No payment confirmation found in the mail checked**. If a statement lists several amounts, preserve the label, such as **minimum payment due**. Group any totals by currency and keep conflicting amounts or dates under **Needs review**.

A complete run with zero matching messages can say **No matching bills found in the mail checked**. A partial run names the gap, such as a folder that could not be synced or an email whose amount is available only in an unread attachment. The first version processes supported email text. The task page retains the latest accessible successful report with its original run time and visibly marks the newest run as complete, partial or failed.

## Permissions and reliability

- Bind each task to a live execution grant for its chosen mailbox scope. A task's access is independent of Hermes, the owner's interactive session and other tasks. Recheck access before disclosure and when reopening saved work. A revoked grant blocks further access, and a narrowed or changed source invalidates results that depend on it. [Summary task dependencies](summary-tasks.md)
- The worker interprets instructions and processes authorized mail in memory. Email text is evidence. Scope, schedule, delivery and tool permissions come from the task configuration. Protect that configuration as sensitive, worker-readable data, including while the browser is closed. Encrypt saved reports and their citations for the owner's browser before the first durable write. Keep queues, run logs and routine notifications content-free. [ADR 0005](decisions/0005-zero-access-review-storage.md)
- Use the existing provider reads, redaction and source checks as building blocks. Reuse the scheduler's operational patterns. The new runner needs local-calendar schedules, bounded retrieval across messages, evidence validation and encrypted result history. Execute long calls outside database transactions and use one logical run per task and scheduled occurrence. Self-hosted schedules depend on a running worker. Surface missed runs and retries in history. [Summary task dependencies](summary-tasks.md)
- Evaluate on-demand, provider-backed lookup for hosted REST and MCP while preserving the application grant and citation contract. Server-side mail processing can read authorized text in memory. Hosting requires validating the approved provider routes and which scheduled reads they permit. Express effective search and report coverage per provider. [Provider feasibility](providers.md) · [Google Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools/) · [Microsoft Graph message search](https://learn.microsoft.com/en-us/graph/search-query-parameter)

## Delivery and pilot decisions

1. **Prove the documented gateway.** On a clean install, a user can connect one supported mailbox, grant scoped access to Hermes, find a known email and verify the citation in the provider. An independent REST client can exercise the same lookup with its own credential. Verify narrowing, revocation, mixed-access threads and incomplete results. Keep Action Items useful from the same installation. [Hermes MCP setup](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp) · [Release verification](validation.md)
2. **Prove one complete Task.** Ship the weekly bills recipe and a blank form on the same runner. Have a user draft the steps from one prompt, edit the follow-up instruction, and run the task once before enabling it. In pilot fixtures, include an amended notice, duplicate reminders, scheduled autopay, a later failure or confirmation, an attachment-only amount and a partial mailbox. Verify that the report cites the update that changed a payment status. Track first successful run, repeated use, accuracy, missing evidence and recovery from a failed run. Keep model output and email contents out of product telemetry.
3. **Test the managed offer.** The offer is simpler setup and dependable task execution while the owner is away. Meter provider requests, redaction and inference time, encrypted storage and backup costs, and support time per active mailbox. Separate initial import costs from steady-state runs. Validate provider support, isolation, recovery and operating costs before pricing the pilot. [Hosted operating requirements](hosted-assurance.md)

Google's Gmail MCP already searches and retrieves email. Superhuman offers Gmail and Outlook search through MCP, read-only access and follow-up reminders. The proposition to test is the combination of a self-hostable, independently scoped REST and MCP gateway with recurring reports the owner can define and verify against their own mail. The strongest demand signal is someone who uses both a cited agent lookup and a custom Task in a normal week. [Gmail MCP](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server) · [Superhuman Mail MCP](https://help.superhuman.com/hc/en-us/articles/46005696690317-Superhuman-Mail-MCP-Server) · [Superhuman follow-up reminders](https://help.superhuman.com/hc/en-us/articles/46183302401933-Email-Assistant-by-Superhuman-Mail-Outlook)

The next capability decision is whether a report can also create a proposed follow-up for the owner to confirm inside Semality. That would put Tasks and Action Items in the same daily loop. Start with reports and test whether users repeatedly turn findings into follow-ups before choosing how that handoff works.
