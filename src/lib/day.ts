// ─── The Analytics Day ───────────────────────────────────────────────────────
// A day is a Riyadh calendar day: a fixed UTC+3, no daylight saving. The visitor
// hash rotates on it and the daily rollup closes it, so a closed day holds one
// hash per visitor. This is its only definition.

const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The day (`YYYY-MM-DD`) the instant `at` (epoch ms) falls in. */
export function dayOf(at: number): string {
  return new Date(at + RIYADH_OFFSET_MS).toISOString().slice(0, 10);
}

/** The instant (epoch ms) `day` begins. */
export function dayStart(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) - RIYADH_OFFSET_MS;
}

export function addDays(day: string, days: number): string {
  return dayOf(dayStart(day) + days * DAY_MS);
}

/** The same date `months` earlier, or that month's last day where it is shorter. */
export function monthsBefore(day: string, months: number): string {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(year, month - 1 - months, 1));
  const lastDate = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date, lastDate));
  return target.toISOString().slice(0, 10);
}
