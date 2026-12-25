/**
 * @fileoverview WSF (Washington State Ferries) API service — terminals, routes,
 * schedules, fares, vessel locations, vessel history, terminal space, and alerts.
 * @module services/ferry/ferry-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { getServerConfig } from '@/config/server-config.js';
import { htmlTextField, nonBlank, nonBlankHtml, textField } from '@/services/text-field.js';
import {
  decodeWcfDate,
  pacificParts,
  parsePacificDateTime,
  toPacificTime,
  wcfDateFieldWithLocal,
} from '@/services/wcf-date.js';
import {
  assertDegradableUpstreamError,
  callDeadline,
  type ExpectedJsonShape,
  fetchUpstreamJson,
  scrubCredentials,
  upstreamFailureDetail,
} from '@/services/wsdot-http.js';
import type {
  CancelledSailing,
  FareLineItem,
  FareTerminalCombo,
  FerryAlert,
  FerryFares,
  FerryRoute,
  FerrySchedule,
  FerryTerminal,
  RawFareLineItem,
  RawFareTerminalCombo,
  RawFerryAlert,
  RawFerryRoute,
  RawFerrySchedule,
  RawFerryTerminal,
  RawSailing,
  RawTerminalPair,
  RawTerminalSailingSpace,
  RawTimeAdjustment,
  RawVesselHistoryEntry,
  RawVesselLocation,
  Sailing,
  TerminalPair,
  TerminalSailingSpace,
  VesselHistoryOptions,
  VesselHistoryResult,
  VesselHistorySailing,
  VesselLocation,
} from './types.js';

const BASE_URL = 'https://www.wsdot.wa.gov/Ferries/API';
const SERVICE = 'WSF Ferry API';

/** Maximum inclusive calendar-day span accepted by {@link FerryApiService.getVesselHistory}. */
export const MAX_VESSEL_HISTORY_DAYS = 31;

/** Maximum length, in characters, accepted for a vessel name filter. */
const MAX_VESSEL_NAME_LENGTH = 200;

const MS_PER_DAY = 86_400_000;

/**
 * Live-verified mapping from WSF numeric `TerminalID` (`Terminals/rest/terminallocations`) to the
 * legacy/short terminal names emitted in `Vessels/rest/vesselhistory` `Departing` and `Arriving`
 * fields (e.g. `"Colman"` for Seattle 7, `"Keystone"` for Coupeville 11, `"Pt. Defiance"` for
 * Point Defiance 16, and stripped `" Island"` on island terminals). Covers all 19 active WSF
 * terminals plus suspended international terminal Sidney B.C. (19).
 */
export const VESSEL_HISTORY_TERMINAL_NAMES: ReadonlyMap<number, readonly string[]> = new Map([
  [1, ['Anacortes']],
  [3, ['Bainbridge']],
  [4, ['Bremerton']],
  [5, ['Clinton']],
  [7, ['Colman']],
  [8, ['Edmonds']],
  [9, ['Fauntleroy']],
  [10, ['Friday Harbor']],
  [11, ['Keystone']],
  [12, ['Kingston']],
  [13, ['Lopez']],
  [14, ['Mukilteo']],
  [15, ['Orcas']],
  [16, ['Pt. Defiance']],
  [17, ['Port Townsend']],
  [18, ['Shaw']],
  [19, ['Sidney', 'Sidney B.C.']],
  [20, ['Southworth']],
  [21, ['Tahlequah']],
  [22, ['Vashon']],
]);

/** Most `terminalsandmatesbyroute` lookups one routes call keeps in flight. */
const PAIR_LOOKUP_CONCURRENCY = 5;

/** WSF route ID for the multi-stop Anacortes / San Juan Islands route. */
const ROUTE_ID_SAN_JUANS = 9;

/** Fixed PST (`-08:00`) offset in ms used by WSF's 1900-01-01 `TimeToAdj` wall-clock sentinel. */
const FIXED_PST_OFFSET_MS = 8 * 3_600_000;

/**
 * Pacific hour (0–23) before which a remaining-sailings query for today also reads the previous
 * service day's schedule. WSF's service day runs past midnight — the latest such departure in the
 * Fall 2026 and Winter 2027 seasons is 02:10 (Seattle → Bainbridge, weekend and holiday service
 * days), the earliest morning one 04:05 — and WSF drops the previous day from its dated window at
 * 03:00, after which a request for it is rejected. So this bounds the extra request, not
 * correctness: nothing departs between 02:10 and 04:05 for a later hour to reach.
 */
export const PREVIOUS_SERVICE_DAY_CUTOFF_HOUR = 3;

/** The Pacific calendar date (`YYYY-MM-DD`) and hour (0–23) at an instant. */
function pacificClock(at: number): { date: string; hour: number } {
  const part = pacificParts(at);
  return { date: `${part.year}-${part.month}-${part.day}`, hour: Number(part.hour) };
}

/** Shift a `YYYY-MM-DD` calendar date by `deltaDays` days. */
function shiftDate(date: string, deltaDays: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

/** Parse WSF's numeric `CrossingTime` string into an integer minute count, or `undefined`. */
function parseCrossingTime(raw: string | null | undefined): number | undefined {
  const trimmed = nonBlank(raw);
  if (trimmed == null || !/^\d+$/.test(trimmed)) return;
  const minutes = Number(trimmed);
  return Number.isSafeInteger(minutes) ? minutes : undefined;
}

/** Deduplicate an upstream numeric ID list preserving first-seen order; `undefined` when absent. */
function dedupeNumbers(raw: number[] | null | undefined): number[] | undefined {
  if (raw == null) return;
  return [...new Set(raw)];
}

/** Immutable parsed row from `Schedule/rest/timeadj`, safe to share across calls and tenants. */
interface ParsedTimeAdjustment {
  readonly adjType: number;
  readonly depArrIndicator: number;
  readonly fromDate: string;
  readonly hour: number;
  readonly journeyId?: number;
  readonly minute: number;
  readonly routeId: number;
  readonly serviceMinute: number;
  readonly terminalId: number;
  readonly thruDate: string;
  readonly tidal?: boolean;
  readonly vesselId?: number;
  readonly vesselName?: string;
}

/**
 * Parse `Schedule/rest/timeadj` rows into frozen records. `TimeToAdj` is always anchored on
 * `1900-01-01` at `-08:00`, so `(hour, minute)` is extracted using fixed `-08:00` rather than the
 * process timezone or year-1900 `Intl` tables.
 */
function parseTimeAdjustments(raw: RawTimeAdjustment[]): readonly ParsedTimeAdjustment[] {
  const entries: ParsedTimeAdjustment[] = [];
  for (const row of raw) {
    if (
      row.AdjType == null ||
      row.DepArrIndicator == null ||
      row.RouteID == null ||
      row.TerminalID == null
    ) {
      continue;
    }
    const fromIso = decodeWcfDate(row.AdjDateFrom);
    const thruIso = decodeWcfDate(row.AdjDateThru);
    const timeIso = decodeWcfDate(row.TimeToAdj);
    const fromMs = fromIso ? Date.parse(fromIso) : Number.NaN;
    const thruMs = thruIso ? Date.parse(thruIso) : Number.NaN;
    const timeMs = timeIso ? Date.parse(timeIso) : Number.NaN;
    if (Number.isNaN(fromMs) || Number.isNaN(thruMs) || Number.isNaN(timeMs)) continue;

    const shifted = new Date(timeMs - FIXED_PST_OFFSET_MS);
    const hour = shifted.getUTCHours();
    const minute = shifted.getUTCMinutes();
    const vesselName = nonBlank(row.VesselName);
    entries.push(
      Object.freeze({
        adjType: row.AdjType,
        depArrIndicator: row.DepArrIndicator,
        fromDate: pacificClock(fromMs).date,
        thruDate: pacificClock(thruMs).date,
        hour,
        minute,
        serviceMinute: (hour < PREVIOUS_SERVICE_DAY_CUTOFF_HOUR ? hour + 24 : hour) * 60 + minute,
        routeId: row.RouteID,
        terminalId: row.TerminalID,
        ...(row.JourneyID != null && { journeyId: row.JourneyID }),
        ...(row.VesselID != null && { vesselId: row.VesselID }),
        ...(vesselName != null && { vesselName }),
        ...(typeof row.TidalAdj === 'boolean' && { tidal: row.TidalAdj }),
      }),
    );
  }
  return Object.freeze(entries);
}

/**
 * Place a Pacific wall-clock `(hour, minute)` on a calendar date (`YYYY-MM-DD`) in
 * `America/Los_Angeles`, returning both the UTC ISO instant and its Pacific sibling with the
 * accurate `-08:00` or `-07:00` DST offset.
 */
function placePacificWallClock(
  calendarDate: string,
  hour: number,
  minute: number,
): { departureTime: string; departureTimeLocal: string; ms: number } | undefined {
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const ms = parsePacificDateTime(`${calendarDate}T${hh}:${mm}`);
  if (ms === undefined) return;
  const departureTime = new Date(ms).toISOString();
  return {
    departureTime,
    departureTimeLocal: toPacificTime(departureTime) ?? departureTime,
    ms,
  };
}

/**
 * Match cancelled sailings for one `(serviceDate, departingTerminalId → arrivingTerminalId)` pair
 * against parsed `timeadj` entries, skipping departures still present in `scheduledDepartureMs`.
 */
function matchCancelledSailings(
  adjustments: readonly ParsedTimeAdjustment[],
  serviceDate: string,
  routeIds: readonly number[],
  departingTerminalId: number,
  arrivingTerminalId: number,
  scheduledDepartureMs: ReadonlySet<number>,
): (CancelledSailing & { ms: number })[] {
  if (routeIds.length === 0) return [];
  const routeSet = new Set(routeIds);
  const activeCancelled = adjustments.filter(
    (r) => r.adjType === 2 && r.fromDate <= serviceDate && serviceDate <= r.thruDate,
  );
  const matched: (CancelledSailing & { ms: number })[] = [];
  for (const row of activeCancelled) {
    if (
      row.depArrIndicator !== 1 ||
      row.terminalId !== departingTerminalId ||
      !routeSet.has(row.routeId)
    ) {
      continue;
    }
    if (row.routeId === ROUTE_ID_SAN_JUANS) {
      if (row.journeyId == null) continue;
      // Intermediate San Juan stops (e.g. Lopez) carry DepArrIndicator === 1, so match any
      // later AdjType === 2 stop on the same JourneyID and AdjDateFrom at arrivingTerminalId.
      const reachesArrival = activeCancelled.some(
        (stop) =>
          stop.routeId === ROUTE_ID_SAN_JUANS &&
          stop.journeyId === row.journeyId &&
          stop.fromDate === row.fromDate &&
          stop.terminalId === arrivingTerminalId &&
          stop.serviceMinute > row.serviceMinute,
      );
      if (!reachesArrival) continue;
    }
    const calendarDate =
      row.hour < PREVIOUS_SERVICE_DAY_CUTOFF_HOUR ? shiftDate(serviceDate, 1) : serviceDate;
    const placed = placePacificWallClock(calendarDate, row.hour, row.minute);
    if (!placed || scheduledDepartureMs.has(placed.ms)) continue;
    matched.push({
      ...placed,
      serviceDate,
      ...(row.vesselName != null && { vesselName: row.vesselName }),
      ...(row.vesselId != null && { vesselId: row.vesselId }),
      ...(row.tidal != null && { tidal: row.tidal }),
    });
  }
  return matched;
}

/**
 * Whether WSF refused the request's inputs — its trip date, or the terminal pair on that date —
 * rather than failing to answer: a date outside its window (`invalid_date`) or an HTTP 200 carrying
 * a `{"Message"}` body (both `ValidationError`s), or an HTTP 400 that is not about the access code.
 * Any other 4xx, a 429 included, is a failure to answer.
 */
function isInputRejection(err: unknown): boolean {
  if (!(err instanceof McpError)) return false;
  if (err.code === JsonRpcErrorCode.ValidationError) return true;
  return err.data?.status === 400 && err.data?.reason === 'api_unavailable';
}

/**
 * One schedule sailing.
 *
 * @param serviceDate - The Pacific service day whose schedule lists it.
 * @param noteAt - Where one of the sailing's `AnnotationIndexes` sits in the response's
 *   annotations, or `undefined` when it resolves to no note (the index is dropped).
 */
function normalizeSailing(
  s: RawSailing,
  serviceDate: string,
  noteAt: (index: number) => number | undefined,
): Sailing {
  return {
    ...wcfDateFieldWithLocal('departureTime', s.DepartingTime),
    ...wcfDateFieldWithLocal('arrivalTime', s.ArrivingTime),
    serviceDate,
    ...textField('vesselName', s.VesselName),
    ...(s.VesselID != null && { vesselId: s.VesselID }),
    ...(s.LoadingRule != null && { loadingRule: s.LoadingRule }),
    ...(typeof s.VesselHandicapAccessible === 'boolean' && {
      vesselHandicapAccessible: s.VesselHandicapAccessible,
    }),
    ...(s.AnnotationIndexes != null && {
      annotationIndexes: s.AnnotationIndexes.flatMap((i) => noteAt(i) ?? []),
    }),
  };
}

/**
 * WSF's rejection of a trip date outside the window it has published — "The TripDate 1/1/2099 is
 * not valid. The valid range begins with today's date (…) and extends to the end of the most
 * recently posted schedule (…)." Distinct from a terminal-pair rejection, which names the TripDate
 * only after "is not valid".
 */
const TRIP_DATE_REJECTED = /\bTripDate\s+\S+\s+is not valid\b/i;

/** The `Message` WSF puts in a JSON error body, or `undefined` when the body carries none. */
function wsfMessage(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object' && 'Message' in parsed) {
      const { Message } = parsed as { Message: unknown };
      return typeof Message === 'string' ? Message : undefined;
    }
  } catch {
    // Not JSON — an HTML page or plain text, which assertUpstreamJson classifies.
  }
  return undefined;
}

/**
 * Throw `invalid_date` when WSF rejected the request's trip date. WSF's message is kept whole: it
 * states the window it accepts, measured from its own Pacific service day.
 *
 * @param missing - What WSF has none of for the date: `fares` from the Fares API, `schedule` from
 *   every other dated endpoint.
 */
function assertTripDateAccepted(
  message: string | undefined,
  endpoint: string,
  status: number,
  missing: 'fares' | 'schedule',
): void {
  if (message === undefined) return;
  const scrubbed = scrubCredentials(message);
  if (!TRIP_DATE_REJECTED.test(scrubbed)) return;
  throw validationError(`WSF has no ${missing} for the requested trip date. ${scrubbed}`, {
    url: endpoint,
    status,
    reason: 'invalid_date',
    retryable: false,
  });
}

/** One `farelineitems` item. The fare's name is HTML in places, rendered to plain text here. */
function normalizeFareLineItem(raw: RawFareLineItem): FareLineItem {
  return {
    ...(raw.FareLineItemID != null && { fareLineItemId: raw.FareLineItemID }),
    ...htmlTextField('description', raw.FareLineItem),
    ...textField('category', raw.Category),
    ...(raw.Amount != null && { amountInDollars: raw.Amount }),
    ...(typeof raw.DirectionIndependent === 'boolean' && {
      directionIndependent: raw.DirectionIndependent,
    }),
  };
}

/**
 * The pair's terminal combo from its settled request. The line items answer a fares call on their
 * own, so a combo failure on a call whose line items arrived degrades to `unavailable` — the tool
 * discloses it — except the two failures that are never upstream unavailability: the caller's
 * cancellation and an access-code rejection (a server configuration fault). A throw that is not a
 * classified `McpError` is a defect and is rethrown too.
 */
function readFareCombo(
  settled: PromiseSettledResult<RawFareTerminalCombo>,
  ctx: Context,
): FareTerminalCombo {
  if (settled.status === 'fulfilled') {
    const raw = settled.value;
    return {
      kind: 'read',
      ...textField('departingTerminalName', raw.DepartingDescription),
      ...textField('arrivingTerminalName', raw.ArrivingDescription),
      ...textField('collectionDescription', raw.CollectionDescription),
    };
  }
  const err: unknown = settled.reason;
  assertDegradableUpstreamError(err, ctx);
  const detail = upstreamFailureDetail(err, 'WSF');
  ctx.log.warning('Fare terminal combo unavailable; returning the line items without it', {
    detail,
  });
  return { kind: 'unavailable', detail };
}

/**
 * A route's pairs as `terminalsandmatesbyroute` lists them, frozen for safe sharing across calls
 * and tenants in {@link FerryApiService}'s pair cache. A pair missing either terminal ID is left
 * out — it exists to be passed to the schedule tool, which needs both.
 */
function normalizeTerminalPairs(raw: RawTerminalPair[]): readonly TerminalPair[] {
  return Object.freeze(
    raw.flatMap((p) =>
      p.DepartingTerminalID != null && p.ArrivingTerminalID != null
        ? [
            Object.freeze({
              departingTerminalId: p.DepartingTerminalID,
              ...textField('departingTerminalName', p.DepartingDescription),
              arrivingTerminalId: p.ArrivingTerminalID,
              ...textField('arrivingTerminalName', p.ArrivingDescription),
            }),
          ]
        : [],
    ),
  );
}

/** Parse a vessel-history date bound and tag invalid calendar dates with `invalid_date`. */
function parseHistoryDate(raw: string, field: 'dateStart' | 'dateEnd'): string {
  try {
    return FerryApiService.toFerryDate(raw);
  } catch (error) {
    if (!(error instanceof McpError) || error.code !== JsonRpcErrorCode.ValidationError) {
      throw error;
    }
    throw validationError(
      error.message.replace(/^Invalid date:/, `Invalid ${field}:`),
      { reason: 'invalid_date', retryable: false },
      { cause: error },
    );
  }
}

/** Resolve an optional WSF terminal ID into lowercased `vesselhistory` terminal names. */
function resolveHistoryTerminalNames(
  terminalId: number | undefined,
  field: 'departingTerminalId' | 'arrivingTerminalId',
): ReadonlySet<string> | undefined {
  if (terminalId === undefined) return undefined;
  const names = VESSEL_HISTORY_TERMINAL_NAMES.get(terminalId);
  if (!names) {
    throw validationError(
      `Unknown ${field} ${terminalId}. Not a recognized WSF ferry terminal ID.`,
      { reason: 'invalid_terminal_id', retryable: false },
    );
  }
  return new Set(names.map((n) => n.toLowerCase()));
}

/** Epoch ms for chronological ordering; absent or unparseable timestamps sort last. */
function sortTimestampMs(iso: string | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

/** One `vesselhistory` row; `VesselId` and `Date` are intentionally omitted. */
function normalizeVesselHistoryEntry(entry: RawVesselHistoryEntry): VesselHistorySailing {
  return {
    ...textField('vessel', entry.Vessel),
    ...textField('departing', entry.Departing),
    ...textField('arriving', entry.Arriving),
    ...wcfDateFieldWithLocal('scheduledDepart', entry.ScheduledDepart),
    ...wcfDateFieldWithLocal('actualDepart', entry.ActualDepart),
    ...wcfDateFieldWithLocal('estArrival', entry.EstArrival),
  };
}

export class FerryApiService {
  /**
   * Terminal pairs keyed by `{tripDate}/{routeId}`. WSF lists the lookup as cacheable until its
   * `cacheflushdate` stamp changes, so the entries hold only while {@link pairCacheStamp} matches it;
   * a new stamp empties the map. Public upstream data, so it is shared across tenants.
   */
  private readonly pairCache = new Map<string, readonly TerminalPair[]>();
  private pairCacheStamp: string | undefined;

  /**
   * Frozen `Schedule/rest/timeadj` entries cached until `Schedule/rest/cacheflushdate` changes.
   * Uses the same stamp-guarded pattern as {@link pairCache} so stale pre-flush fetches never
   * overwrite newer data and one caller's abort never poisons another caller.
   */
  private timeAdjCache: readonly ParsedTimeAdjustment[] | undefined;
  private timeAdjCacheStamp: string | undefined;

  constructor(_config: AppConfig, _storage: StorageService) {}

  private accessCode(): string {
    return getServerConfig().accessCode;
  }

  private buildUrl(path: string): string {
    return `${BASE_URL}/${path}?apiaccesscode=${this.accessCode()}`;
  }

  /**
   * GET a WSF path and parse its JSON, retrying transient failures under one wall-clock budget.
   *
   * @param deadlineAt - Epoch ms by which the request must settle, shared by every request one tool
   *   call makes (`CALL_BUDGET_MS`). Defaults to `Date.now() + CALL_BUDGET_MS` when omitted.
   */
  private fetchJson<T>(
    path: string,
    expectedShape: ExpectedJsonShape,
    ctx: Context,
    deadlineAt?: number,
  ): Promise<T> {
    const url = this.buildUrl(path);
    const missingForDate = path.startsWith('Fares/') ? 'fares' : 'schedule';
    return fetchUpstreamJson<T>({
      url,
      service: SERVICE,
      expectedShape,
      ctx,
      ...(deadlineAt !== undefined && { deadlineAt }),
      onNonOkBody: ({ body, endpoint, response }) => {
        // A trip date outside WSF's window is an input error whatever the status it arrives with,
        // so it is classified before a non-2xx falls through to api_unavailable.
        assertTripDateAccepted(wsfMessage(body), endpoint, response.status, missingForDate);
      },
      onParsed: (parsed, { endpoint, status }) => {
        // Ferry API returns HTTP 200 with {"Message":"..."} for validation errors.
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          'Message' in parsed
        ) {
          const msg = (parsed as Record<string, unknown>).Message;
          if (typeof msg === 'string') {
            const scrubbed = scrubCredentials(msg);
            assertTripDateAccepted(scrubbed, endpoint, status, missingForDate);
            throw validationError(`WSF Ferry API error: ${scrubbed}`, { url: endpoint });
          }
        }
      },
    });
  }

  /**
   * Normalize the first ten characters of a trimmed date input for ferry API paths. Rejects
   * malformed prefixes and impossible dates before the value reaches WSF.
   */
  static toFerryDate(isoDate: string): string {
    const datePart = isoDate.trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
      throw validationError(
        `Invalid date: "${isoDate}". Expected ISO 8601 date (YYYY-MM-DD), e.g. 2026-05-23.`,
      );
    }
    const d = new Date(`${datePart}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== datePart) {
      throw validationError(
        `Invalid date: "${datePart}". Not a real calendar date (use YYYY-MM-DD).`,
      );
    }
    return datePart;
  }

  /**
   * Return the current Washington service date (`America/Los_Angeles`) in YYYY-MM-DD format.
   * WSF runs on Pacific time, so the default trip date must track the local service day — the UTC
   * date rolls over to tomorrow during the Pacific evening and would query the wrong day's sailings.
   */
  static todayFerryDate(): string {
    return pacificClock(Date.now()).date;
  }

  async getTerminals(ctx: Context): Promise<FerryTerminal[]> {
    ctx.log.info('Fetching ferry terminals');
    // terminallocations carries the same IDs, names, and abbreviations as terminalbasics, in the
    // same order, plus the coordinates terminalbasics never sends.
    const raw = await this.fetchJson<RawFerryTerminal[]>(
      'Terminals/rest/terminallocations',
      'array',
      ctx,
    );
    return raw.map((t) => ({
      ...(t.TerminalID != null && { terminalId: t.TerminalID }),
      ...textField('terminalName', t.TerminalName),
      ...textField('terminalAbbrev', t.TerminalAbbrev),
      ...(t.Latitude != null && { latitude: t.Latitude }),
      ...(t.Longitude != null && { longitude: t.Longitude }),
    }));
  }

  private fetchRoutes(
    tripDate: string,
    ctx: Context,
    deadlineAt?: number,
  ): Promise<RawFerryRoute[]> {
    return this.fetchJson<RawFerryRoute[]>(
      `Schedule/rest/routes/${tripDate}`,
      'array',
      ctx,
      deadlineAt,
    );
  }

  private fetchRouteDetails(
    tripDate: string,
    ctx: Context,
    deadlineAt?: number,
  ): Promise<RawFerryRoute[]> {
    return this.fetchJson<RawFerryRoute[]>(
      `Schedule/rest/routedetails/${tripDate}`,
      'array',
      ctx,
      deadlineAt,
    );
  }

  /**
   * Whether WSF lists any route for the trip date. Uses the lightweight `routes/{TripDate}` feed
   * rather than `routedetails/{TripDate}` because error-path checks only test `.length > 0`.
   *
   * @param deadlineAt - The calling tool call's deadline, when it has one (see `fetchJson`).
   */
  async hasRoutes(tripDate: string, ctx: Context, deadlineAt?: number): Promise<boolean> {
    ctx.log.info('Checking for ferry routes', { tripDate });
    return (await this.fetchRoutes(tripDate, ctx, deadlineAt)).length > 0;
  }

  /**
   * The routes WSF lists on the trip date (`Schedule/rest/routedetails/{TripDate}`), each with
   * crossing time, reservation flag, and the terminal pairs it serves.
   *
   * @param deadlineAt - Epoch ms the whole tool call must settle by (`CALL_BUDGET_MS`),
   *   shared by the routes request, the flush-stamp check, and every pair lookup.
   */
  async getRoutes(tripDate: string, ctx: Context, deadlineAt?: number): Promise<FerryRoute[]> {
    ctx.log.info('Fetching ferry routes', { tripDate });
    const budget = deadlineAt ?? callDeadline();
    const raw = await this.fetchRouteDetails(tripDate, ctx, budget);
    const routeIds = [...new Set(raw.flatMap((r) => (r.RouteID != null ? [r.RouteID] : [])))];
    const pairs = await this.terminalPairsByRoute(tripDate, routeIds, ctx, budget);
    return raw.map((r) => {
      const crossingTimeInMinutes = parseCrossingTime(r.CrossingTime);
      return {
        ...(r.RouteID != null && { routeId: r.RouteID }),
        ...textField('routeAbbrev', r.RouteAbbrev),
        ...textField('description', r.Description),
        ...(crossingTimeInMinutes !== undefined && { crossingTimeInMinutes }),
        ...(typeof r.ReservationFlag === 'boolean' && { takesReservations: r.ReservationFlag }),
        ...(r.RouteID != null && {
          terminalPairs: pairs.get(r.RouteID)?.map((p) => ({ ...p })) ?? [],
        }),
      };
    });
  }

  /**
   * Parsed `Schedule/rest/timeadj` entries for the current WSF cache-flush stamp. Calls
   * `cacheflushdate` once per invocation and serves cached entries while the stamp holds.
   */
  private async getTimeAdjustments(
    ctx: Context,
    deadlineAt: number,
  ): Promise<readonly ParsedTimeAdjustment[]> {
    const stamp = await this.fetchJson<string>(
      'Schedule/rest/cacheflushdate',
      'string',
      ctx,
      deadlineAt,
    );
    if (stamp === this.timeAdjCacheStamp && this.timeAdjCache !== undefined) {
      return this.timeAdjCache;
    }
    if (stamp !== this.timeAdjCacheStamp) {
      this.timeAdjCache = undefined;
      this.timeAdjCacheStamp = stamp;
    }
    const raw = await this.fetchJson<RawTimeAdjustment[]>(
      'Schedule/rest/timeadj',
      'array',
      ctx,
      deadlineAt,
    );
    const parsed = parseTimeAdjustments(raw);
    if (this.timeAdjCacheStamp === stamp) {
      this.timeAdjCache = parsed;
    }
    return parsed;
  }

  /**
   * The pairs each route serves on the trip date, from the cache when WSF's flush stamp still
   * matches and otherwise one `terminalsandmatesbyroute` request per route. Any failed request fails
   * the call — a route list with some routes' pairs missing would read as those routes serving none.
   */
  private async terminalPairsByRoute(
    tripDate: string,
    routeIds: number[],
    ctx: Context,
    deadlineAt?: number,
  ): Promise<Map<number, readonly TerminalPair[]>> {
    const pairs = new Map<number, readonly TerminalPair[]>();
    if (routeIds.length === 0) return pairs;

    const stamp = await this.fetchJson<string>(
      'Schedule/rest/cacheflushdate',
      'string',
      ctx,
      deadlineAt,
    );
    if (stamp !== this.pairCacheStamp) {
      this.pairCache.clear();
      this.pairCacheStamp = stamp;
    }

    const missing: number[] = [];
    for (const routeId of routeIds) {
      const cached = this.pairCache.get(`${tripDate}/${routeId}`);
      if (cached) pairs.set(routeId, cached);
      else missing.push(routeId);
    }

    for (let i = 0; i < missing.length; i += PAIR_LOOKUP_CONCURRENCY) {
      const batch = missing.slice(i, i + PAIR_LOOKUP_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (routeId) => {
          const rawPairs = await this.fetchJson<RawTerminalPair[]>(
            `Schedule/rest/terminalsandmatesbyroute/${tripDate}/${routeId}`,
            'array',
            ctx,
            deadlineAt,
          );
          return [routeId, rawPairs] as const;
        }),
      );
      for (const [routeId, rawPairs] of results) {
        const routePairs = normalizeTerminalPairs(rawPairs);
        // A concurrent call may have seen a newer stamp while this batch was in flight; pairs
        // fetched under the old one are served to this call but never cached under the new one.
        if (this.pairCacheStamp === stamp) this.pairCache.set(`${tripDate}/${routeId}`, routePairs);
        pairs.set(routeId, routePairs);
      }
    }

    ctx.log.info('Ferry terminal pairs resolved', {
      tripDate,
      routes: routeIds.length,
      lookedUp: missing.length,
      fromCache: routeIds.length - missing.length,
    });
    return pairs;
  }

  /**
   * The pair's sailings on a trip date.
   *
   * WSF's `scheduletoday` follows the Pacific calendar date from midnight, while the previous
   * service day's last boats run past it. So a remaining-sailings query for today made before
   * {@link PREVIOUS_SERVICE_DAY_CUTOFF_HOUR} also reads that day's dated schedule, alongside
   * `scheduletoday` and under the same deadline, and leads with its sailings that depart after now.
   * That read is best-effort: WSF refusing its date or pair means there is nothing to carry over;
   * any other upstream failure returns today's sailings with `previousServiceDayUnread` set. A
   * `scheduletoday` failure, `invalid_access_code`, caller cancellation, or unclassified defect
   * fails the call.
   *
   * @param deadlineAt - Epoch ms the whole tool call must settle by ({@link CALL_BUDGET_MS}).
   */
  async getSchedule(
    departingTerminalId: number,
    arrivingTerminalId: number,
    tripDate: string,
    remainingOnly: boolean,
    ctx: Context,
    deadlineAt?: number,
  ): Promise<FerrySchedule> {
    const now = Date.now();
    const clock = pacificClock(now);
    // remainingOnly applies only to today's sailings — the dated endpoint has no such filter — so
    // the value reported back is the one that actually shaped the result.
    const isToday = tripDate === clock.date;
    const effectiveRemainingOnly = isToday && remainingOnly;
    const previousServiceDate =
      effectiveRemainingOnly && clock.hour < PREVIOUS_SERVICE_DAY_CUTOFF_HOUR
        ? shiftDate(tripDate, -1)
        : undefined;
    const pair = `${departingTerminalId}/${arrivingTerminalId}`;
    const path = isToday
      ? `Schedule/rest/scheduletoday/${pair}/${effectiveRemainingOnly}`
      : `Schedule/rest/schedule/${tripDate}/${pair}`;

    ctx.log.info('Fetching ferry schedule', {
      departingTerminalId,
      arrivingTerminalId,
      tripDate,
      remainingOnly: effectiveRemainingOnly,
      ...(previousServiceDate !== undefined && { previousServiceDate }),
    });
    const budget = deadlineAt ?? callDeadline();
    const [read, previousRead] = await Promise.allSettled([
      this.fetchJson<RawFerrySchedule>(path, 'object', ctx, budget),
      previousServiceDate === undefined
        ? undefined
        : this.fetchJson<RawFerrySchedule>(
            `Schedule/rest/schedule/${previousServiceDate}/${pair}`,
            'object',
            ctx,
            budget,
          ),
    ]);
    if (read.status === 'rejected') throw read.reason;

    // Schedule response nests sailings in TerminalCombos[0].Times
    const combo = read.value.TerminalCombos?.[0];

    // Annotations are HTML and some carry nothing once rendered. Dropping a blank one shifts the
    // positions after it, so each sailing's indexes are remapped onto the entries kept — and an
    // index that pointed at nothing is dropped — so every index resolves.
    const annotations: string[] = [];
    const keptAt = new Map<number, number>();
    for (const [i, rawNote] of (combo?.Annotations ?? []).entries()) {
      const note = nonBlankHtml(rawNote);
      if (note == null) continue;
      keptAt.set(i, annotations.length);
      annotations.push(note);
    }
    const sailings = (combo?.Times ?? []).map((s) =>
      normalizeSailing(s, tripDate, (i) => keptAt.get(i)),
    );

    const carryover: Sailing[] = [];
    let previousServiceDayUnread: FerrySchedule['previousServiceDayUnread'];
    let previousRouteIds: number[] | undefined;
    const previousScheduledMs = new Set<number>();
    if (previousServiceDate !== undefined) {
      if (previousRead.status === 'fulfilled') {
        previousRouteIds = dedupeNumbers(previousRead.value?.AllRoutes);
        // WSF's notes differ by service day, so a carried-over sailing's indexes point into the
        // previous day's list. Each note one cites joins the response's list where its text is
        // not already there, and the index is remapped onto it.
        const previousNotes = previousRead.value?.TerminalCombos?.[0]?.Annotations ?? [];
        const noteAt = (i: number): number | undefined => {
          const note = nonBlankHtml(previousNotes[i]);
          if (note == null) return;
          const at = annotations.indexOf(note);
          return at === -1 ? annotations.push(note) - 1 : at;
        };
        const previousRawTimes = previousRead.value?.TerminalCombos?.[0]?.Times ?? [];
        for (const s of previousRawTimes) {
          const departure = decodeWcfDate(s.DepartingTime);
          const ms = departure ? Date.parse(departure) : Number.NaN;
          if (Number.isNaN(ms)) continue;
          previousScheduledMs.add(ms);
          if (ms > now) carryover.push(normalizeSailing(s, previousServiceDate, noteAt));
        }
      } else {
        assertDegradableUpstreamError(previousRead.reason, ctx);
        if (!isInputRejection(previousRead.reason)) {
          previousServiceDayUnread = {
            serviceDate: previousServiceDate,
            detail: upstreamFailureDetail(previousRead.reason, 'WSF'),
          };
          ctx.log.warning('Previous service day schedule unavailable; returning today without it', {
            previousServiceDate,
            detail: previousServiceDayUnread.detail,
          });
        }
      }
    }

    const routeIds = dedupeNumbers(read.value.AllRoutes);
    const todayScheduledMs = new Set<number>();
    for (const s of sailings) {
      const ms = s.departureTime ? Date.parse(s.departureTime) : Number.NaN;
      if (!Number.isNaN(ms)) todayScheduledMs.add(ms);
    }

    let cancelledSailings: CancelledSailing[] | undefined;
    let cancellationsUnread: FerrySchedule['cancellationsUnread'];
    const hasAnyRouteIds =
      (routeIds !== undefined && routeIds.length > 0) ||
      (previousRouteIds !== undefined && previousRouteIds.length > 0);
    if (hasAnyRouteIds) {
      try {
        const adjustments = await this.getTimeAdjustments(ctx, budget);
        const previousCancelled =
          previousServiceDate !== undefined && previousRouteIds !== undefined
            ? matchCancelledSailings(
                adjustments,
                previousServiceDate,
                previousRouteIds,
                departingTerminalId,
                arrivingTerminalId,
                previousScheduledMs,
              )
            : [];
        const todayCancelled =
          routeIds !== undefined
            ? matchCancelledSailings(
                adjustments,
                tripDate,
                routeIds,
                departingTerminalId,
                arrivingTerminalId,
                todayScheduledMs,
              )
            : [];
        const combined = [...previousCancelled, ...todayCancelled]
          .filter((c) => !effectiveRemainingOnly || c.ms > now)
          .sort((a, b) => a.ms - b.ms);
        cancelledSailings = combined.map(({ ms: _ms, ...entry }) => entry);
      } catch (err) {
        assertDegradableUpstreamError(err, ctx);
        cancellationsUnread = { detail: upstreamFailureDetail(err, 'WSF') };
        ctx.log.warning(
          'Ferry schedule cancellations unavailable; returning schedule without them',
          {
            detail: cancellationsUnread.detail,
          },
        );
      }
    } else if (routeIds !== undefined) {
      cancelledSailings = [];
    }

    return {
      ...textField('departingTerminalName', combo?.DepartingTerminalName),
      ...textField('arrivingTerminalName', combo?.ArrivingTerminalName),
      ...(routeIds !== undefined && { routeIds }),
      tripDate,
      remainingOnly: effectiveRemainingOnly,
      ...((combo?.Annotations != null || annotations.length > 0) && { annotations }),
      ...htmlTextField('sailingNotes', combo?.SailingNotes),
      sailings: [...carryover, ...sailings],
      ...(cancelledSailings !== undefined && { cancelledSailings }),
      ...(cancellationsUnread && { cancellationsUnread }),
      ...(previousServiceDayUnread && { previousServiceDayUnread }),
    };
  }

  async getVesselLocations(ctx: Context): Promise<VesselLocation[]> {
    ctx.log.info('Fetching vessel locations');
    const raw = await this.fetchJson<RawVesselLocation[]>(
      'Vessels/rest/vessellocations',
      'array',
      ctx,
    );
    return raw.map((v) => ({
      ...(v.VesselID != null && { vesselId: v.VesselID }),
      ...textField('vesselName', v.VesselName),
      ...(typeof v.InService === 'boolean' && { inService: v.InService }),
      ...(typeof v.AtDock === 'boolean' && { atDock: v.AtDock }),
      ...(v.DepartingTerminalID != null && { departingTerminalId: v.DepartingTerminalID }),
      ...textField('departingTerminalName', v.DepartingTerminalName),
      ...(v.ArrivingTerminalID != null && { arrivingTerminalId: v.ArrivingTerminalID }),
      ...textField('arrivingTerminalName', v.ArrivingTerminalName),
      ...(v.Latitude != null && { latitude: v.Latitude }),
      ...(v.Longitude != null && { longitude: v.Longitude }),
      ...(v.Speed != null && { speed: v.Speed }),
      ...(v.Heading != null && { heading: v.Heading }),
      ...wcfDateFieldWithLocal('leftDock', v.LeftDock),
      ...wcfDateFieldWithLocal('eta', v.Eta),
      ...wcfDateFieldWithLocal('scheduledDeparture', v.ScheduledDeparture),
      opRouteAbbrev: (v.OpRouteAbbrev ?? []).flatMap((abbrev) => nonBlank(abbrev) ?? []),
      ...wcfDateFieldWithLocal('timestamp', v.TimeStamp),
    }));
  }

  async getTerminalSailingSpace(ctx: Context): Promise<TerminalSailingSpace[]> {
    ctx.log.info('Fetching terminal sailing space');
    const raw = await this.fetchJson<RawTerminalSailingSpace[]>(
      'Terminals/rest/terminalsailingspace',
      'array',
      ctx,
    );
    return raw.map((t) => ({
      ...(t.TerminalID != null && { terminalId: t.TerminalID }),
      ...textField('terminalName', t.TerminalName),
      ...(typeof t.IsNoFareCollected === 'boolean' && { isNoFareCollected: t.IsNoFareCollected }),
      ...htmlTextField('noFareCollectedMessage', t.NoFareCollectedMsg),
      departingSpaces: (t.DepartingSpaces ?? []).flatMap((s) => {
        // Space counts are nested per arriving terminal; expand into one entry per arrival terminal
        const arrivalTerminals = s.SpaceForArrivalTerminals ?? [];
        if (arrivalTerminals.length === 0) {
          // Departure with no arrival terminal breakdowns — emit a row with just the vessel/departure info
          return [
            {
              ...wcfDateFieldWithLocal('departure', s.Departure),
              ...(typeof s.IsCancelled === 'boolean' && { isCancelled: s.IsCancelled }),
              ...textField('vesselName', s.VesselName),
              ...(s.MaxSpaceCount != null && { maxSpaceCount: s.MaxSpaceCount }),
            },
          ];
        }
        return arrivalTerminals.map((a) => ({
          ...wcfDateFieldWithLocal('departure', s.Departure),
          ...(typeof s.IsCancelled === 'boolean' && { isCancelled: s.IsCancelled }),
          ...textField('vesselName', s.VesselName),
          // TerminalName is an itinerary string and its sibling TerminalID is the *departing*
          // terminal on multi-stop routes; ArrivalTerminalIDs is the only reliable destination.
          ...textField('itineraryLabel', a.TerminalName),
          ...(a.ArrivalTerminalIDs != null &&
            a.ArrivalTerminalIDs.length > 0 && { arrivingTerminalIds: a.ArrivalTerminalIDs }),
          ...(typeof a.DisplayDriveUpSpace === 'boolean' && {
            displayDriveUpSpace: a.DisplayDriveUpSpace,
          }),
          ...(typeof a.DisplayReservableSpace === 'boolean' && {
            displayReservableSpace: a.DisplayReservableSpace,
          }),
          // Oversubscribed sailings report a negative remaining count; floor it so the advertised
          // value never reads as usable space.
          ...(a.DriveUpSpaceCount != null && {
            driveUpSpaceCount: Math.max(0, a.DriveUpSpaceCount),
          }),
          ...(a.ReservableSpaceCount != null && {
            reservableSpaceCount: Math.max(0, a.ReservableSpaceCount),
          }),
          ...(s.MaxSpaceCount != null && { maxSpaceCount: s.MaxSpaceCount }),
          ...textField('driveUpSpaceHexColor', a.DriveUpSpaceHexColor),
        }));
      }),
    }));
  }

  async getAlerts(ctx: Context): Promise<FerryAlert[]> {
    ctx.log.info('Fetching ferry alerts');
    const raw = await this.fetchJson<RawFerryAlert[]>('Schedule/rest/alerts', 'array', ctx);
    return raw.map((a) => {
      const title = nonBlank(a.AlertFullTitle);
      // Prefer the plain-text marquee summary; fall back to the title when it is absent or blank.
      const description = nonBlank(a.RouteAlertText) ?? title;
      return {
        ...(a.BulletinID != null && { alertId: a.BulletinID }),
        ...(title != null && { alertTitle: title }),
        ...(description != null && { alertDescription: description }),
        // The bulletin body is authored in a rich-text editor and arrives as HTML — nested spans
        // carrying Word-paste attributes, lists, anchors. It is rendered to plain text here, before
        // either response path reads it, so structuredContent and format() carry the same string.
        ...htmlTextField('bulletinText', a.BulletinText),
        ...textField('alertType', a.AlertType),
        // A fleet-wide alert carries no route IDs, so the flag is what separates "every route"
        // from "no route" — it is mapped whenever upstream states it either way.
        ...(typeof a.AllRoutesFlag === 'boolean' && { affectsAllRoutes: a.AllRoutesFlag }),
        impactedRouteIds: [...new Set(a.AffectedRouteIDs ?? [])],
        ...wcfDateFieldWithLocal('publishDate', a.PublishDate),
      };
    });
  }

  // --- Fares ---

  /**
   * WSF's fares for one directed trip: the line items, and the pair's terminal combo (its names and
   * WSF's statement of which terminal collects which fares), requested together under one deadline.
   * The line items decide the call — their failure fails it, whatever the combo did; a combo failure
   * on a call whose line items arrived degrades as {@link readFareCombo} describes.
   *
   * @param roundTrip - WSF's round-trip total for a trip starting at the departing terminal, rather
   *   than the one-way fare.
   * @param deadlineAt - Epoch ms the whole tool call must settle by ({@link CALL_BUDGET_MS}).
   */
  async getFares(
    departingTerminalId: number,
    arrivingTerminalId: number,
    tripDate: string,
    roundTrip: boolean,
    ctx: Context,
    deadlineAt: number,
  ): Promise<FerryFares> {
    ctx.log.info('Fetching ferry fares', {
      departingTerminalId,
      arrivingTerminalId,
      tripDate,
      roundTrip,
    });
    const trip = `${tripDate}/${departingTerminalId}/${arrivingTerminalId}`;
    const [items, combo] = await Promise.allSettled([
      this.fetchJson<RawFareLineItem[]>(
        `Fares/rest/farelineitems/${trip}/${roundTrip}`,
        'array',
        ctx,
        deadlineAt,
      ),
      this.fetchJson<RawFareTerminalCombo>(
        `Fares/rest/terminalcombo/${trip}`,
        'object',
        ctx,
        deadlineAt,
      ),
    ]);
    if (items.status === 'rejected') throw items.reason;
    return {
      fares: items.value.map(normalizeFareLineItem),
      combo: readFareCombo(combo, ctx),
    };
  }

  /**
   * Historical scheduled vs actual sailings for one WSF vessel over an inclusive date range
   * (`Vessels/rest/vesselhistory/{VesselName}/{DateStart}/{DateEnd}`).
   *
   * Validates `vesselName`, both dates, range ordering/span (at most {@link MAX_VESSEL_HISTORY_DAYS}
   * inclusive days), and any terminal ID filters locally before issuing the single WSF request.
   * Multi-word vessel names have internal whitespace stripped in the URL path segment before
   * `encodeURIComponent` (`Walla Walla` → `WallaWalla`) because WSF returns an empty array for
   * `%20`-encoded names and HTTP 404 for `+`-encoded names.
   */
  async getVesselHistory(
    options: VesselHistoryOptions,
    ctx: Context,
  ): Promise<VesselHistoryResult> {
    if (options.vesselName.length > MAX_VESSEL_NAME_LENGTH) {
      throw validationError(
        `vesselName exceeds the maximum length of ${MAX_VESSEL_NAME_LENGTH} characters.`,
      );
    }
    const vesselName = options.vesselName.trim();
    if (!vesselName) {
      throw validationError('vesselName must not be blank.');
    }

    const dateStart = parseHistoryDate(options.dateStart, 'dateStart');
    const dateEnd = parseHistoryDate(options.dateEnd, 'dateEnd');

    const startMs = Date.parse(`${dateStart}T00:00:00Z`);
    const endMs = Date.parse(`${dateEnd}T00:00:00Z`);
    if (startMs > endMs) {
      throw validationError(`dateStart (${dateStart}) must be on or before dateEnd (${dateEnd}).`, {
        reason: 'invalid_date_range',
        retryable: false,
      });
    }
    const spanDays = Math.round((endMs - startMs) / MS_PER_DAY) + 1;
    if (spanDays > MAX_VESSEL_HISTORY_DAYS) {
      throw validationError(
        `Date range ${dateStart} to ${dateEnd} spans ${spanDays} inclusive days, exceeding the maximum of ${MAX_VESSEL_HISTORY_DAYS} days.`,
        { reason: 'invalid_date_range', retryable: false },
      );
    }

    const departingNames = resolveHistoryTerminalNames(
      options.departingTerminalId,
      'departingTerminalId',
    );
    const arrivingNames = resolveHistoryTerminalNames(
      options.arrivingTerminalId,
      'arrivingTerminalId',
    );

    const pathVesselName = vesselName.replace(/\s+/g, '');
    const budget = options.deadlineAt ?? callDeadline();
    ctx.log.info('Fetching vessel history', {
      vesselName,
      dateStart,
      dateEnd,
      ...(options.departingTerminalId !== undefined && {
        departingTerminalId: options.departingTerminalId,
      }),
      ...(options.arrivingTerminalId !== undefined && {
        arrivingTerminalId: options.arrivingTerminalId,
      }),
    });

    const raw = await this.fetchJson<RawVesselHistoryEntry[]>(
      `Vessels/rest/vesselhistory/${encodeURIComponent(pathVesselName)}/${dateStart}/${dateEnd}`,
      'array',
      ctx,
      budget,
    );

    const normalized = raw.map(normalizeVesselHistoryEntry);
    const filtered = normalized.filter((s) => {
      if (departingNames && (!s.departing || !departingNames.has(s.departing.toLowerCase()))) {
        return false;
      }
      if (arrivingNames && (!s.arriving || !arrivingNames.has(s.arriving.toLowerCase()))) {
        return false;
      }
      return true;
    });

    const sailings = filtered.toSorted((a, b) => {
      const schedDiff = sortTimestampMs(a.scheduledDepart) - sortTimestampMs(b.scheduledDepart);
      if (schedDiff !== 0) return schedDiff;
      return sortTimestampMs(a.actualDepart) - sortTimestampMs(b.actualDepart);
    });

    return {
      vesselName,
      dateStart,
      dateEnd,
      sailings,
      unfilteredCount: normalized.length,
    };
  }
}

// --- Init/accessor pattern ---

let _service: FerryApiService | undefined;

export function initFerryApiService(config: AppConfig, storage: StorageService): void {
  _service = new FerryApiService(config, storage);
}

export function getFerryApiService(): FerryApiService {
  if (!_service) {
    throw new Error('FerryApiService not initialized — call initFerryApiService() in setup()');
  }
  return _service;
}
