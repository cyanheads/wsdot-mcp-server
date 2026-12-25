/**
 * @fileoverview WSDOT Traffic API service — mountain passes, alerts, travel times,
 * toll rates, toll rate history, border crossings, and cameras.
 * @module services/traffic/traffic-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { getServerConfig } from '@/config/server-config.js';
import { htmlTextField, nonBlank, textField } from '@/services/text-field.js';
import {
  formatWsdotPacificDateTime,
  isWcfMinValue,
  wcfDateField,
  wcfDateFieldWithLocal,
} from '@/services/wcf-date.js';
import {
  assertDegradableUpstreamError,
  callDeadline,
  type ExpectedJsonShape,
  fetchUpstreamJson,
  upstreamFailureDetail,
} from '@/services/wsdot-http.js';
import {
  findWrongTypeRoutes,
  parseRouteFilter,
  routeFilterMatchesRoad,
  type WrongTypeSuggestion,
} from './route-match.js';
import type {
  BorderCrossing,
  Camera,
  HighwayAlert,
  MountainPass,
  RawBorderCrossing,
  RawCamera,
  RawHighwayAlert,
  RawMountainPass,
  RawRoadTimePoint,
  RawRoadwayLocation,
  RawTollRate,
  RawTollTripRate,
  RawTollTripRateVersion,
  RawTravelRestriction,
  RawTravelTime,
  RoadTimePoint,
  RoadwayLocation,
  TollMetadataStatus,
  TollRate,
  TollRateHistoryEntry,
  TollRateHistoryResult,
  TollRatesResult,
  TollTripMetadata,
  TollTripRatesStatus,
  TravelRestriction,
  TravelTime,
} from './types.js';

const BASE_URL = 'https://www.wsdot.wa.gov/Traffic/api';
const SERVICE = 'WSDOT Traffic API';

/** One-hour history query window expected by `GetTripRatesByDateAsJson`. */
const TOLL_HISTORY_WINDOW_MS = 60 * 60 * 1_000;

/** TTL for cached static toll trip metadata from `GetTollRatesAsJson` (1 hour). */
const TOLL_METADATA_TTL_MS = 60 * 60 * 1_000;

/** Reports whether a dynamic toll sign message explicitly announces a free lane. */
function isFreeMessage(message: string | undefined): boolean {
  return message?.trim().toUpperCase() === 'FREE';
}

/** Immutable snapshot of static toll trip metadata cached from `GetTollRatesAsJson`. */
interface CachedTollMetadata {
  readonly byTripName: ReadonlyMap<string, TollTripMetadata>;
  readonly cachedAt: number;
  readonly knownRoutes: readonly string[];
}

/** Alert search parameters (client-side filtering against GetAlertsAsJson). */
export interface AlertSearchParams {
  endMilepost?: number;
  eventCategories?: readonly string[];
  region?: string;
  startMilepost?: number;
  stateRoute?: string;
}

/** Camera search parameters (client-side filtering against GetCamerasAsJson). */
export interface CameraSearchParams {
  endMilepost?: number;
  region?: string;
  startMilepost?: number;
  stateRoute?: string;
}

export class TrafficApiService {
  /**
   * Static toll trip metadata (`TripName` → route, direction, endpoint labels) cached from
   * `GetTollRatesAsJson` for up to {@link TOLL_METADATA_TTL_MS}. Entries are frozen and public,
   * safe to share across callers and tenants; in-flight promises are never shared so one caller's
   * abort or deadline never poisons another.
   */
  private tollMetadataCache: CachedTollMetadata | undefined;

  constructor(_config: AppConfig, _storage: StorageService) {}

  private readCachedTollMetadata(): CachedTollMetadata | undefined {
    const cache = this.tollMetadataCache;
    if (!cache) return;
    if (Date.now() - cache.cachedAt >= TOLL_METADATA_TTL_MS) {
      this.tollMetadataCache = undefined;
      return;
    }
    return cache;
  }

  private cacheTollMetadata(rawRates: readonly RawTollRate[]): CachedTollMetadata {
    const byTripName = new Map<string, TollTripMetadata>();
    const routes = new Set<string>();
    for (const r of rawRates) {
      const stateRoute = nonBlank(r.StateRoute);
      if (stateRoute != null) routes.add(stateRoute);
      const tripName = nonBlank(r.TripName);
      if (tripName == null) continue;
      const key = tripName.toLowerCase();
      if (byTripName.has(key)) continue;
      const travelDirection = nonBlank(r.TravelDirection);
      const startLocationName = nonBlank(r.StartLocationName);
      const endLocationName = nonBlank(r.EndLocationName);
      byTripName.set(
        key,
        Object.freeze({
          tripName,
          ...(stateRoute != null && { stateRoute }),
          ...(travelDirection != null && { travelDirection }),
          ...(startLocationName != null && { startLocationName }),
          ...(endLocationName != null && { endLocationName }),
        }),
      );
    }
    const snapshot: CachedTollMetadata = Object.freeze({
      byTripName,
      knownRoutes: Object.freeze([...routes]),
      cachedAt: Date.now(),
    });
    if (byTripName.size > 0) {
      this.tollMetadataCache = snapshot;
    }
    return snapshot;
  }

  private accessCode(): string {
    return getServerConfig().accessCode;
  }

  private fetchJson<T>(
    path: string,
    expectedShape: ExpectedJsonShape,
    ctx: Context,
    deadlineAt?: number,
  ): Promise<T> {
    const url = `${BASE_URL}/${path}${path.includes('?') ? '&' : '?'}AccessCode=${this.accessCode()}`;
    return fetchUpstreamJson<T>({
      url,
      service: SERVICE,
      expectedShape,
      ctx,
      ...(deadlineAt !== undefined && { deadlineAt }),
    });
  }

  async getMountainPasses(ctx: Context): Promise<MountainPass[]> {
    ctx.log.info('Fetching mountain pass conditions');
    const passes = await this.fetchJson<RawMountainPass[]>(
      'MountainPassConditions/MountainPassConditionsREST.svc/GetMountainPassConditionsAsJson',
      'array',
      ctx,
    );
    return passes.map((p) => {
      const restrictionOne = normalizeRestriction(p.RestrictionOne);
      const restrictionTwo = normalizeRestriction(p.RestrictionTwo);
      return {
        ...(p.MountainPassId != null && { mountainPassId: p.MountainPassId }),
        ...textField('mountainPassName', p.MountainPassName),
        ...(p.ElevationInFeet != null && { elevation: p.ElevationInFeet }),
        ...(p.TemperatureInFahrenheit != null && {
          temperatureInFahrenheit: p.TemperatureInFahrenheit,
        }),
        ...textField('weatherCondition', p.WeatherCondition),
        ...textField('roadCondition', p.RoadCondition),
        ...(typeof p.TravelAdvisoryActive === 'boolean' && {
          travelAdvisoryActive: p.TravelAdvisoryActive,
        }),
        ...(restrictionOne && { restrictionOne }),
        ...(restrictionTwo && { restrictionTwo }),
        ...wcfDateField('dateUpdated', p.DateUpdated),
        ...(p.Latitude != null && { latitude: p.Latitude }),
        ...(p.Longitude != null && { longitude: p.Longitude }),
      };
    });
  }

  async searchAlerts(
    params: AlertSearchParams,
    ctx: Context,
  ): Promise<{ alerts: HighwayAlert[]; feedCategories: string[] }> {
    const result = await this.fetchJson<RawHighwayAlert[]>(
      'HighwayAlerts/HighwayAlertsREST.svc/GetAlertsAsJson',
      'array',
      ctx,
    );
    let alerts = result.map(normalizeAlert);
    const feedCategories = [...new Set(alerts.flatMap((a) => a.eventCategory ?? []))].sort();

    if (params.eventCategories) {
      const categories = new Set(params.eventCategories.map((category) => category.toLowerCase()));
      alerts = alerts.filter(
        (a) => a.eventCategory != null && categories.has(a.eventCategory.toLowerCase()),
      );
    }

    if (params.stateRoute) {
      // Compare parsed route designations (supporting multi-route filters, Unicode dashes, and
      // WSDOT spur/couplet/direction suffixes) so "90" matches I-90 without matching SR 290,
      // natural forms ("I-90") resolve against bare "090", and "SR 26" never pulls in US 26.
      const parsedFilter = parseRouteFilter(params.stateRoute);
      alerts = alerts.filter((a) => {
        const start = a.startRoadwayLocation?.roadName;
        const end = a.endRoadwayLocation?.roadName;
        return (
          (start != null && routeFilterMatchesRoad(parsedFilter, start)) ||
          (end != null && routeFilterMatchesRoad(parsedFilter, end))
        );
      });
    }
    if (params.region) {
      const region = params.region.toLowerCase();
      alerts = alerts.filter((a) => a.region?.toLowerCase() === region);
    }
    if (params.startMilepost != null || params.endMilepost != null) {
      // An alert is an extent, so the requested range is tested for overlap against the span
      // between the mileposts the alert reports — a closure running from MP 10 to MP 30 covers a
      // request for MP 20. Mileposts descend on a decreasing-direction record, so the span is
      // taken as min/max rather than assuming start <= end. An alert with no milepost is kept.
      const min = params.startMilepost ?? Number.NEGATIVE_INFINITY;
      const max = params.endMilepost ?? Number.POSITIVE_INFINITY;
      alerts = alerts.filter((a) => {
        const posts = [a.startRoadwayLocation?.milePost, a.endRoadwayLocation?.milePost].filter(
          (mp) => mp != null,
        );
        return posts.length === 0 || (Math.min(...posts) <= max && Math.max(...posts) >= min);
      });
    }

    return { alerts, feedCategories };
  }

  async getTravelTimes(ctx: Context): Promise<TravelTime[]> {
    ctx.log.info('Fetching travel times');
    const times = await this.fetchJson<RawTravelTime[]>(
      'TravelTimes/TravelTimesREST.svc/GetTravelTimesAsJson',
      'array',
      ctx,
    );
    return times.map((t) => ({
      ...(t.TravelTimeID != null && { travelTimeId: t.TravelTimeID }),
      ...textField('name', t.Name),
      ...textField('description', t.Description),
      ...(isMeasuredDuration(t.CurrentTime, t.Distance) && { currentTimeInMinutes: t.CurrentTime }),
      ...(isMeasuredDuration(t.AverageTime, t.Distance) && { averageTimeInMinutes: t.AverageTime }),
      ...wcfDateField('timeUpdated', t.TimeUpdated),
      ...(t.Distance != null && { distanceInMiles: t.Distance }),
      ...(t.StartPoint != null && {
        startPoint: normalizeRoadTimePoint(t.StartPoint),
      }),
      ...(t.EndPoint != null && {
        endPoint: normalizeRoadTimePoint(t.EndPoint),
      }),
    }));
  }

  async getTollRates(ctx: Context): Promise<TollRatesResult> {
    ctx.log.info('Fetching toll rates');
    const deadlineAt = callDeadline();
    const [ratesRead, tripRatesRead] = await Promise.allSettled([
      this.fetchJson<RawTollRate[]>(
        'TollRates/TollRatesREST.svc/GetTollRatesAsJson',
        'array',
        ctx,
        deadlineAt,
      ),
      this.fetchJson<RawTollTripRateVersion>(
        'TollRates/TollRatesREST.svc/GetTollTripRatesAsJson',
        'object',
        ctx,
        deadlineAt,
      ),
    ]);
    if (ratesRead.status === 'rejected') throw ratesRead.reason;

    const rawRates = ratesRead.value;
    this.cacheTollMetadata(rawRates);

    let tripRates: TollTripRatesStatus;
    const tripByName = new Map<string, RawTollTripRate>();
    if (tripRatesRead.status === 'fulfilled') {
      tripRates = { kind: 'read' };
      for (const trip of tripRatesRead.value.Trips ?? []) {
        const key = nonBlank(trip.TripName)?.toLowerCase();
        if (key != null && !tripByName.has(key)) {
          tripByName.set(key, trip);
        }
      }
    } else {
      const err: unknown = tripRatesRead.reason;
      assertDegradableUpstreamError(err, ctx);
      const detail = upstreamFailureDetail(err, 'WSDOT');
      ctx.log.warning('Toll trip rates unavailable; returning rates without sign messages', {
        detail,
      });
      tripRates = { kind: 'unavailable', detail };
    }

    const rates = rawRates.map((r): TollRate => {
      const tripName = nonBlank(r.TripName);
      const joinedTrip = tripName != null ? tripByName.get(tripName.toLowerCase()) : undefined;
      const joinedMessage = nonBlank(joinedTrip?.Message);
      const message = joinedMessage ?? nonBlank(r.CurrentMessage);
      const tollRateInDollars = resolveCurrentTollDollars(
        r.CurrentToll,
        r.TimeUpdated,
        tripRates.kind === 'read',
        joinedMessage,
      );

      return {
        ...(tripName != null && { tripName }),
        ...textField('stateRoute', r.StateRoute),
        ...textField('travelDirection', r.TravelDirection),
        ...(r.StartMilepost != null && { startMilepost: r.StartMilepost }),
        ...(r.EndMilepost != null && { endMilepost: r.EndMilepost }),
        ...(tollRateInDollars !== undefined && { tollRateInDollars }),
        ...(message != null && { message }),
        ...textField('startLocationName', r.StartLocationName),
        ...textField('endLocationName', r.EndLocationName),
        ...(r.StartLatitude != null && { startLatitude: r.StartLatitude }),
        ...(r.StartLongitude != null && { startLongitude: r.StartLongitude }),
        ...(r.EndLatitude != null && { endLatitude: r.EndLatitude }),
        ...(r.EndLongitude != null && { endLongitude: r.EndLongitude }),
        ...wcfDateField('timeUpdated', r.TimeUpdated),
      };
    });

    return { rates, tripRates };
  }

  async getTollRateHistory(
    fromMs: number,
    options: { requireMetadata?: boolean },
    ctx: Context,
  ): Promise<TollRateHistoryResult> {
    let windowEndMs = fromMs + TOLL_HISTORY_WINDOW_MS;
    const fromParam = formatWsdotPacificDateTime(fromMs);
    let toParam = formatWsdotPacificDateTime(windowEndMs);
    if (toParam === fromParam) {
      // During the Pacific DST fall-back hour (01:00–01:59), adding 1 elapsed hour lands on the
      // same wall-clock timestamp; advance to 2 elapsed hours so WSDOT gets a non-zero window.
      windowEndMs = fromMs + 2 * TOLL_HISTORY_WINDOW_MS;
      toParam = formatWsdotPacificDateTime(windowEndMs);
    }
    const historyPath = `TollRates/TollRatesREST.svc/GetTripRatesByDateAsJson?fromDate=${encodeURIComponent(fromParam)}&toDate=${encodeURIComponent(toParam)}`;

    const cached = this.readCachedTollMetadata();
    ctx.log.info('Fetching toll rate history', {
      fromDate: fromParam,
      toDate: toParam,
      metadataCache: cached ? 'hit' : 'miss',
    });

    const deadlineAt = callDeadline();
    let versions: RawTollTripRateVersion[];
    let metadataSnapshot: CachedTollMetadata | undefined = cached;
    let metadata: TollMetadataStatus = { kind: 'read' };

    if (cached) {
      versions = await this.fetchJson<RawTollTripRateVersion[]>(
        historyPath,
        'array',
        ctx,
        deadlineAt,
      );
    } else {
      const [historyRead, metadataRead] = await Promise.allSettled([
        this.fetchJson<RawTollTripRateVersion[]>(historyPath, 'array', ctx, deadlineAt),
        this.fetchJson<RawTollRate[]>(
          'TollRates/TollRatesREST.svc/GetTollRatesAsJson',
          'array',
          ctx,
          deadlineAt,
        ),
      ]);
      if (historyRead.status === 'rejected') throw historyRead.reason;
      versions = historyRead.value;

      if (metadataRead.status === 'fulfilled') {
        metadataSnapshot = this.cacheTollMetadata(metadataRead.value);
      } else {
        const err: unknown = metadataRead.reason;
        if (options.requireMetadata) throw err;
        assertDegradableUpstreamError(err, ctx);
        const detail = upstreamFailureDetail(err, 'WSDOT');
        ctx.log.warning(
          'Toll trip metadata unavailable; returning history rows without route/location labels',
          { detail },
        );
        metadata = { kind: 'unavailable', detail };
      }
    }

    const sortable: Array<{ entry: TollRateHistoryEntry; setAtMs: number }> = [];
    let latestSetAtMs: number | undefined;

    for (const version of versions) {
      const setAtFields = wcfDateFieldWithLocal('setAt', version.LastUpdated);
      const setAtMs = setAtFields.setAt != null ? Date.parse(setAtFields.setAt) : Number.NaN;
      if (!Number.isNaN(setAtMs)) {
        latestSetAtMs = latestSetAtMs === undefined ? setAtMs : Math.max(latestSetAtMs, setAtMs);
      }
      const isMinValue = isWcfMinValue(version.LastUpdated);

      for (const trip of version.Trips ?? []) {
        const tripName = nonBlank(trip.TripName);
        const meta =
          tripName != null ? metadataSnapshot?.byTripName.get(tripName.toLowerCase()) : undefined;
        const message = nonBlank(trip.Message);
        const tollRateInDollars = resolveHistoryTollDollars(trip.Toll, isMinValue, message);

        sortable.push({
          setAtMs: Number.isNaN(setAtMs) ? Number.POSITIVE_INFINITY : setAtMs,
          entry: {
            ...(tripName != null && { tripName }),
            ...(meta?.stateRoute != null && { stateRoute: meta.stateRoute }),
            ...(meta?.travelDirection != null && { travelDirection: meta.travelDirection }),
            ...(meta?.startLocationName != null && { startLocationName: meta.startLocationName }),
            ...(meta?.endLocationName != null && { endLocationName: meta.endLocationName }),
            ...(tollRateInDollars !== undefined && { tollRateInDollars }),
            ...(message != null && { message }),
            ...(version.Version != null && { version: version.Version }),
            ...setAtFields,
          },
        });
      }
    }

    sortable.sort((a, b) => {
      if (a.setAtMs !== b.setAtMs) return a.setAtMs - b.setAtMs;
      const vA = a.entry.version ?? Number.POSITIVE_INFINITY;
      const vB = b.entry.version ?? Number.POSITIVE_INFINITY;
      if (vA !== vB) return vA - vB;
      return (a.entry.tripName ?? '').localeCompare(b.entry.tripName ?? '');
    });

    return {
      entries: sortable.map((item) => item.entry),
      fromMs,
      windowEndMs,
      ...(latestSetAtMs !== undefined && { latestSetAtMs }),
      upstreamVersionCount: versions.length,
      metadata,
      knownRoutes: metadataSnapshot?.knownRoutes ?? [],
    };
  }

  async getBorderCrossings(ctx: Context): Promise<BorderCrossing[]> {
    ctx.log.info('Fetching border crossings');
    const crossings = await this.fetchJson<RawBorderCrossing[]>(
      'BorderCrossings/BorderCrossingsREST.svc/GetBorderCrossingsAsJson',
      'array',
      ctx,
    );
    return crossings.map((c) => ({
      ...textField('crossingName', c.CrossingName),
      // WSDOT emits -1 when a crossing has no current reading — drop it rather than surface a bogus wait.
      ...(c.WaitTime != null && c.WaitTime >= 0 && { waitTimeInMinutes: c.WaitTime }),
      ...wcfDateField('updateTime', c.Time),
      ...(c.BorderCrossingLocation != null && {
        location: {
          ...textField('description', c.BorderCrossingLocation.Description),
          ...textField('roadName', c.BorderCrossingLocation.RoadName),
          ...textField('direction', c.BorderCrossingLocation.Direction),
          // WSDOT currently emits 0 as a placeholder milepost on every border crossing; omit it
          // so callers do not feed MP 0 into I-5 camera/alert queries (preserve non-zero values).
          ...(c.BorderCrossingLocation.MilePost != null &&
            c.BorderCrossingLocation.MilePost !== 0 && {
              milePost: c.BorderCrossingLocation.MilePost,
            }),
          ...(c.BorderCrossingLocation.Latitude != null && {
            latitude: c.BorderCrossingLocation.Latitude,
          }),
          ...(c.BorderCrossingLocation.Longitude != null && {
            longitude: c.BorderCrossingLocation.Longitude,
          }),
        },
      }),
    }));
  }

  async searchCameras(
    params: CameraSearchParams,
    ctx: Context,
  ): Promise<{
    cameras: Camera[];
    absentRegion?: string;
    wrongTypeRoutes?: WrongTypeSuggestion[];
  }> {
    const result = await this.fetchJson<RawCamera[]>(
      'HighwayCameras/HighwayCamerasREST.svc/GetCamerasAsJson',
      'array',
      ctx,
    );
    const allCameras = result.map(normalizeCamera);
    const parsedRoute = params.stateRoute ? parseRouteFilter(params.stateRoute) : undefined;
    // Check wrong-route-type suggestions against the unfiltered whole feed before region,
    // milepost, or titleContains filters can hide cameras.
    const wrongTypeRoutes =
      parsedRoute && parsedRoute.routes.length > 0
        ? findWrongTypeRoutes(parsedRoute.routes, allCameras, (c) =>
            c.roadName != null ? [c.roadName] : [],
          )
        : [];
    const wrongTypeField = wrongTypeRoutes.length > 0 ? { wrongTypeRoutes } : {};

    let cameras = allCameras;
    const region = params.region?.toUpperCase();
    // Check coverage before the other filters can hide cameras in the requested region.
    if (region) {
      cameras = cameras.filter((c) => c.region?.toUpperCase() === region);
      if (cameras.length === 0) return { cameras, absentRegion: region, ...wrongTypeField };
    }

    if (parsedRoute) {
      // Match on parsed route designations (multi-route, Unicode dashes, WSDOT suffixes) so
      // natural forms ("I-90", "SR 520") and padded/bare numbers ("090", "90") resolve cleanly,
      // "90" never substring-matches "SR 290", and prefixed camera road names stay distinct.
      cameras = cameras.filter(
        (c) => c.roadName != null && routeFilterMatchesRoad(parsedRoute, c.roadName),
      );
    }
    if (params.startMilepost != null || params.endMilepost != null) {
      // WSDOT places a camera twice: the feed's whole-number milePost and the decimal milepost its
      // title carries, which can lie miles apart. A camera is kept when either falls in the range.
      // The feed uses airport list positions as mileposts. Exclude those rows even though their
      // normalized milepost is missing. Other rows with no feed milepost retain their passthrough.
      const min = params.startMilepost ?? Number.NEGATIVE_INFINITY;
      const max = params.endMilepost ?? Number.POSITIVE_INFINITY;
      const inRange = (mp: number | undefined) => mp != null && mp >= min && mp <= max;
      cameras = cameras.filter(
        (c) =>
          !isAirportRoad(c.roadName) &&
          (c.milePost == null || inRange(c.milePost) || inRange(c.titleMilePost)),
      );
    }

    return { cameras, ...wrongTypeField };
  }
}

// --- Normalization helpers ---

/**
 * Decide `tollRateInDollars` for `GetTollRatesAsJson` (where `CurrentToll` is in cents):
 * 1. Absent, negative (`< 0`), or `DateTime.MinValue` `TimeUpdated` (year < 1900; absent
 *    `TimeUpdated` is NOT MinValue) → omit.
 * 2. `CurrentToll === 0` with trip-rate read succeeded → keep `0` only if joined `Message` trims
 *    to `"FREE"` (case-insensitive), else omit.
 * 3. `CurrentToll === 0` with trip-rate read unavailable → keep `0` (tool emits degraded notice).
 * 4. Positive `CurrentToll` → `CurrentToll / 100`.
 */
function resolveCurrentTollDollars(
  currentTollCents: number | null | undefined,
  rawTimeUpdated: string | null | undefined,
  tripRatesReadSucceeded: boolean,
  joinedMessage: string | undefined,
): number | undefined {
  if (currentTollCents == null || currentTollCents < 0 || isWcfMinValue(rawTimeUpdated)) {
    return undefined;
  }
  if (currentTollCents === 0) {
    if (!tripRatesReadSucceeded) return 0;
    return isFreeMessage(joinedMessage) ? 0 : undefined;
  }
  return currentTollCents / 100;
}

/**
 * Decide `tollRateInDollars` for `GetTripRatesByDateAsJson` (where `Toll` is already in dollars):
 * omit negative, absent, or MinValue-version tolls, and keep `0` only when `Message` trims to
 * `"FREE"` (case-insensitive).
 */
function resolveHistoryTollDollars(
  tollDollars: number | null | undefined,
  isMinValueVersion: boolean,
  message: string | undefined,
): number | undefined {
  if (tollDollars == null || tollDollars < 0 || isMinValueVersion) return undefined;
  if (tollDollars === 0) return isFreeMessage(message) ? 0 : undefined;
  return tollDollars;
}

/**
 * Reports whether a travel-time figure is a measurement. WSDOT emits 0 rather than null for a
 * corridor it is not currently measuring — the reversible express lanes report 0 while closed in
 * the queried direction — and a corridor with distance cannot be a zero-minute trip. Keyed on the
 * value, not the corridor name: the opposite-direction express lanes carry real measurements under
 * the same naming. A 0 stands when the feed reports no distance, since nothing contradicts it.
 */
function isMeasuredDuration(
  minutes: number | null | undefined,
  distanceInMiles: number | null | undefined,
): minutes is number {
  if (minutes == null) return false;
  return minutes !== 0 || distanceInMiles == null || distanceInMiles === 0;
}

/**
 * Normalizes a travel-time corridor endpoint. WSDOT reports `(0, 0)` placeholder coordinates on
 * some corridors whose milepost and description are populated (e.g. corridors 59 and 60), so
 * coordinates are dropped when both are 0 while keeping every other populated field.
 */
function normalizeRoadTimePoint(pt: RawRoadTimePoint): RoadTimePoint {
  const placeholderCoords = pt.Latitude === 0 && pt.Longitude === 0;
  return {
    ...textField('description', pt.Description),
    ...textField('roadName', pt.RoadName),
    ...textField('direction', pt.Direction),
    ...(pt.MilePost != null && { milePost: pt.MilePost }),
    ...(!placeholderCoords && pt.Latitude != null && { latitude: pt.Latitude }),
    ...(!placeholderCoords && pt.Longitude != null && { longitude: pt.Longitude }),
  };
}

/**
 * WSDOT fills an *unpopulated* roadway location with zeros rather than omitting it — a point alert
 * carries an end location whose MilePost, Latitude, and Longitude are all 0. Those are placeholders,
 * not a position at MP 0 in the Gulf of Guinea, so they are dropped; the road name and direction
 * the record does carry are kept.
 */
function normalizeRoadwayLocation(loc: RawRoadwayLocation): RoadwayLocation {
  const unpopulated = loc.MilePost === 0 && loc.Latitude === 0 && loc.Longitude === 0;
  return {
    ...textField('roadName', loc.RoadName),
    ...textField('direction', loc.Direction),
    ...(!unpopulated && loc.MilePost != null && { milePost: loc.MilePost }),
    ...(!unpopulated && loc.Latitude != null && { latitude: loc.Latitude }),
    ...(!unpopulated && loc.Longitude != null && { longitude: loc.Longitude }),
  };
}

/**
 * A pass restriction, or `undefined` when neither its text nor its direction carries a value —
 * the gate reads the normalized strings, so a whitespace-only pair leaves no empty object behind.
 */
function normalizeRestriction(
  raw: RawTravelRestriction | null | undefined,
): TravelRestriction | undefined {
  const restriction = {
    ...textField('text', raw?.RestrictionText),
    ...textField('travelDirection', raw?.TravelDirection),
  };
  return Object.keys(restriction).length > 0 ? restriction : undefined;
}

/**
 * WSDOT authors alert descriptions in a rich-text editor and ships the markup through — a
 * "read the advisory" link arrives as a raw `<a href=…>` anchor. Both descriptions are rendered
 * to plain text here, before either response path reads them, so `structuredContent` and the
 * `format()` markdown carry the same normalized string. A description that held nothing but
 * markup or whitespace is dropped rather than surfaced as a blank field.
 */
function normalizeAlert(a: RawHighwayAlert): HighwayAlert {
  return {
    ...(a.AlertID != null && { alertId: a.AlertID }),
    ...htmlTextField('headlineDescription', a.HeadlineDescription),
    ...htmlTextField('extendedDescription', a.ExtendedDescription),
    ...textField('eventCategory', a.EventCategory),
    ...textField('eventStatus', a.EventStatus),
    ...textField('priority', a.Priority),
    ...textField('region', a.Region),
    ...textField('county', a.County),
    ...(a.StartRoadwayLocation != null && {
      startRoadwayLocation: normalizeRoadwayLocation(a.StartRoadwayLocation),
    }),
    ...(a.EndRoadwayLocation != null && {
      endRoadwayLocation: normalizeRoadwayLocation(a.EndRoadwayLocation),
    }),
    ...wcfDateField('startTime', a.StartTime),
    ...wcfDateField('endTime', a.EndTime),
    ...wcfDateField('lastUpdatedTime', a.LastUpdatedTime),
  };
}

/** WSDOT classifies airport cameras by their road name regardless of the image owner. */
function isAirportRoad(roadName: string | undefined): boolean {
  return roadName?.toLowerCase() === 'airports';
}

function normalizeCamera(c: RawCamera): Camera {
  const loc = c.CameraLocation;
  const roadName = nonBlank(loc?.RoadName);
  const title = nonBlank(c.Title);
  const titleMilePost = title == null ? undefined : parseTitleMilePost(title);
  return {
    ...(c.CameraID != null && { cameraId: c.CameraID }),
    ...(title != null && { title }),
    ...textField('description', c.Description),
    ...textField('imageUrl', c.ImageURL),
    ...(c.ImageWidth != null && { imageWidth: c.ImageWidth }),
    ...(c.ImageHeight != null && { imageHeight: c.ImageHeight }),
    ...cameraOwner(c),
    ...(roadName != null && { roadName }),
    ...textField('direction', loc?.Direction),
    ...(loc?.MilePost != null && !isAirportRoad(roadName) && { milePost: loc.MilePost }),
    ...(titleMilePost != null && { titleMilePost }),
    ...textField('region', c.Region),
    ...(loc?.Latitude != null && { latitude: loc.Latitude }),
    ...(loc?.Longitude != null && { longitude: loc.Longitude }),
  };
}

/**
 * WSDOT's e-mail sign-up service. The Hood Canal Bridge cameras list a sign-up prompt ("Sign up
 * to receive Hood Canal traffic updates by e-mail.") as their owner, with its URL here.
 */
const SIGN_UP_HOST = 'service.govdelivery.com';

/**
 * The camera's listed owner and owner page, each trimmed and absent when blank. A camera with
 * neither is a WSDOT camera: every such camera's image is served from images.wsdot.wa.gov. The
 * pair is dropped when the page is on the sign-up host, whose "owner" is a prompt, not an owner.
 */
function cameraOwner(c: RawCamera): Pick<Camera, 'owner' | 'ownerUrl'> {
  const ownerUrl = nonBlank(c.OwnerURL);
  if (ownerUrl != null && URL.parse(ownerUrl)?.hostname === SIGN_UP_HOST) return {};
  return { ...textField('owner', c.CameraOwner), ...(ownerUrl != null && { ownerUrl }) };
}

/** First `MP <number>` token, any case: "MP 119.5", "Mp 20.3", "@MP 118.16", "MP .7", "MP 4.3B". */
const TITLE_MP = /\bMP\s*(\d+(?:\.\d+)?|\.\d+)/i;
/** A bare milepost after "at" or "@", closed by a colon: "I-5 at 133.7:", "I-5 @ 119:". */
const TITLE_AT_MILEPOST = /(?:\bat|@)\s*(\d+(?:\.\d+)?|\.\d+)\s*:/i;

/**
 * The milepost a camera title carries — the first MP token, else an "at"/"@" number before a
 * colon — or `undefined` when it has neither ("SR 7 at 152nd St S"). A trailing letter is not part
 * of the number ("MP 4.3B" is 4.3). Runs over upstream titles only, never caller text.
 */
function parseTitleMilePost(title: string): number | undefined {
  const digits = (TITLE_MP.exec(title) ?? TITLE_AT_MILEPOST.exec(title))?.[1];
  return digits == null ? undefined : Number(digits);
}

// --- Init/accessor pattern ---

let _service: TrafficApiService | undefined;

export function initTrafficApiService(config: AppConfig, storage: StorageService): void {
  _service = new TrafficApiService(config, storage);
}

export function getTrafficApiService(): TrafficApiService {
  if (!_service) {
    throw new Error('TrafficApiService not initialized — call initTrafficApiService() in setup()');
  }
  return _service;
}
