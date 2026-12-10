/// <reference lib="esnext.temporal" />
import { Schema } from "effect";
import { failure } from "../errors.ts";

const prompt = Schema.String.check(Schema.isBetweenLength(1, 2400));
const days = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 }));
const folderId = Schema.String.check(Schema.isBetweenLength(1, 2048));
const Definition = Schema.Struct({
  name: Schema.String.check(Schema.isBetweenLength(1, 80)),
  accountId: Schema.String.check(Schema.isUUID()),
  folders: Schema.NullOr(Schema.Array(folderId).check(Schema.isBetweenLength(1, 64))),
  days,
  timezone: Schema.String.check(Schema.isBetweenLength(1, 100)),
  schedule: Schema.NullOr(Schema.Struct({
    weekday: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 })),
    time: Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/)),
  })),
  steps: Schema.Array(prompt).check(Schema.isBetweenLength(1, 2)),
  enabled: Schema.Boolean,
});
export type ReportDefinition = typeof Definition.Type;
export const reportTemplate = {
  name: "Bills due this week",
  days: 60,
  schedule: { weekday: 1, time: "08:00" },
  steps: [
    "Find bills due and payments scheduled from {{ run.week.monday }} through {{ run.week.sunday }}. Include earlier days in the week. Find the exact biller, amount, date, invoice reference and source.",
    "For each bill found in step 1, check for a later matching confirmation, failure or correction. Use the latest supported status and cite the update.",
  ],
};

export function reportDefinition(input: unknown): ReportDefinition {
  try {
    const d = Schema.decodeUnknownSync(Definition)(input, { onExcessProperty: "error" });
    if (!d.name.trim() || d.steps.some((step) => !step.trim())) throw Error();
    if (!Intl.supportedValuesOf("timeZone").includes(d.timezone))
      new Intl.DateTimeFormat("en", { timeZone: d.timezone });
    if (/^[+-]/.test(d.timezone)) throw Error();
    const trial = reportCalendar(d, "2026-12-03T16:00:00Z");
    renderReportPrompt(d.steps[0], trial);
    if (d.steps[1]) renderReportPrompt(d.steps[1], trial, []);
    return { ...d, name: d.name.trim(), folders: d.folders && [...new Set(d.folders)].sort() };
  } catch {
    throw failure(400, "invalid_report_definition");
  }
}

export function reportCalendar(definition: ReportDefinition, occurrence: string) {
  const instant = Temporal.Instant.from(occurrence);
  const local = instant.toZonedDateTimeISO(definition.timezone);
  const date = local.toPlainDate();
  const monday = date.subtract({ days: date.dayOfWeek - 1 });
  return {
    at: instant.toString(),
    date: date.toString(),
    timezone: definition.timezone,
    week: { monday: monday.toString(), sunday: monday.add({ days: 6 }).toString() },
    received: {
      start: local.subtract({ days: definition.days }).toInstant().toString(),
      end: instant.toString(),
    },
  };
}
export type ReportCalendar = ReturnType<typeof reportCalendar>;

export function nextReportOccurrence(definition: ReportDefinition, after: string) {
  if (!definition.schedule) return null;
  const now = Temporal.Instant.from(after);
  const local = now.toZonedDateTimeISO(definition.timezone);
  const weekday = definition.schedule.weekday;
  const first = local.toPlainDate().add({ days: (weekday - local.dayOfWeek + 7) % 7 });
  const time = Temporal.PlainTime.from(definition.schedule.time);
  const occurrence = (day: typeof first) =>
    day.toZonedDateTime({ timeZone: definition.timezone, plainTime: time }).toInstant();
  const candidate = occurrence(first);
  return (Temporal.Instant.compare(candidate, now) > 0
    ? candidate
    : occurrence(first.add({ days: 7 }))).toString();
}

// The pilot exposes Liquid's output syntax for these variables. Restricting
// it to a fixed vocabulary also keeps templates independent of files and I/O.
export function renderReportPrompt(prompt: string, run: ReportCalendar, bills?: readonly unknown[]) {
  const variables: Record<string, string> = {
    "run.date": run.date,
    "run.week.monday": run.week.monday,
    "run.week.sunday": run.week.sunday,
    "run.received.start": run.received.start,
    "run.received.end": run.received.end,
    ...(bills && { "steps.find_bills.output.bills": JSON.stringify(bills) }),
  };
  return prompt.split(/(\{\{[^{}]*\}\})/g).map((part, index) => {
    if (index % 2 === 0) {
      if (/\{\{|\}\}|\{%|%\}/.test(part)) throw failure(400, "invalid_report_variable");
      return part;
    }
    const key = part.slice(2, -2).trim();
    if (!Object.hasOwn(variables, key)) throw failure(400, "invalid_report_variable");
    return variables[key];
  }).join("");
}
