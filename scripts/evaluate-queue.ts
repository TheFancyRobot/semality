import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { mailboxStatus } from "../src/mailbox-sync.ts";
import { openDashboardDemo } from "./dashboard-demo.ts";
import { latency } from "./mailbox-benchmark.ts";
import { reviewSamples } from "./review-samples.ts";

const rest = Promise.withResolvers<void>();
const demo = await openDashboardDemo(0, { fixtureAttention: true, resumeImport: rest.promise });
try {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, timezoneId: "America/Chicago" });
    const base = "http://127.0.0.1:" + demo.port;
    let outside = 0, errors = 0;
    page.on("request", r => { if (new URL(r.url()).hostname !== "127.0.0.1") outside++; });
    page.on("pageerror", () => errors++);
    page.on("response", r => { if (r.status() >= 500) errors++; });
    page.setDefaultTimeout(15_000);
    const nav = (name: string) => page.getByRole("navigation").getByRole("link", { name, exact: true }).click();
    const review = page.locator("#review-pane");
    const visible = async (partial: boolean) => {
      await review.locator('#rows[aria-busy="false"]').getByRole("button", { name: /Field guide cover approval/ }).waitFor();
      await review.locator("#coverage-status").filter({ hasText: partial ? "Partial coverage" : "Window covered" }).waitFor();
    };
    const reopen = async (partial: boolean) => {
      const times = [];
      for (let i = 0; i < 20; i++) {
        await nav("Overview");
        await page.getByRole("heading", { name: "Workspace overview" }).waitFor();
        const start = performance.now();
        await nav("Action Items");
        await visible(partial);
        times.push(performance.now() - start);
      }
      return latency(times);
    };
    const start = performance.now();
    await page.goto(base + "/dashboard/");
    await page.getByRole("link", { name: /Open Action Items/ }).click();
    const secret = randomBytes(24).toString("base64url");
    await review.getByLabel("Review passphrase", { exact: true }).fill(secret);
    await review.getByLabel("Confirm passphrase").fill(secret);
    const setup = performance.now();
    await review.getByRole("button", { name: "Create encryption key" }).click();
    await visible(true);
    const first = performance.now();
    const during = await reopen(true);
    rest.resolve();
    const resumed = performance.now();
    while ((await demo.run(mailboxStatus))[0].sync_state !== "idle") {
      assert.ok(performance.now() - resumed < 15_000, "The fixture import did not finish");
      await delay(50);
    }
    await review.getByRole("button", { name: "Refresh", exact: true }).click();
    await visible(false);
    const completed = performance.now();
    const after = await reopen(false);
    console.log(JSON.stringify({ corpus: "dashboard-demo-v1", messages: reviewSamples.length,
      chromium: browser.version(), startToRequestMs: Math.round(first - start),
      keyToRequestMs: Math.round(first - setup), resumeToCoverageMs: Math.round(completed - resumed),
      during, after, errors, outside }));
    assert.equal(errors, 0);
    assert.equal(outside, 0);
  } finally {
    await browser.close();
  }
} finally {
  rest.resolve();
  await demo.close();
}
