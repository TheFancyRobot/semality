import assert from "node:assert/strict";
import { test } from "node:test";
import { nextReportOccurrence, renderReportPrompt, reportCalendar, reportDefinition } from "../src/tasks/report-definition.ts";

test("weekly preview uses the same local week across daylight saving and a retry", () => {
  const definition = reportDefinition({
    name: "Weekly bills",
    accountId: "9b9e863a-1013-4a90-a4b2-365216ec8b24",
    days: 60, timezone: "America/Chicago", folders: ["INBOX"], enabled: true,
    schedule: { weekday: 1, time: "00:15" },
    steps: ["Bills from {{ run.week.monday }} to {{ run.week.sunday }}",
      "Check {{ steps.find_bills.output.bills }}"],
  });
  const before = nextReportOccurrence(definition, "2026-03-01T00:00:00Z")!;
  const after = nextReportOccurrence(definition, before)!;
  assert.equal(before, "2026-03-02T06:15:00Z");
  assert.equal(after, "2026-03-09T05:15:00Z");
  const preview = reportCalendar(definition, after);
  const retry = JSON.parse(JSON.stringify(preview));
  assert.equal(renderReportPrompt(definition.steps[0], retry), "Bills from 2026-03-09 to 2026-03-15");
  assert.equal(renderReportPrompt(definition.steps[1], retry, [{ amount: "$48.27" }]), 'Check [{"amount":"$48.27"}]');
  assert.throws(() => renderReportPrompt("{% render 'private' %}", preview), { code: "invalid_report_variable" });
  assert.throws(() => renderReportPrompt("{{ steps.check_updates.output.bills }}", preview), { code: "invalid_report_variable" });
});

test("weekly schedules choose one occurrence during a repeated hour", () => {
  const definition = reportDefinition({
    name: "Weekly bills", accountId: "9b9e863a-1013-4a90-a4b2-365216ec8b24",
    days: 60, timezone: "America/Chicago", folders: null, enabled: true,
    schedule: { weekday: 7, time: "01:30" }, steps: ["Find bills"],
  });
  const repeated = nextReportOccurrence(definition, "2026-10-31T00:00:00Z")!;
  assert.equal(repeated, "2026-11-01T06:30:00Z");
  assert.equal(nextReportOccurrence(definition, repeated), "2026-11-08T07:30:00Z");
});
