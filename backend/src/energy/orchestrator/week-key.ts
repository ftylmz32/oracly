/**
 * D-207 — weekly free-right period key (PO §4): a week starts on Monday
 * 00:00 Europe/Istanbul. The key is the local Monday date, `W2026-12-07`.
 *
 * Only the server clock decides the key; it is computed once, when the right
 * is reserved, and stored on the spend decision. Commit / release never
 * recompute it, so an operation started on Sunday night and settled on Monday
 * stays bound to the week it was reserved in.
 *
 * The local calendar date comes from the platform time-zone database
 * (`Intl.DateTimeFormat`). If that is not available or does not resolve the
 * zone, the key is `unavailable` (fail closed). There is deliberately no fixed
 * UTC-offset fallback.
 */
import { SpendError } from './spend-decision-model.js';

export const WEEK_TIME_ZONE = 'Europe/Istanbul';

export type LocalDateFormatterFactory = () => Pick<Intl.DateTimeFormat, 'formatToParts' | 'resolvedOptions'>;

const ACCEPTED_ZONE_NAMES: ReadonlySet<string> = new Set([WEEK_TIME_ZONE, 'Asia/Istanbul']);

export const defaultLocalDateFormatter: LocalDateFormatterFactory = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: WEEK_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Week key of `nowMs` (server time). Throws `SpendError('unavailable')` when the zone cannot be resolved. */
export function istanbulWeekKey(nowMs: number, makeFormatter: LocalDateFormatterFactory = defaultLocalDateFormatter): string {
  const check = istanbulLocalMidnight(nowMs, makeFormatter);
  // Monday = 0 ... Sunday = 6.
  const sinceMonday = (check.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(check.getUTCFullYear(), check.getUTCMonth(), check.getUTCDate() - sinceMonday));
  return `W${monday.toISOString().slice(0, 10)}`;
}

/**
 * D-208 — local calendar day key `D2026-12-09` (Europe/Istanbul) for the
 * global, identity-free daily counter of free readings. Same fail-closed rules
 * as the week key.
 */
export function istanbulDayKey(nowMs: number, makeFormatter: LocalDateFormatterFactory = defaultLocalDateFormatter): string {
  return `D${istanbulLocalMidnight(nowMs, makeFormatter).toISOString().slice(0, 10)}`;
}

function istanbulLocalMidnight(nowMs: number, makeFormatter: LocalDateFormatterFactory): Date {
  if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs) || nowMs < 0) throw new SpendError('unavailable');
  let year: number;
  let month: number;
  let day: number;
  try {
    const formatter = makeFormatter();
    if (!ACCEPTED_ZONE_NAMES.has(formatter.resolvedOptions().timeZone)) throw new Error('time_zone_not_resolved');
    const parts = formatter.formatToParts(new Date(nowMs));
    const part = (type: string) => {
      const found = parts.filter((p) => p.type === type);
      if (found.length !== 1 || !/^\d+$/.test(found[0].value)) throw new Error('date_part_missing');
      return Number(found[0].value);
    };
    year = part('year');
    month = part('month');
    day = part('day');
  } catch (error) {
    throw new SpendError('unavailable', error);
  }
  const localMidnight = Date.UTC(year, month - 1, day);
  const check = new Date(localMidnight);
  if (!Number.isFinite(localMidnight) || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new SpendError('unavailable');
  }
  return check;
}
