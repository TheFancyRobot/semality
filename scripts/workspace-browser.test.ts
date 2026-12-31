import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { SqlClient } from "effect/sql";
import { chromium } from "playwright";
import { openDashboardDemo } from "./dashboard-demo.ts";

test("two Gmail cards keep their names and grants separate on desktop and mobile", { timeout: 30_000 }, async t => {
  const demo = await openDashboardDemo(0, { background: false, fixtureAttention: true });
  t.after(demo.close);
  // Simulate a count task whose previous mailbox was absent at upgrade.
  await demo.run(SqlClient.SqlClient.use(db => db`UPDATE workspace_tasks SET account_id=NULL WHERE id=${demo.task.id}`));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ colorScheme: "dark" });
  page.setDefaultTimeout(6000);
  await page.goto("http://127.0.0.1:" + demo.port + "/dashboard/integrations");
  const add = page.getByRole("button", {name: "Add connection", exact: true});
  const dialog = page.getByRole("dialog");
  await add.focus();
  await page.keyboard.press("Enter");
  await dialog.getByRole("radio", {name: "Gmail"}).waitFor();
  await page.keyboard.press("ArrowRight");
  assert.ok(await dialog.getByRole("radio", {name: "Outlook"}).isChecked());
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => (document.activeElement as HTMLElement).dataset.act === "connect");
  await add.click();
  assert.equal(await dialog.getByLabel("Connection name").inputValue(), "Gmail 2");
  await dialog.getByLabel("Connection name").fill("Billing");
  await dialog.getByRole("button", {name: "Add connection"}).click();
  const card = (name: string) => page.getByRole("article", { name, exact: true });
  await card("Billing").waitFor();
  await card("Gmail").waitFor();
  assert.equal(await page.getByRole("article").count(), 2);
  assert.equal(await page.getByText("Disconnected", {exact: true}).count(), 0);
  await card("Billing").getByRole("button", {name: "Configure"}).click();
  const label = "Billing " + "X".repeat(56);
  await dialog.getByLabel("Connection name").fill(label);
  await dialog.getByLabel("Folders to sync").selectOption("paused");
  await dialog.getByRole("button", {name: "Save mailbox scope"}).click();
  await card(label).getByText("Paused", {exact: true}).waitFor();
  assert.equal(await card("Gmail").getByText("Paused", {exact: true}).count(), 0);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 812 });
    await page.emulateMedia({ colorScheme: width === 390 ? "light" : "dark" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await card(label).evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await page.getByRole("navigation").getByRole("link", { name: "Workspace settings" }).click();
  assert.ok(await page.getByRole("checkbox", { name: "Gmail", exact: true }).isChecked());
  const billing = page.getByRole("checkbox", { name: label });
  assert.equal(await billing.isChecked(), false);
  await billing.check();
  await page.getByRole("button", {name: "Save mailbox access"}).click();
  await dialog.getByRole("button", { name: "Update access" }).click();
  await page.getByText("Mailbox access updated.").waitFor();
  await page.getByRole("navigation").getByRole("link", { name: "Action Items" }).click();
  const review = page.locator("#review-pane"), scope = review.locator("#scope");
  const pass = randomBytes(24).toString("base64url");
  await review.getByLabel("Review passphrase", { exact: true }).fill(pass);
  await review.getByLabel("Confirm passphrase").fill(pass);
  await review.getByRole("button", { name: "Create encryption key" }).click();
  await scope.selectOption({ label });
  assert.deepEqual(new Set(await scope.locator("option").allTextContents()), new Set(["All mailboxes", "Gmail", label]));
  await page.setViewportSize({ width: 320, height: 812 });
  assert.ok(await scope.evaluate(el => el.getBoundingClientRect().right <= el.closest(".queue-head")!.getBoundingClientRect().right));
  await page.setViewportSize({ width: 1280, height: 812 });
  await page.getByRole("link", { name: "Integrations" }).click();
  await card(label).getByRole("button", {name: "Configure"}).click();
  await dialog.getByLabel("Connection name").fill("Household");
  await dialog.getByRole("button", {name: "Save mailbox scope"}).click();
  await card("Household").waitFor();
  await page.getByRole("navigation").getByRole("link", { name: "Action Items" }).click();
  assert.equal(await scope.locator("option:checked").innerText(), "Household");
  await page.getByRole("link", { name: "Custom tasks" }).click();
  const previous = page.locator(".row").filter({ hasText: "Unread this week" });
  await previous.getByText(/Gmail · Choose a mailbox/).waitFor();
  await previous.getByRole("button", {name: "Edit"}).click();
  const mailbox = dialog.getByRole("combobox", {name: "Mailbox", exact: true});
  assert.equal(await mailbox.inputValue(), "gmail");
  await mailbox.selectOption({label: "Gmail"});
  await dialog.getByRole("button", {name: "Save task"}).click();
  await previous.getByText(/Gmail · Last 7 days/).waitFor();
  await page.getByRole("button", { name: "Create task" }).click();
  await dialog.getByLabel("Task name").fill("Household count");
  await dialog.getByRole("combobox", {name: "Mailbox", exact: true}).selectOption({label: "Household"});
  await dialog.getByRole("button", {name: "Create task"}).click();
  await page.getByText("Household count", {exact: true}).waitFor();
  await page.getByRole("link", { name: "Integrations" }).click();
  await card("Household").getByRole("button", {name: "Disconnect"}).click();
  await dialog.getByRole("button", { name: "Disconnect mailbox" }).click();
  await card("Household").waitFor({ state: "detached" });
  await card("Gmail").waitFor();
  await add.waitFor();
  await page.getByRole("link", { name: "Custom tasks" }).click();
  await page.locator(".row").filter({hasText: "Household count"}).getByRole("button", {name: "Edit"}).click();
  await dialog.getByLabel("Task name").fill("Old household count");
  await dialog.getByLabel("Task enabled").uncheck();
  await dialog.getByRole("button", {name: "Save task"}).click();
  const changed = page.locator(".row").filter({hasText: "Old household count"});
  await changed.getByText("Paused").waitFor();
  await changed.getByText(/Disconnected mailbox/).waitFor();
});

test("Action Items resumes its periodic refresh after expiry interrupts a hidden panel", {timeout:45_000}, async t => {
  const demo = await openDashboardDemo(0, {fixtureAttention:true});
  t.after(demo.close);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const now = Date.now();
  await page.clock.install({time:now});
  await page.goto("http://127.0.0.1:" + demo.port + "/dashboard/");
  const go = (name:string) => page.getByRole("navigation").getByRole("link",{name,exact:true}).click();
  await go("Action Items");
  const review = page.locator("#review-pane");
  const pass = randomBytes(24).toString("base64url");
  await review.getByLabel("Review passphrase",{exact:true}).fill(pass);
  await review.getByLabel("Confirm passphrase").fill(pass);
  await review.getByRole("button",{name:"Create encryption key"}).click();
  const cover = review.locator("#rows").getByRole("button",{name:/Field guide cover approval/});
  await cover.waitFor();
  await review.locator('#rows[aria-busy="false"]').waitFor();
  // Only the selected source expires. Keep the next chronological page pending.
  await page.route("**/v1/review/items/**", async route => {
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),retentionDeadline:new Date(now + 60_000).toISOString()}});
  }, {times:1});
  await cover.click();
  await review.getByLabel("Reply draft").fill("Temporary edit");
  const release = Promise.withResolvers<void>();
  await page.route("**/v1/messages/list", async route => {
    if (route.request().postDataJSON().receivedRange) await release.promise;
    await route.continue();
  });
  try {
    await review.getByRole("button",{name:"Refresh",exact:true}).click();
    await review.locator('#rows[aria-busy="true"]').waitFor();
    await go("Custom tasks");
    await page.clock.fastForward(61_000);
    await review.locator("#reply-draft").waitFor({state:"detached"});
  } finally { release.resolve(); }
  await go("Action Items");
  await page.clock.fastForward(120_000);
  await cover.waitFor();
  await review.locator('#rows[aria-busy="false"]').waitFor();
});

test(
  "an owner can review fictional mail, manage accounts, configure tasks and receive signed events from the dashboard",
  { timeout: 90000 },
  async (t) => {
    const sample = await openDashboardDemo(0, { fixtureAttention: true });
    t.after(() => sample.close());
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
      timezoneId: "America/Chicago",
    });
    page.setDefaultTimeout(8500);
    const errors: string[] = [],
      outside: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (!r.url().startsWith("http://127.0.0.1:"))
        outside.push(new URL(r.url()).host);
    });
    const base = "http://127.0.0.1:" + sample.port;
    const go = async (name: string) => {
      await page
        .getByRole("navigation")
        .getByRole("link", { name, exact: true })
        .click();
    };
    const dlg = page.getByRole("dialog");
    const within = (text: string) =>
      page
        .locator(".row")
        .filter({ has: page.getByText(text, { exact: true }) });
    await page.goto(base + "/dashboard/");
    await page.getByRole("heading", { name: "Workspace overview" }).waitFor();
    await page.getByText("Fictional workspace", { exact: true }).waitFor();
    await page.getByRole("link", { name: /Open Action Items/ }).click();
    const review = page.locator("#review-pane");
    await review.getByRole("heading", { level: 1, name: "Action Items", exact: true }).waitFor();
    assert.equal(await page.locator('iframe[title="Action Items"]').count(), 0);
    assert.equal(await page.title(), "Action Items · Semality");
    const pass = randomBytes(24).toString("base64url");
    await review.getByLabel("Review passphrase", { exact: true }).fill(pass);
    await review.getByLabel("Confirm passphrase").fill(pass);
    const listing = Promise.withResolvers<void>();
    await page.route("**/v1/messages/list", async (route) => {
      await listing.promise;
      await route.continue();
    }, { times: 1 });
    const loading = review.getByText("Loading action items…", { exact: true });
    try {
      const requested = page.waitForRequest("**/v1/messages/list");
      await review.getByRole("button", { name: "Create encryption key" }).click();
      await requested;
      assert.ok(await loading.isVisible());
      assert.ok(await review.getByRole("button", { name: "All mail", exact: true }).isVisible());
      assert.equal(await review.locator("#rows").getAttribute("aria-busy"), "true");
      assert.equal(await review.locator("#rows .empty").count(), 0);
    } finally {
      listing.resolve();
    }
    await review.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
    assert.equal(await loading.isVisible(), false);
    const row = review.locator("#rows").getByRole("button", {
      name: /Field guide cover approval/,
    });
    await row.click();
    const reader = review.getByRole("region", { name: "Selected message" });
    const listLayout = await reader.evaluate((reader: HTMLElement) => {
      const list = (reader.getRootNode() as ShadowRoot).querySelector<HTMLElement>("#rows")!;
      const scroller = list.closest<HTMLElement>(".rows")!;
      const queue = scroller.closest<HTMLElement>("#queue")!;
      const spacer = reader.ownerDocument.createElement("div");
      const previousMinHeight = reader.style.minHeight;
      const previousScroll = scroller.scrollTop;
      spacer.style.height = "1600px";
      list.append(spacer);
      reader.style.minHeight = "1250px";
      try {
        scroller.scrollTop = scroller.scrollHeight;
        return {
          bottomGap:
            queue.getBoundingClientRect().bottom -
            scroller.getBoundingClientRect().bottom -
            Number.parseFloat(getComputedStyle(queue).paddingBottom),
          overflow: scroller.scrollHeight - scroller.clientHeight,
          scrollTop: scroller.scrollTop,
        };
      } finally {
        spacer.remove();
        reader.style.minHeight = previousMinHeight;
        scroller.scrollTop = previousScroll;
      }
    });
    assert.ok(
      Math.abs(listLayout.bottomGap) <= 1,
      "The scroll area should fill the queue",
    );
    assert.ok(listLayout.overflow > 0, "A long list should still scroll");
    assert.ok(
      Math.abs(listLayout.overflow - listLayout.scrollTop) <= 1,
      "The bottom of the list should be reachable",
    );
    await reader.getByRole("button",{name:"Summarize message",exact:true}).click();
    const messageSummary = review.getByRole("dialog",{name:"Message summary"});
    await messageSummary.getByText("Based on one readable message.",{exact:true}).waitFor();
    await messageSummary.locator("summary").first().click();
    await messageSummary.locator(".full-body").getByText(/print studio has reserved/).waitFor();
    await messageSummary.getByRole("button",{name:"Close"}).click();

    await review.getByRole("button",{name:"Summarize conversation"}).click();
    const threadSummary = review.getByRole("dialog",{name:"Conversation summary"});
    await threadSummary.getByText(/Based on 2 readable messages/).waitFor();
    await threadSummary.getByRole("status").filter({ hasText: "A passage with a possible deadline was left out. Check the conversation." }).waitFor();
    await threadSummary.getByRole("button",{name:"Close"}).click();
    const [original] = await Promise.all([
      page.waitForEvent("popup"),
      reader.getByRole("link", { name: "Open original" }).click(),
    ]);
    await original
      .getByRole("heading", { name: "Field guide cover approval", exact: true })
      .waitFor();
    assert.equal(new URL(original.url()).origin, base);
    await original.close();
    const draft = review.getByRole("textbox", { name: "Reply draft" });
    await draft.fill("A fictional reply draft.");
    await go("Custom tasks");
    await page.getByRole("button", { name: "Create task" }).click();
    await dlg.getByLabel("Task name").fill("Unread studio messages");
    await dlg.getByLabel("Messages to count").selectOption("unread");
    await dlg
      .getByRole("combobox", { name: "Mailbox", exact: true })
      .selectOption({ label: "Gmail" });
    await dlg.getByRole("button", { name: "Create task" }).click();
    const myTask = within("Unread studio messages");
    await myTask.getByRole("button", { name: "Run now" }).click();
    await page
      .locator(".row")
      .filter({ hasText: "Unread studio messages" })
      .getByText(/^3 matches/)
      .waitFor();
    await go("Integrations");
    await page.getByRole("article", { name: "Gmail", exact: true }).getByRole("button", {name: "Configure"}).click();
    await dlg.getByLabel("Connection name").fill("Editorial");
    await dlg.getByRole("button", {name: "Save mailbox scope"}).click();
    await page.getByRole("article", { name: "Editorial" }).waitFor();
    await go("Action Items");
    assert.equal(await draft.inputValue(), "A fictional reply draft.");
    assert.equal(await reader.locator(".reader-meta [data-mailbox]").innerText(), "Editorial");
    await review
      .getByRole("button", { name: "Lock Action Items", exact: true })
      .click();
    await review.getByLabel("Review passphrase", { exact: true }).waitFor();
    await go("Webhooks");
    await page.getByRole("button", { name: "Add webhook" }).click();
    await dlg.getByLabel("Webhook name").fill("Test receiver");
    await dlg
      .getByLabel("Endpoint URL")
      .fill("https://receiver.example.org/dashboard-test");
    await dlg.getByRole("button", { name: "Add webhook" }).click();
    await dlg
      .getByRole("heading", { name: "Webhook signing secret" })
      .waitFor();
    assert.match(await dlg.locator("code").innerText(), /^whsec_/);
    await dlg.getByRole("button", { name: "Done" }).click();
    await within("Test receiver")
      .getByRole("button", { name: "Send test" })
      .click();
    await page
      .locator(".row")
      .filter({ hasText: "Test receiver" })
      .getByText("Delivered · HTTP 204")
      .waitFor({ timeout: 14000 });
    await within("Test receiver")
      .getByRole("button", { name: "Edit", exact: true })
      .click();
    await dlg.getByRole("button", { name: "Rotate signing secret" }).click();
    await dlg
      .getByRole("button", { name: "Rotate signing secret", exact: true })
      .click();
    await dlg
      .getByRole("heading", { name: "Webhook signing secret" })
      .waitFor();
    await dlg.getByRole("button", { name: "Done" }).click();
    await go("Integrations");
    await page.getByRole("button", { name: "Add connection" }).click();
    await dlg.getByRole("radio", { name: "Outlook" }).check();
    await dlg.getByLabel("Connection name").fill("Studio mail");
    await dlg.getByRole("button", { name: "Add connection" }).click();
    const outlook = page
      .getByRole("article")
      .filter({
        has: page.getByRole("heading", { name: "Studio mail", exact: true }),
      });
    // The first background sync changes the folder version. Wait for it
    // before simulating a failed manual sync and editing this mailbox.
    await outlook.getByText("Synced", { exact: true }).waitFor({ timeout: 14000 });
    await page.route("**/api/workspace/actions", route => route.fulfill({
      status: 503, json: { code: "attention_model_unavailable" },
    }), { times: 1 });
    await outlook.getByRole("button", { name: "Sync now" }).click();
    const notice = page.locator("#notice");
    await notice.getByText("Studio mail sync didn’t finish").waitFor();
    assert.match(await notice.innerText(), /reviewing mail for Action Items/);
    assert.equal(await notice.getByRole("link").count(), 0);
    await notice.getByRole("button", { name: "Dismiss notification" }).click();
    await notice.waitFor({ state: "hidden" });
    await outlook.getByRole("button", { name: "Configure" }).click();
    await dlg.getByLabel("Folders to sync").selectOption("paused");
    await dlg.getByLabel("Rolling retention (days)").fill("7");
    await dlg.getByRole("button", { name: "Save mailbox scope" }).click();
    await outlook.getByText("Paused", { exact: true }).waitFor();
    await outlook.getByText(/7 UTC days/).waitFor();
    await go("Workspace settings");
    await page.getByLabel("Workspace name").fill("Field studio");
    await page.getByRole("button", { name: "Save workspace" }).click();
    await page.locator("#workspace-name").getByText("Field studio").waitFor();
    await page.getByRole("checkbox", { name: "Studio mail" }).check();
    await page.getByRole("button", { name: "Save mailbox access" }).click();
    await dlg.getByRole("button", { name: "Update access" }).click();
    await dlg.waitFor({ state: "hidden" });
    await go("My account");
    const appearance = page.getByRole("combobox", { name: "Appearance" });
    const toggle = page.locator(".top").getByRole("button", { name: "Dark mode" });
    const canvasColor = () => page.locator("html").evaluate(el => getComputedStyle(el).backgroundColor);
    await page.emulateMedia({ colorScheme: "light" });
    assert.equal(await appearance.inputValue(), "system");
    const lightCanvas = await canvasColor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    await toggle.focus();
    await page.keyboard.press("Space");
    assert.equal(await appearance.inputValue(), "dark");
    const darkCanvas = await canvasColor();
    assert.notEqual(darkCanvas, lightCanvas);
    await page.getByLabel("Display name").fill("Studio reviewer");
    await page.getByLabel("Time zone").fill("America/Chicago");
    await page.getByRole("button", { name: "Save profile" }).click();
    await page.locator("#owner").getByText("Studio reviewer").waitFor();
    await page.reload();
    await page.getByLabel("Display name").waitFor();
    assert.equal(await appearance.inputValue(), "dark");
    assert.equal(await canvasColor(), darkCanvas);
    await appearance.selectOption("system");
    assert.equal(await canvasColor(), lightCanvas);
    await page.emulateMedia({ colorScheme: "dark" });
    assert.equal(await canvasColor(), darkCanvas);
    await page.getByRole("button", { name: "Dark mode", pressed: true }).waitFor();
    assert.equal(
      await page.getByLabel("Display name").inputValue(),
      "Studio reviewer",
    );
    await go("Integrations");
    await outlook
      .getByRole("button", { name: "Disconnect", exact: true })
      .click();
    await dlg.getByRole("button", { name: "Disconnect mailbox" }).click();
    await outlook.waitFor({ state: "detached" });
    await go("Custom tasks");
    await myTask.getByRole("button", { name: "Edit", exact: true }).click();
    await dlg.getByLabel("Task enabled").uncheck();
    await dlg.getByRole("button", { name: "Save task" }).click();
    await myTask.getByText("Paused").waitFor();
    assert.equal(
      await myTask.getByRole("button", { name: "Run now" }).isDisabled(),
      true,
    );
    await myTask.getByRole("button", { name: "Edit", exact: true }).click();
    await dlg.getByRole("button", { name: "Delete task", exact: true }).click();
    await dlg.getByRole("button", { name: "Delete task", exact: true }).click();
    await page.getByText("Task deleted.", { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await toggle.count(), 0);
    await page.getByRole("button", { name: "Open navigation" }).click();
    const menuTheme = page.locator("#rail").getByRole("button", { name: "Dark mode" });
    assert.equal(await menuTheme.getAttribute("aria-pressed"), "true");
    await menuTheme.click();
    assert.equal(await menuTheme.getAttribute("aria-pressed"), "false");
    await go("Overview");
    assert.equal(await canvasColor(), lightCanvas);
    assert.equal(await page.getByRole("button", { name: "Dark mode" }).count(), 0);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    await page.getByRole("button", { name: "Open navigation" }).click();
    await go("My account");
    await page.getByRole("button", { name: "Sign out" }).click();
    await dlg.getByRole("button", { name: "Sign out" }).click();
    await page
      .getByRole("button", { name: "Open fictional workspace" })
      .waitFor();
    await page.getByRole("button", { name: "Dark mode", pressed: false }).click();
    assert.equal(await canvasColor(), darkCanvas);
    assert.equal(await page.locator("#review-pane .review-view").count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(outside, []);
  },
);

for (const mode of ["shared", "personal"]) test(mode + " collector accepts an approved independent and eligible mailbox example and supports withdrawal", {timeout: 60000}, async t => {
  const { spawn, execFileSync } = await import("node:child_process");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { once } = await import("node:events");
  const { createWorkspace, listen, portOf } = await import("../src/workspace/server.ts");
  const dir = await mkdtemp(join(tmpdir(),"semality-training-test-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const { Effect } = await import("effect");
  const { previewTree } = await import("../src/providers/preview-format.ts");
  const demo = await openDashboardDemo(0,{background:false,fixtureAttention:true,preview:() => Effect.succeed({
    sender:"Fictional Studio <review@example.test>", subject:"Original proof subject",text:"Fictional proof for visual review",
    formatted:previewTree('<table width="940"><tr><td bgcolor="#ffeedd"><div style="width:920px"><b>Formatted proof</b>' +
      '<p>Fictional newsletter paragraph.</p>'.repeat(15) + '</div></td></tr></table>'),original:null
  })});
  t.after(demo.close);
  const env = {...process.env, TRAINING_PUBLISH_COMMAND:"", TRAINING_MODE:mode, TRAINING_PERSONAL_TENANT_ID:demo.o.tenant, TRAINING_DB:join(dir,"examples.db"),TRAINING_STORAGE_KEY:randomBytes(32).toString("hex"),
    TRAINING_COLLECTOR_TOKEN:randomBytes(32).toString("hex"),TRAINING_COLLECTOR_PORT:"0"};
  const collector = spawn(process.execPath,["scripts/training-collector.ts","serve"],{env,stdio:["ignore","pipe","inherit"]});
  t.after(async () => { if (collector.exitCode === null && !collector.signalCode) { const exited=once(collector,"exit"); collector.kill(); await exited; } });
  const [ready] = await once(collector.stdout,"data");
  const url = "http://127.0.0.1:" + /:(\d+)/.exec(String(ready))![1] + "/examples";
  const { connectMailbox, disconnectMailbox } = await import("../src/mailbox-sync.ts");
  const { grantReview } = await import("../src/workspace/store.ts");
  const { Content } = await import("../src/services.ts");
  const { encrypt } = await import("../src/privacy.ts");
  const provider = mode === "personal" ? "gmail" : "hotmail";
  if (mode === "personal") await demo.run(disconnectMailbox("gmail"));
  await demo.run(connectMailbox(provider, undefined, ["INBOX"], undefined, "indexed"));
  await demo.run(grantReview(demo.o,[provider]));
  const olderMessage = randomUUID();
  await demo.run(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [scope] = yield* sql<{account_id:string;collection_id:string}>`SELECT account_id,collection_id FROM mailbox_connections WHERE provider=${provider}`;
    for (const [message,subject,body,hours] of [
      [randomUUID(),"Fictional proof","Could you sign the fictional proof?",1],
      [olderMessage,"Earlier request","Please approve the contract by Friday.",2],
    ] as const) {
      const ciphertext = encrypt((yield* Content).key, [demo.o.tenant,scope.account_id,message,1].join("/"),
        {subject,body,redacted:true});
      yield* sql`INSERT INTO messages(tenant_id,account_id,id,thread_id,received_at,revision,payload,terms,projection_revision,projection_redacted)
        VALUES(${demo.o.tenant},${scope.account_id},${message},${message},now()-${hours}::int*interval '1 hour',1,${ciphertext},''::tsvector,1,true)`;
      yield* sql`INSERT INTO members(tenant_id,account_id,collection_id,message_id)
        VALUES(${demo.o.tenant},${scope.account_id},${scope.collection_id},${message})`;
    }
  }));
  const saved = {url:process.env.TRAINING_COLLECTOR_URL, token:process.env.TRAINING_COLLECTOR_TOKEN,
    mode:process.env.TRAINING_MODE, tenant:process.env.TRAINING_PERSONAL_TENANT_ID};
  process.env.TRAINING_MODE=mode;
  process.env.TRAINING_PERSONAL_TENANT_ID=demo.o.tenant;
  process.env.TRAINING_COLLECTOR_URL=url;
  process.env.TRAINING_COLLECTOR_TOKEN=env.TRAINING_COLLECTOR_TOKEN;
  const owner = createWorkspace(demo.o,demo.run,{gatewayPort:demo.port});
  for (const [k,v] of [["TRAINING_COLLECTOR_URL",saved.url],["TRAINING_COLLECTOR_TOKEN",saved.token],["TRAINING_MODE",saved.mode],["TRAINING_PERSONAL_TENANT_ID",saved.tenant]] as const)
    if (v === undefined) delete process.env[k]; else process.env[k]=v;
  await listen(owner.server,0);
  t.after(()=>owner.close());
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const base="http://127.0.0.1:"+portOf(owner.server);
  await page.goto(base+"/dashboard/settings");
  await page.getByLabel("Owner credential").fill(demo.o.token);
  await page.getByRole("button",{name:"Sign in"}).click();
  const opt = page.getByLabel("Allow me to contribute training examples");
  await opt.waitFor();
  assert.equal(await opt.isChecked(), false);
  assert.equal(await page.getByRole("button",{name:"Contribute an independent example"}).count(),0);
  await opt.check();
  await page.getByRole("button",{name:"Save training preference"}).click();
  await page.getByRole("button",{name:"Contribute an independent example"}).click();
  const text="Could you send the fictional budget by Friday?";
  await page.getByLabel("Text to share").fill(text);
  await page.getByLabel("What kind of email is this?").selectOption("correspondence");
  await page.getByLabel("Does it need your attention?").selectOption("attention");
  await page.getByLabel("What priority should the model assign?").selectOption("high");
  await page.getByLabel("What action should the model recommend?").selectOption("reply");
  await page.getByLabel(/I have permission/).check();
  await page.getByRole("button",{name:"Approve and send example"}).click();
  await page.getByRole("heading",{name:"Training example sent"}).waitFor();
  const receipt=await page.locator("#dialog-body code").innerText();
  await page.getByRole("button",{name:"Done",exact:true}).click();
  await page.getByRole("navigation").getByRole("link",{name:"Action Items",exact:true}).click();
  const frame = page.locator("#review-pane");
  await frame.getByRole("button",{name:/All mail/}).click();
  await frame.locator("#rows").getByRole("button",{name:/Fictional proof/}).click();
  await frame.getByRole("button",{name:"Label for training"}).click();
  await frame.locator("#dialog-content").getByText("Original proof subject").waitFor();
  await frame.locator("#dialog-content").getByText(/Fictional Studio/).waitFor();
  await frame.locator("#dialog-content .mail-render").getByText("Formatted proof").waitFor();
  const dialog = frame.getByRole("dialog");
  for (const [width,height] of [[1280,680],[724,502],[700,894],[390,680],[320,680]]) {
    await page.setViewportSize({width,height});
    assert.ok(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth + 1), "dialog overflows at width " + width);
    assert.ok(await dialog.locator("select, fieldset label").evaluateAll(controls => controls.every(control => {
      const bounds = control.closest("dialog")!.getBoundingClientRect();
      const rect = control.getBoundingClientRect();
      return rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right;
    })), "training selections clipped by the dialog at width " + width);
    for (const name of ["Close", "Review training text"]) {
      assert.ok(await dialog.getByRole("button", { name, exact:true }).evaluate(button => {
        const bounds = button.closest("dialog")!.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        return rect.left >= Math.max(0,bounds.left) && rect.right <= Math.min(innerWidth,bounds.right) &&
          rect.top >= Math.max(0,bounds.top) && rect.bottom <= Math.min(innerHeight,bounds.bottom);
      }), name + " clipped at width " + width);
    }
    assert.equal(await frame.getByLabel("Text to share").isVisible(),false);
    assert.ok(await frame.getByRole("button",{name:"Review training text"}).isVisible());
  }
  await frame.getByLabel("What kind of email is this?").selectOption("promotion");
  await frame.getByRole("radio",{name:"Uncertain",exact:true}).check();
  await frame.getByLabel("What priority should this email have?").selectOption("high");
  await frame.getByLabel("What action should the model recommend?").selectOption("reply");
  await frame.getByRole("button",{name:"Review training text"}).click();
  const editable = frame.getByLabel("Text to share");
  assert.match(await editable.inputValue(), /sign the fictional proof/);
  await editable.fill("An edited synthetic passage.");
  await frame.getByRole("button",{name:"Back",exact:true}).click();
  assert.equal(await frame.getByRole("radio",{name:"Uncertain"}).isChecked(),true);
  await frame.getByRole("button",{name:"Review training text"}).click();
  assert.equal(await editable.inputValue(),"An edited synthetic passage.");
  const actionsUrl = base + "/api/workspace/actions";
  await page.route(actionsUrl, async route => {
    if (route.request().postDataJSON().action !== "training.send") return route.continue();
    // Exercise both an undelivered request and a response lost after commit.
    if (mode === "personal") assert.equal((await route.fetch()).status(), 200);
    await route.fulfill({status:502, json:{code:"training_delivery_unconfirmed"}});
  });
  await frame.getByRole("button",{name:"Approve and send example"}).click();
  await dialog.getByText(/Delivery could not be confirmed/).waitFor();
  assert.equal(await editable.inputValue(),"An edited synthetic passage.");
  await page.unroute(actionsUrl);
  await frame.getByRole("button",{name:"Approve and send example"}).click();
  await frame.getByRole("heading",{name:mode === "personal" ? "Example already contributed" : "Training example sent"}).waitFor();
  const secondReceipt=await frame.locator("#dialog-content code").innerText();
  await dialog.getByRole("button",{name:"Close",exact:true}).click();
  await frame.getByRole("button",{name:"Update labels"}).click();
  const update = frame.getByRole("dialog",{name:"Update training labels"});
  await update.waitFor({timeout:5000});
  assert.equal(await update.getByLabel("What kind of email is this?").inputValue(), "promotion");
  assert.equal(await update.getByRole("radio",{name:"Uncertain",exact:true}).isChecked(), true);
  assert.equal(await update.getByLabel("What priority should this email have?").inputValue(), "high");
  assert.equal(await update.getByLabel("What action should the model recommend?").inputValue(), "reply");
  await update.getByLabel("What priority should this email have?").selectOption("medium");
  await update.getByRole("button",{name:"Review label changes"}).click();
  const approval = frame.getByRole("dialog",{name:"Review training example"});
  await approval.getByText("Marketing · Uncertain · Medium · Reply",{exact:true}).click();
  assert.ok(await approval.getByRole("button",{name:"Approve label update"}).isVisible());
  const approvalBox = (await approval.boundingBox())!;
  assert.ok(approvalBox.x > 0);
  await page.mouse.click(approvalBox.x / 2, approvalBox.y + approvalBox.height / 2);
  await approval.waitFor({state:"hidden",timeout:3000});
  await page.setViewportSize({width:1280,height:800});
  // A back-forward cache return resumes the same document after pagehide locked it.
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", {persisted:true}));
    window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted:true}));
  });
  await frame.locator('[data-view="all"][aria-pressed="true"]').waitFor();
  await frame.locator("#rows .row").first().waitFor();
  // Prime both current revisions, then change just the older card. The next
  // document must render the cached proof even while the changed card is held.
  await page.reload();
  await frame.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
  await demo.run(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE messages SET category_labels=ARRAY['appointment']::text[] WHERE id=${olderMessage}`;
  }));
  const fetchedCards: string[] = [];
  // Reload one card per page. The preview expands after the pointer is aimed,
  // while a different message is still loading in the queue.
  const nextPage = Promise.withResolvers<void>();
  const preview = Promise.withResolvers<void>();
  await page.route("**/v1/messages/list", async route => {
    const body = route.request().postDataJSON();
    if (body.thread) return route.continue();
    await route.continue({postData:JSON.stringify({...body,limit:1})});
  });
  await page.route("**/v1/review/cards", async route => {
    fetchedCards.push(...route.request().postDataJSON().map((r:{messageId:string}) => r.messageId));
    if (fetchedCards.includes(olderMessage))
      await nextPage.promise;
    await route.continue();
  });
  await page.route(actionsUrl, async route => {
    if (route.request().postDataJSON().action === "message.preview") await preview.promise;
    await route.continue();
  });
  await page.reload();
  await frame.locator('[data-view="all"][aria-pressed="true"]').waitFor();
  const rows = frame.locator("#rows");
  const proof = rows.getByRole("button",{name:/Fictional proof/});
  await proof.waitFor();
  const inspectProof = await proof.evaluateHandle(row => {
    const icon = row.querySelector("svg use")!;
    let mutations = 0;
    const observer = new MutationObserver(records => { mutations += records.length; });
    observer.observe(row, {attributes:true, characterData:true, childList:true, subtree:true});
    return () => {
      mutations += observer.takeRecords().length;
      observer.disconnect();
      return {mounted:row.isConnected, sameIcon:row.querySelector("svg use") === icon, mutations};
    };
  });
  try {
    const edit = frame.getByRole("button",{name:"Update labels"});
    await edit.scrollIntoViewIfNeeded();
    const box = (await edit.boundingBox())!;
    await page.mouse.move(box.x + box.width/2, box.y + box.height/2);
    preview.resolve();
    await frame.locator("#reader .mail-render").getByText("Formatted proof").waitFor();
    assert.equal(await rows.getAttribute("aria-busy"), "true");
    await page.mouse.down();
    await page.mouse.up();
    await update.waitFor({timeout:3000});
    assert.equal(await rows.getAttribute("aria-busy"), "true");
    assert.equal(await update.getByLabel("What kind of email is this?").inputValue(), "promotion");
    assert.equal(await update.getByRole("radio",{name:"Uncertain",exact:true}).isChecked(), true);
    assert.equal(await update.getByLabel("What priority should this email have?").inputValue(), "high");
    assert.equal(await update.getByLabel("What action should the model recommend?").inputValue(), "reply");
  } finally {
    preview.resolve();
    nextPage.resolve();
  }
  await frame.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
  assert.deepEqual(await inspectProof.evaluate(inspect => inspect()), {mounted:true, sameIcon:true, mutations:0});
  await inspectProof.dispose();
  assert.deepEqual(fetchedCards,[olderMessage], "Only the changed card should require hydration");
  assert.match(await rows.locator('[aria-current="true"]').innerText(), /Fictional proof/);
  await update.getByRole("button",{name:"Close",exact:true}).click();
  await page.unroute("**/v1/messages/list");
  await page.unroute("**/v1/review/cards");
  await page.unroute(actionsUrl);
  await frame.getByRole("button",{name:"Marketing",exact:true}).click();
  await frame.locator("#rows").getByRole("button",{name:/Fictional proof/}).click();
  await frame.getByText("Labeled by you · Marketing").waitFor();
  await frame.getByRole("button",{name:/^Uncertain/}).click();
  await frame.locator("#rows").getByRole("button",{name:/Fictional proof/}).click();
  await frame.getByText("Contributed",{exact:true}).waitFor();
  assert.equal(await frame.getByRole("button",{name:"Label for training"}).count(),0);
  let shared = 0;
  await page.route(actionsUrl, route => {
    if (route.request().postDataJSON().action === "training.send") shared++;
    return route.continue();
  });
  await frame.getByRole("button", { name: "Edit labels", exact: true }).click();
  await frame.getByRole("combobox", { name: "Topic" }).selectOption("order");
  await frame.getByRole("button", { name: "Apply labels" }).click();
  await frame.getByText("Edited in this tab · Order confirmation").waitFor();
  assert.equal(shared, 0);
  await page.unroute(actionsUrl);
  await frame.getByRole("button",{name:"View receipt"}).click();
  assert.equal(await frame.locator("#dialog-content code").innerText(),secondReceipt);
  await frame.getByRole("dialog").getByRole("button", {name:"Close", exact:true}).click();
  await frame.getByRole("button",{name:"Update labels"}).click();
  await update.waitFor();
  assert.equal(await update.getByLabel("What kind of email is this?").inputValue(), "promotion");
  assert.equal(await update.getByLabel("What priority should this email have?").inputValue(), "high");
  await update.getByLabel("What priority should this email have?").selectOption("low");
  await update.getByLabel("What action should the model recommend?").selectOption("archive");
  await update.getByRole("button",{name:"Review label changes"}).click();
  const relabel = page.waitForRequest(request => request.url() === actionsUrl &&
    request.method() === "POST" && request.postDataJSON().action === "training.send");
  await frame.getByRole("button",{name:"Approve label update"}).click();
  assert.equal(Object.hasOwn((await relabel).postDataJSON(), "input"), false);
  await frame.getByRole("heading",{name:"Training labels updated"}).waitFor();
  assert.equal(await frame.locator("#dialog-content code").innerText(),secondReceipt);
  await dialog.getByRole("button",{name:"Close",exact:true}).click();
  await page.getByRole("navigation").getByRole("link",{name:"Workspace settings",exact:true}).click();
  await opt.uncheck();
  await page.getByRole("button",{name:"Save training preference"}).click();
  await page.getByRole("button",{name:"Contribute an independent example"}).waitFor({state:"detached"});
  const headers={"x-semality-dataset":mode === "personal" ? "personal:"+demo.o.tenant : "shared",authorization:"Bearer "+env.TRAINING_COLLECTOR_TOKEN,"content-type":"application/json","idempotency-key":receipt};
  const repeat=(input:string)=> fetch(url,{method:"POST",headers,body:JSON.stringify({input,label:"attention",
    emailType:"correspondence",priority:"high",action:"reply",labels:["category:correspondence","priority:high","action:reply"]})});
  assert.equal((await repeat(text)).status,200);
  assert.equal((await fetch(url, {method:"HEAD",headers:{...headers,"x-semality-dataset":"personal:"+randomUUID()}})).status,403);
  assert.equal((await repeat("changed")).status,409);
  assert.ok(!(await readFile(env.TRAINING_DB)).includes(Buffer.from(text)));
  const run=(...args:string[]) => execFileSync(process.execPath,["scripts/training-collector.ts",...args],{env});
  run("export",join(dir,"rows.jsonl"));
  assert.deepEqual((await readFile(join(dir,"rows.jsonl"),"utf8")).trim().split("\n").map(line => JSON.parse(line)),
    [{input:text,attention:"attention",category:"correspondence",priority:"high",action:"reply",labels:["category:correspondence","priority:high","action:reply"]},
     {input:"An edited synthetic passage.",attention:"uncertain",category:"promotion",priority:"low",action:"archive",labels:["category:promotion","priority:low","action:archive"]}]);
  run("delete",secondReceipt);
  run("delete",receipt);
  run("export",join(dir,"empty.jsonl"));
  assert.equal(await readFile(join(dir,"empty.jsonl"),"utf8"),"");
});
