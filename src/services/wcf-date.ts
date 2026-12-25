/**
 * @fileoverview Shared decoder for WCF JSON date strings (`/Date(ms±offset)/`) emitted by
 * the WSDOT Traffic and WSF Ferry APIs. Centralizes ISO 8601 conversion, the
 * .NET `DateTime.MinValue` sentinel, and the Pacific wall-clock form of a decoded instant,
 * so every mapper handles upstream dates identically.
 * @module services/wcf-date
 */

import { nonBlank } from '@/services/text-field.js';

/** Decoded dates before this year are treated as the .NET `DateTime.MinValue` "no timestamp" sentinel. */
const MIN_VALID_YEAR = 1900;

/** WCF JSON date literal: `/Date(ms)/` or `/Date(ms±HHMM)/`. */
const WCF_DATE = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/;

/**
 * Pacific wall-clock parts of an instant from the `America/Los_Angeles` zone rules, so the result
 * never depends on the process `TZ` (the production image runs in UTC). `h23` renders midnight as 00.
 */
const PACIFIC = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'longOffset',
});

/**
 * An ISO 8601 date-time that carries its own zone designator, seconds and fraction optional. A
 * zoneless value would be read in the process time zone, so it is not taken as an instant.
 */
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?<seconds>:\d{2}(?<fraction>\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Caller-supplied ISO 8601 date or date-time accepted by Pacific timestamp parsers:
 * `YYYY-MM-DD`, `YYYY-MM-DDTHH:mm[:ss[.fff...]][Z|±HH:MM|±HHMM]` (space separator and lowercase
 * `t`/`z` allowed). Bounded fixed-width tokens only — linear on any input.
 */
const ISO_CALLER_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}:?\d{2})?)?$/;

/** Pacific UTC offsets in minutes, tried PDT first so fall-back ambiguous times pick the first occurrence. */
const PACIFIC_OFFSET_MINUTES = [-420, -480] as const;

/**
 * Reports whether a raw upstream date value is a WCF JSON date representing the .NET
 * `DateTime.MinValue` "no timestamp" sentinel (UTC year before 1900, e.g.
 * `/Date(-62135568000000-0800)/`). Absent, null, blank, non-WCF, or unparseable values return
 * `false` so sparse payloads omitting a timestamp are never mistaken for the sentinel.
 */
export function isWcfMinValue(raw: string | null | undefined): boolean {
  const value = nonBlank(raw);
  if (value == null) return false;
  const match = WCF_DATE.exec(value);
  if (!match) return false;
  const date = new Date(Number(match[1]));
  return !Number.isNaN(date.getTime()) && date.getUTCFullYear() < MIN_VALID_YEAR;
}

/**
 * Decode a WCF JSON date string (`/Date(ms±offset)/`) to an ISO 8601 UTC string.
 *
 * - `null` / `undefined`, or a blank or whitespace-only string → `undefined` (the {@link nonBlank}
 *   rule every upstream string follows); a populated value is trimmed before decoding.
 * - A value that doesn't match the WCF pattern is returned as-is (already ISO, or unknown shape).
 * - `.NET DateTime.MinValue` (year 0001, e.g. `/Date(-62135568000000-0800)/`) is WSDOT's
 *   "no timestamp" sentinel and decodes to `undefined`, so callers omit the field rather than
 *   surfacing a year-0001 date.
 */
export function decodeWcfDate(raw: string | null | undefined): string | undefined {
  const value = nonBlank(raw);
  if (value == null) return;
  const match = WCF_DATE.exec(value);
  if (!match) return value;
  const date = new Date(Number(match[1]));
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < MIN_VALID_YEAR) return;
  return date.toISOString();
}

/**
 * Spread-ready ISO date field. Decodes a WCF date and returns `{ [key]: iso }`, or `{}` when the
 * value is absent, blank, or the MinValue sentinel — so the field is omitted from the normalized
 * object.
 *
 * @example
 * return { ...wcfDateField('dateUpdated', p.DateUpdated) };
 */
export function wcfDateField<K extends string>(
  key: K,
  raw: string | null | undefined,
): Record<K, string> | Record<string, never> {
  const iso = decodeWcfDate(raw);
  return iso == null ? {} : ({ [key]: iso } as Record<K, string>);
}

/**
 * The Pacific wall-clock parts of an instant, keyed by `Intl` part type: `year`, `month`, `day`,
 * `hour` (00–23), `minute`, `second`, and `timeZoneName` (`GMT-08:00`).
 */
export function pacificParts(ms: number): Record<string, string> {
  return Object.fromEntries(PACIFIC.formatToParts(ms).map((p) => [p.type, p.value]));
}

/**
 * The Pacific wall-clock form of an ISO 8601 instant, with its UTC offset and the precision the
 * input carries: `2026-11-05T13:30:00.000Z` → `2026-11-05T05:30:00.000-08:00`. The offset follows
 * the zone's DST rules for that instant. `undefined` when the value is not an ISO 8601 date-time
 * with a zone designator, or names no real instant.
 */
export function toPacificTime(iso: string): string | undefined {
  const match = ISO_INSTANT.exec(iso);
  const ms = match ? Date.parse(iso) : Number.NaN;
  if (!match || Number.isNaN(ms)) return;
  const at = pacificParts(ms);
  const { seconds, fraction = '' } = match.groups ?? {};
  const clock =
    seconds === undefined
      ? `${at.hour}:${at.minute}`
      : `${at.hour}:${at.minute}:${at.second}${fraction}`;
  // longOffset renders as "GMT-08:00"; the offset is what follows the prefix.
  return `${at.year}-${at.month}-${at.day}T${clock}${at.timeZoneName?.slice(3)}`;
}

/**
 * {@link wcfDateField} with the Pacific wall-clock sibling beside it:
 * `{ [key]: utc, [`${key}Local`]: pacific }`. Both are omitted when the value is absent, blank, or
 * the MinValue sentinel; the sibling alone is omitted when the decoded value is not an instant
 * ({@link toPacificTime}), such as an unrecognized upstream shape passed through as-is.
 *
 * @example
 * return { ...wcfDateFieldWithLocal('departureTime', s.DepartingTime) };
 */
export function wcfDateFieldWithLocal<K extends string>(
  key: K,
  raw: string | null | undefined,
): Partial<Record<K | `${K}Local`, string>> {
  const utc = decodeWcfDate(raw);
  if (utc == null) return {};
  const local = toPacificTime(utc);
  return { [key]: utc, ...(local != null && { [`${key}Local`]: local }) } as Partial<
    Record<K | `${K}Local`, string>
  >;
}

/**
 * Parse a caller-supplied ISO 8601 date or date-time string to epoch milliseconds.
 *
 * - Accepts `YYYY-MM-DD`, `YYYY-MM-DDTHH:mm[:ss[.fff...]][Z|±HH:MM|±HHMM]` (space separator and
 *   lowercase `t`/`z` allowed; surrounding whitespace trimmed).
 * - Rejects nonexistent calendar dates (e.g. `2026-02-30`), out-of-range clock/offset fields,
 *   and years before 1900 (returns `undefined`).
 * - Values with an explicit `Z` or `±HH:MM` offset resolve to that exact UTC instant.
 * - Zoneless values (including date-only `YYYY-MM-DD`, taken as `00:00:00`) are interpreted in
 *   `America/Los_Angeles`, independent of process `TZ`: fall-back ambiguous times resolve to the
 *   first (PDT) occurrence, and spring-forward nonexistent gap times advance by one hour.
 */
export function parsePacificDateTime(raw: string): number | undefined {
  const value = nonBlank(raw);
  if (value == null) return;
  const match = ISO_CALLER_DATE_TIME.exec(value);
  if (!match) return;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const frac = match[7];
  const msPart = frac !== undefined ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0;
  const zone = match[8];

  if (
    year < MIN_VALID_YEAR ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return;
  }

  // Verify the calendar date exists (e.g. rejects 2026-02-29 and 2026-04-31).
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second, msPart));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return;
  }
  const baseUtcMs = check.getTime();

  if (zone !== undefined) {
    if (zone === 'Z' || zone === 'z') return baseUtcMs;
    const sign = zone.startsWith('-') ? -1 : 1;
    const digits = zone.slice(1).replaceAll(':', '');
    const offH = Number(digits.slice(0, 2));
    const offM = Number(digits.slice(2, 4));
    if (offH > 23 || offM > 59) return;
    const offsetMinutes = sign * (offH * 60 + offM);
    return baseUtcMs - offsetMinutes * 60_000;
  }

  // Zoneless wall-clock time in America/Los_Angeles: try PDT (-07:00) then PST (-08:00).
  const expectedDate = `${match[1]}-${match[2]}-${match[3]}`;
  for (const offsetMinutes of PACIFIC_OFFSET_MINUTES) {
    const candidateMs = baseUtcMs - offsetMinutes * 60_000;
    const at = pacificParts(candidateMs);
    if (
      `${at.year}-${at.month}-${at.day}` === expectedDate &&
      Number(at.hour) === hour &&
      Number(at.minute) === minute &&
      Number(at.second) === second
    ) {
      return candidateMs;
    }
  }

  // Spring-forward nonexistent wall-clock hour (02:00–02:59 on March DST Sunday):
  // interpret at the preceding standard offset (-08:00), advancing into 03:00–03:59 PDT.
  return baseUtcMs - -480 * 60_000;
}

/**
 * Format an epoch-ms instant as WSDOT's Pacific wall-clock query parameter (`MM/DD/YYYY HH:mm:ss`)
 * in `America/Los_Angeles`, independent of process `TZ`.
 */
export function formatWsdotPacificDateTime(ms: number): string {
  const at = pacificParts(ms);
  return `${at.month}/${at.day}/${at.year} ${at.hour}:${at.minute}:${at.second}`;
}

/**
 * Format an epoch-ms instant as an ISO 8601 string with its `America/Los_Angeles` UTC offset at
 * second precision (`2026-12-24T07:00:38-08:00`), independent of process `TZ`.
 */
export function formatPacificIso(ms: number): string {
  const at = pacificParts(ms);
  return `${at.year}-${at.month}-${at.day}T${at.hour}:${at.minute}:${at.second}${at.timeZoneName?.slice(3)}`;
}
