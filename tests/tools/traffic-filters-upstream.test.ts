/**
 * @fileoverview Runs the camera, alert, and toll filters over the real TrafficApiService:
 * raw upstream JSON through normalization, the service-side route/region/milepost filters, the
 * handler-side title and toll-route filters, paging, and the wire envelope. The tool tests stub
 * the service module; these stub only `fetch`, so the composition the service and handler share
 * is exercised as it runs in production. The same path carries upstream failures: the service
 * names the reason, and the tool's declared recovery hint reaches the client.
 * @module tests/tools/traffic-filters-upstream.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({ accessCode: 'test-access-code' }),
}));

import { getTollRates } from '@/mcp-server/tools/definitions/get-toll-rates.tool.js';
import { searchAlerts } from '@/mcp-server/tools/definitions/search-alerts.tool.js';
import { searchCameras } from '@/mcp-server/tools/definitions/search-cameras.tool.js';
import { initTrafficApiService } from '@/services/traffic/traffic-service.js';
import { formattedText, markdownText, wireError } from '../helpers/assertions.js';

const CAMERAS_URL = /\/HighwayCameras\/HighwayCamerasREST\.svc\/GetCamerasAsJson\?/;
const ALERTS_URL = /\/HighwayAlerts\/HighwayAlertsREST\.svc\/GetAlertsAsJson\?/;
const TOLLS_URL = /\/TollRates\/TollRatesREST\.svc\/GetTollRatesAsJson\?/;
const TRIP_RATES_URL = /\/TollRates\/TollRatesREST\.svc\/GetTollTripRatesAsJson\?/;

const rawCamera = (
  id: number,
  title: string | null,
  roadName: string,
  milePost: number | null,
  region = 'SC',
) => ({
  CameraID: id,
  Title: title,
  Description: null,
  ImageURL: `https://images.wsdot.wa.gov/sc/${id}.jpg`,
  Region: region,
  CameraLocation: { RoadName: roadName, MilePost: milePost, Direction: 'B' },
});

/** The live I-90 MP 50–55 window, plus a Snoqualmie title off the route and one camera with no title. */
const rawCameras = [
  rawCamera(1099, 'I-90 at MP 51.3: Franklin Falls', 'I-90', 51.3),
  rawCamera(1100, 'I-90 at MP 52: Snoqualmie Summit', 'I-90', 52),
  rawCamera(9428, 'I-90 at MP 53.4: East Snoqualmie Summit', 'I-90', 53.4),
  rawCamera(1102, 'I-90 at MP 55.1: Hyak', 'I-90', 55.1),
  rawCamera(10296, 'I-90 at MP 54.5: Hyak Hill', 'I-90', 54.5),
  rawCamera(10070, 'I-90 at MP 55.2: ', 'I-90', 55.2),
  rawCamera(1500, 'SR 18 at MP 1: Snoqualmie Parkway', 'SR 18', 1, 'NW'),
  rawCamera(1101, null, 'I-90', 52.5),
];

const rawToll = (tripName: string, stateRoute: string, direction: string) => ({
  TripName: tripName,
  StateRoute: stateRoute,
  TravelDirection: direction,
  CurrentToll: 125,
  StartLocationName: 'Start',
  EndLocationName: 'End',
});

const rawTolls = [
  rawToll('099tp03268', '099', 'S'),
  rawToll('405tp01351', '405', 'N'),
  rawToll('167tp02565', '167', 'S'),
  rawToll('520tp00422', '520', 'E'),
  rawToll('405tp02718', '405', 'S'),
];

let http: ReturnType<typeof createFetchMock>;

beforeEach(() => {
  initTrafficApiService({} as never, {} as never);
  // Strict: any request no route matches throws, so an unexpected upstream call fails the test.
  http = createFetchMock([
    { method: 'GET', match: CAMERAS_URL, respond: Response.json(rawCameras) },
    { method: 'GET', match: TOLLS_URL, respond: Response.json(rawTolls) },
    { method: 'GET', match: TRIP_RATES_URL, respond: Response.json({ Trips: [] }) },
  ]);
  http.install();
});

afterEach(() => http.restore());

const ids = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  (result.structuredContent as { cameras: { cameraId?: number }[] }).cameras.map((c) => c.cameraId);

const searchCameraSet = [
  rawCamera(9826, 'Bellingham International Airport', 'Airports', 4, 'WA'),
  rawCamera(8310, 'I-90 at MP 220: US 395 Interchange @ Ritzville (1)', 'I-90', 218, 'ER'),
  rawCamera(7000, 'Ferry terminal', 'Ferries', 4, 'WA'),
  rawCamera(9001, 'I-90 at MP 52: Without feed mileage', 'I-90', null, 'SC'),
];

/** Exercise the actual service with one controlled upstream feed. */
function serveFeed(url: RegExp, rows: readonly object[]) {
  http.restore();
  http = createFetchMock([{ method: 'GET', match: url, respond: Response.json(rows) }]);
  http.install();
}

describe('wsdot_search_cameras over the real service', () => {
  it('keeps #48 title matches and cameras with no feed milepost, and keeps ferry mileage', async () => {
    serveFeed(CAMERAS_URL, searchCameraSet);
    expect(
      ids(
        await runToolContract(searchCameras, {
          stateRoute: 'I-90',
          startMilepost: 219.5,
          endMilepost: 220.5,
        }),
      ),
    ).toEqual([8310, 9001]);
    expect(
      ids(
        await runToolContract(searchCameras, {
          stateRoute: 'Ferries',
          startMilepost: 4,
          endMilepost: 4,
        }),
      ),
    ).toEqual([7000]);
  });

  it('returns airports without fictitious mileage on either surface', async () => {
    serveFeed(CAMERAS_URL, searchCameraSet);
    const result = await runToolContract(searchCameras, {
      region: 'WA',
      titleContains: 'Bellingham',
    });
    expect(result.structuredContent).toMatchObject({ cameras: [{ cameraId: 9826 }] });
    expect(result.structuredContent).not.toMatchObject({ cameras: [{ milePost: 4 }] });
    expect(formattedText(result.content)).toContain('**Location:** Airports B');
    expect(formattedText(result.content)).not.toContain('MP 4');
  });

  it.each([{ startMilepost: 3 }, { endMilepost: 5 }, { startMilepost: 3, endMilepost: 5 }])(
    'excludes airports with milepost bounds %j',
    async (bounds) => {
      serveFeed(CAMERAS_URL, searchCameraSet);
      const result = await runToolContract(searchCameras, { region: 'WA', ...bounds });
      expect(ids(result)).toEqual([7000]);
      expect(formattedText(result.content)).toContain('Ferries B MP 4');
      expect(formattedText(result.content)).not.toContain('Bellingham');
    },
  );

  it('distinguishes an absent region from a filter miss using one feed request', async () => {
    serveFeed(CAMERAS_URL, searchCameraSet);
    const absent = await runToolContract(searchCameras, {
      region: ' os ',
      stateRoute: 'I-5',
      limit: 501,
    });
    expect(absent.structuredContent).toMatchObject({
      totalCount: 0,
      notice:
        'No cameras in region OS are currently listed in the WSDOT feed. limit 501 exceeds the maximum of 500; using limit 500.',
    });
    expect(formattedText(absent.content, 1)).toContain(
      'No cameras in region OS are currently listed',
    );
    expect(http.calls).toHaveLength(1);

    const present = await runToolContract(searchCameras, { region: ' er ', stateRoute: 'I-5' });
    expect(present.structuredContent).toMatchObject({
      totalCount: 0,
      notice: expect.stringContaining('No cameras matched the applied filters'),
    });
  });

  it('returns a restored OS camera when requested with padding and lowercase', async () => {
    serveFeed(CAMERAS_URL, [
      ...searchCameraSet,
      rawCamera(3059, 'I-205 at Stafford Rd.', 'I-205', 3, 'OS'),
    ]);
    const result = await runToolContract(searchCameras, { region: ' os ' });
    expect(ids(result)).toEqual([3059]);
    expect(formattedText(result.content)).toContain('**Region:** OS');
  });

  it('intersects titleContains with the route and milepost filters', async () => {
    const result = await runToolContract(searchCameras, {
      stateRoute: 'I-90',
      startMilepost: 50,
      endMilepost: 55,
      titleContains: 'Snoqualmie',
    });
    expect(result.isError).toBeFalsy();
    expect(ids(result)).toEqual([1100, 9428]);
    expect(result.structuredContent).toMatchObject({ totalCount: 2, hasMore: false });
    expect(http.calls).toHaveLength(1);
  });

  it('drops the route and milepost filters without dropping the title match', async () => {
    const result = await runToolContract(searchCameras, { titleContains: 'Snoqualmie' });
    expect(ids(result)).toEqual([1100, 1500, 9428]);
  });

  it('supports multi-route filters, wrong-type guidance, and dash-folded titleContains (#78, #80, #85)', async () => {
    serveFeed(CAMERAS_URL, [
      rawCamera(1, 'I-5 at MP 167: Mercer St', 'I-5', 167, 'NW'),
      rawCamera(2, 'SR 520 at MP 4: Evergreen Point', 'SR 520', 4, 'NW'),
      rawCamera(3, 'US 101 at MP 10: Olympia', 'US 101', 10, 'OL'),
      rawCamera(4, 'Ed Carlson Memorial \u2013 S Lewis County Airport', 'Airports', 1, 'WA'),
      rawCamera(5, 'SR 26 at MP 20: Washtucna', 'SR 26', 20, 'ER'),
      rawCamera(6, 'US 26 at MP 5: Oregon', 'US 26', 5, 'OS'),
    ]);

    const multi = await runToolContract(searchCameras, { stateRoute: 'I-5, SR 101' });
    expect(ids(multi)).toEqual([1]);
    expect((multi.structuredContent as { notice: string }).notice).toContain(
      'No cameras on SR 101. The feed lists that number as US 101 (1 camera). Pass "US 101".',
    );

    const wrongOnly = await runToolContract(searchCameras, { stateRoute: 'SR 101' });
    expect(ids(wrongOnly)).toEqual([]);
    expect((wrongOnly.structuredContent as { notice: string }).notice).toBe(
      'No cameras on SR 101. The feed lists that number as US 101 (1 camera). Pass "US 101".',
    );

    const wrongWithRegion = await runToolContract(searchCameras, {
      stateRoute: 'SR 101',
      region: 'NW',
    });
    expect(ids(wrongWithRegion)).toEqual([]);
    expect((wrongWithRegion.structuredContent as { notice: string }).notice).toBe(
      'No cameras on SR 101. The feed lists that number statewide as US 101 (1 camera). Pass "US 101" (and broaden other filters if none match).',
    );

    const rightTypeWrongRegion = await runToolContract(searchCameras, {
      stateRoute: 'US 101',
      region: 'NW',
    });
    expect((rightTypeWrongRegion.structuredContent as { notice: string }).notice).toContain(
      'No cameras matched the applied filters',
    );

    const multiPrefix = await runToolContract(searchCameras, { stateRoute: 'I-26' });
    expect((multiPrefix.structuredContent as { notice: string }).notice).toBe(
      'No cameras on I-26. The feed lists that number as SR 26 (1 camera) and US 26 (1 camera). Pass "SR 26" or "US 26".',
    );

    const dashedTitle = await runToolContract(searchCameras, {
      titleContains: 'Memorial - S Lewis',
    });
    expect(ids(dashedTitle)).toEqual([4]);
  });

  it('keeps a camera with no title in an unfiltered call and excludes it from a title match', async () => {
    const all = await runToolContract(searchCameras, { stateRoute: 'I-90' });
    expect(ids(all)).toContain(1101);
    const titled = await runToolContract(searchCameras, {
      stateRoute: 'I-90',
      titleContains: 'i-90',
    });
    expect(titled.isError).toBeFalsy();
    expect(ids(titled)).not.toContain(1101);
    expect(ids(titled)).toHaveLength(6);
  });
});

const rawAlerts = [
  {
    AlertID: 725201,
    EventCategory: 'Debris',
    EndTime: '/Date(1795460400000-0800)/',
    EventStatus: 'Open',
    Region: 'Southwest',
  },
  { AlertID: 727749, EventCategory: 'Collision report', Region: 'Northwest' },
  {
    AlertID: 727747,
    EventCategory: 'Construction',
    EventStatus: 'Open',
    Region: 'Northwest',
    StartRoadwayLocation: { RoadName: '005', MilePost: 240 },
    EndRoadwayLocation: { RoadName: '005', MilePost: 242 },
  },
  {
    AlertID: 727748,
    EventCategory: 'Collision',
    EventStatus: 'Open',
    Region: 'Northwest',
    EndTime: '2026-11-28T00:00:00Z',
  },
  {
    AlertID: 727750,
    EventCategory: 'Collision',
    Region: 'Northwest',
    EndTime: '2026-11-29T00:00:00Z',
  },
  { AlertID: 727751, EventCategory: 'Collision', Region: 'Northwest', EndTime: '2026-11-27' },
  { AlertID: 727752, EventCategory: 'Collision', Region: 'Northwest', EndTime: 'invalid time' },
];

describe('wsdot_search_alerts over the real service', () => {
  beforeEach(() => serveFeed(ALERTS_URL, rawAlerts));

  it('matches a narrow query that falls inside an alert extent', async () => {
    const result = await runToolContract(searchAlerts, {
      stateRoute: 'I-5',
      startMilepost: 240.5,
      endMilepost: 241,
    });
    expect(result.structuredContent).toMatchObject({ alerts: [{ alertId: 727747 }] });
  });

  it('matches any exact category case-insensitively, before paging and with geographic filters', async () => {
    const result = await runToolContract(searchAlerts, {
      stateRoute: 'I-5',
      region: 'Northwest',
      startMilepost: 240.5,
      endMilepost: 241,
      eventCategories: [' collision ', ' CONSTRUCTION ', ' '],
      limit: 1,
    });
    expect(result.structuredContent).toMatchObject({
      alerts: [{ alertId: 727747 }],
      appliedFilters: { eventCategories: ['collision', 'CONSTRUCTION'] },
      totalCount: 1,
      hasMore: false,
    });
    expect(formattedText(result.content, 1)).toContain(
      '**Event categories:** collision, CONSTRUCTION',
    );
    const again = await runToolContract(searchAlerts, {
      eventCategories: ['collision'],
      limit: 2,
      offset: 2,
    });
    expect(again.structuredContent).toMatchObject({
      totalCount: 4,
      alerts: [{ alertId: 727751 }, { alertId: 727752 }],
      nextOffset: null,
    });
  });

  it('omits blank categories and lists statewide vocabulary when no filters match', async () => {
    const blank = await runToolContract(searchAlerts, { eventCategories: [' ', ''] });
    expect(blank.structuredContent).toMatchObject({ totalCount: 7, appliedFilters: {} });
    expect(blank.structuredContent).not.toMatchObject({
      appliedFilters: { eventCategories: expect.anything() },
    });
    const empty = await runToolContract(searchAlerts, {
      region: 'Northwest',
      eventCategories: ['Debris'],
    });
    expect(empty.structuredContent).toMatchObject({
      totalCount: 0,
      notice: expect.stringContaining('Collision, Collision report, Construction, Debris'),
    });
    expect(formattedText(empty.content, 1)).toContain(
      'Collision, Collision report, Construction, Debris',
    );
    expect(http.calls).toHaveLength(2);
  });

  it('preserves literal statewide category names in both notice surfaces', async () => {
    const category = 'Road *work* [details](https://example.com)';
    serveFeed(ALERTS_URL, [{ AlertID: 1, EventCategory: category }]);
    const result = await runToolContract(searchAlerts, { eventCategories: ['Collision'] });
    const notice = `No alerts matched the applied filters. Try removing one or more filters to broaden results. Event categories in the statewide feed: ${category}.`;
    expect(result.structuredContent).toMatchObject({ notice });
    expect(markdownText(formattedText(result.content, 1))).toContain(notice);
  });

  it.each([{ eventCategories: [{ label: 'Collision' }] }, { eventCategories: ['x'.repeat(201)] }])(
    'rejects invalid category input %j before fetching the feed',
    async (input) => {
      const result = await runToolContract(searchAlerts, input as never);
      expect(wireError(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      expect(formattedText(result.content)).toContain('eventCategories');
      expect(http.calls).toHaveLength(0);
    },
  );

  it('matches multi-route alert filters and notes unmatched routes on partial matches (#78, #79)', async () => {
    serveFeed(ALERTS_URL, [
      { AlertID: 1, StartRoadwayLocation: { RoadName: '005', MilePost: 165 } },
      { AlertID: 2, StartRoadwayLocation: { RoadName: '090', MilePost: 30 } },
      { AlertID: 728950, StartRoadwayLocation: { RoadName: '510SPYELMLP', MilePost: 10 } },
    ]);
    const both = await runToolContract(searchAlerts, { stateRoute: 'I-5 and I-90' });
    expect((both.structuredContent as { totalCount: number }).totalCount).toBe(2);

    const partial = await runToolContract(searchAlerts, { stateRoute: 'I-5, SR 999' });
    expect((partial.structuredContent as { totalCount: number }).totalCount).toBe(1);
    expect((partial.structuredContent as { notice: string }).notice).toContain(
      'No alerts matched SR 999.',
    );

    const spur = await runToolContract(searchAlerts, { stateRoute: 'SR 510' });
    expect((spur.structuredContent as { alerts: { alertId: number }[] }).alerts).toMatchObject([
      { alertId: 728950 },
    ]);
  });

  it('counts strictly past end instants on the current page and keeps open alerts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T00:00:00Z'));
    try {
      const first = await runToolContract(searchAlerts, { limit: 1 });
      expect(first.structuredContent).toMatchObject({
        alerts: [{ alertId: 725201, eventStatus: 'Open', endTime: '2026-11-23T19:00:00.000Z' }],
        nextOffset: 1,
        notice:
          'Showing alerts 1–1 of 7. 1 alert on this page has an end time that has already passed. WSDOT still lists it in the feed. Pass offset=1 for the next page.',
      });
      expect(formattedText(first.content, 1)).toContain('1 alert on this page has an end time');
      const onward = await runToolContract(searchAlerts, { limit: 501, offset: 1 });
      expect(onward.structuredContent).toMatchObject({
        notice: 'Showing alerts 2–7 of 7. limit 501 exceeds the maximum of 500; using limit 500.',
      });
      const pastEnd = await runToolContract(searchAlerts, {
        eventCategories: ['Debris'],
        offset: 1,
      });
      expect(pastEnd.structuredContent).toMatchObject({
        alerts: [],
        notice: expect.stringContaining('Offset 1 is past the end'),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('wsdot_get_toll_rates over the real service', () => {
  const trips = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { rates: { tripName?: string }[] }).rates.map((r) => r.tripName);

  it('matches the normalized feed value against its posted designation', async () => {
    expect(trips(await runToolContract(getTollRates, { stateRoute: 'I-405' }))).toEqual([
      '405tp01351',
      '405tp02718',
    ]);
    expect(trips(await runToolContract(getTollRates, { stateRoute: 'SR 405' }))).toEqual([]);
    expect(trips(await runToolContract(getTollRates, { stateRoute: '0520' }))).toEqual([
      '520tp00422',
    ]);
  });

  it('names the tolled routes present in the feed when a route has no facility', async () => {
    const result = await runToolContract(getTollRates, { stateRoute: 'SR 2' });
    expect((result.structuredContent as { notice: string }).notice).toContain(
      'SR 99, SR 167, I-405, SR 520',
    );
  });

  it('matches all routes in a multi-route stateRoute filter and notes any unmatched route (#78)', async () => {
    const result = await runToolContract(getTollRates, { stateRoute: 'I-5, SR 520' });
    expect(trips(result)).toEqual(['520tp00422']);
    expect((result.structuredContent as { notice: string }).notice).toContain('I-5');
    expect((result.structuredContent as { notice: string }).notice).toContain('No tolled facility');
  });
});

describe('upstream failures over the real service', () => {
  /** Swap the stubbed toll feed for a single failing response. */
  function serveTolls(response: Response) {
    http.restore();
    http = createFetchMock([
      { method: 'GET', match: TOLLS_URL, respond: response },
      { method: 'GET', match: TRIP_RATES_URL, respond: Response.json({ Trips: [] }) },
    ]);
    http.install();
  }

  it('fills the declared api_unavailable hint on a non-2xx', async () => {
    // A 4xx that does not name the access code: api_unavailable, and non-retryable, so one request.
    serveTolls(
      new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain' } }),
    );
    const error = wireError(await runToolContract(getTollRates, {}));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      reason: 'api_unavailable',
      status: 400,
      recovery: { hint: expect.stringContaining('Retry in 30 seconds') },
    });
  });

  it('names the retried request in the caller’s words when a 5xx outlasts its retries', async () => {
    serveTolls(
      new Response('Service Unavailable', {
        status: 503,
        headers: { 'content-type': 'text/plain' },
      }),
    );
    vi.useFakeTimers();
    try {
      const pending = runToolContract(getTollRates, {});
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(wireError(result).data).toMatchObject({
        reason: 'api_unavailable',
        status: 503,
        retryAttempts: 4,
        operation: 'WSDOT Traffic API request',
      });
      expect(JSON.stringify(result)).not.toMatch(/TrafficApiService|fetchJson/);
      expect(http.calls.filter((c) => TOLLS_URL.test(c.request.url))).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fills the declared invalid_access_code hint on a 401', async () => {
    serveTolls(
      new Response('Unauthorized', { status: 401, headers: { 'content-type': 'text/plain' } }),
    );
    const error = wireError(await runToolContract(getTollRates, {}));
    expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(error.data).toMatchObject({
      reason: 'invalid_access_code',
      status: 401,
      recovery: { hint: expect.stringContaining('WSDOT_ACCESS_CODE') },
    });
  });
});
