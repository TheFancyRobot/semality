// A history limit is an inclusive UTC calendar date, fixed until the owner edits it.
export function validHistoryDate(value: string, now = new Date()): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-"))
    return false;
  const instant = Date.parse(value + "T00:00:00Z");
  return (
    Number.isFinite(instant) &&
    new Date(instant).toISOString().slice(0, 10) === value &&
    instant <= now.getTime()
  );
}

export function historyStartForDays(days: number, now = new Date()): string {
  if (!Number.isInteger(days) || days < 1 || days > 36500)
    throw new RangeError("Invalid history day count");
  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - days + 1);
  return start.toISOString().slice(0, 10);
}
