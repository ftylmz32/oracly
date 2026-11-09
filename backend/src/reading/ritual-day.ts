/** Ritual allowance day. Europe/Istanbul stays UTC+3 all year. */
export function turkeyDayKey(date: Date): string {
  return new Date(date.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
