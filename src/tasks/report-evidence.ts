import { createHash } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { Content } from "../services.ts";
import { decrypt } from "../privacy.ts";
import { reportMessageScope, searchForReport, type ReportExecution, type ReportSearchScope } from "../search.ts";
import type { ReportCalendar } from "./report-definition.ts";

export type SourceVersion = { id: string; revision: number; digest: string };
export type Evidence = {
  source: SourceVersion;
  receivedAt: string;
  subject: string;
  text: string;
  clipped: boolean;
};
type SourceRow = {
  id: string;
  revision: number;
  received: string;
  deadline: string | null;
  payload: string;
};
const version = (row: SourceRow): SourceVersion => ({
  id: row.id,
  revision: row.revision,
  digest: createHash("sha256").update(row.payload).digest("hex"),
});

function scopedRows(scope: ReportSearchScope, calendar: ReportCalendar, ids: readonly string[], lock = false) {
  return Effect.gen(function* () {
    if (!ids.length) return [];
    const db = yield* SqlClient.SqlClient;
    return yield* db<SourceRow>`SELECT m.id,m.revision,m.received_at::text AS received,m.payload,m.retention_until::text AS deadline FROM messages m
      WHERE ${reportMessageScope(db, scope)} AND m.id IN ${db.in(ids)}
        AND m.received_at >= ${calendar.received.start}::timestamptz
        AND m.received_at < ${calendar.received.end}::timestamptz
      ORDER BY m.id ${lock ? db`FOR SHARE OF m` : db``}`;
  });
}

export const checkReportSources = (
  scope: ReportSearchScope,
  calendar: ReportCalendar,
  snapshot: readonly SourceVersion[],
  lock = false,
) =>
  Effect.gen(function* () {
    const rows = yield* scopedRows(scope, calendar, snapshot.map((source) => source.id), lock);
    const expected = new Map(snapshot.map((source) => [source.id, source]));
    if (rows.length !== snapshot.length || rows.some((row) => {
      const previous = expected.get(row.id);
      const current = version(row);
      return previous?.revision !== current.revision || previous.digest !== current.digest;
    })) return yield* failure(409, "report_source_changed");
    const deadlines = rows.flatMap(row => row.deadline ? [Date.parse(row.deadline)] : []);
    return deadlines.length ? new Date(Math.min(...deadlines)).toISOString() : null;
  });

export const reportEvidence = (scope: ReportSearchScope, calendar: ReportCalendar, ids: readonly string[]) =>
  Effect.gen(function* () {
    const { key } = yield* Content;
    const rows = yield* scopedRows(scope, calendar, ids);
    // A concurrent withdrawal between ranking and reading should never produce
    // a report claiming to have checked all of its sources.
    if (rows.length !== ids.length) return yield* failure(409, "report_source_changed");
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id): Evidence => {
      const row = byId.get(id)!;
      const clean = decrypt(key, [scope.tenantId, scope.accountId, id, row.revision].join("/"), row.payload);
      if (clean.redacted !== true) throw failure(409, "report_source_changed");
      return {
        source: version(row), receivedAt: new Date(row.received).toISOString(),
        subject: clean.subject.slice(0, 180), text: clean.body.slice(0, 600),
        clipped: clean.body.length > 600 || clean.subject.length > 180,
      };
    });
  });

export const reportSearch = (
  scope: ReportExecution,
  calendar: ReportCalendar,
  query: string,
  mode: "keyword" | "hybrid",
) => searchForReport(scope, { query: query.trim().slice(0, 512), mode, receivedRange: calendar.received, limit: 12 });
