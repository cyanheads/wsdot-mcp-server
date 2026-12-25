/**
 * @fileoverview Tests for TrafficApiService normalization logic: raw → domain type
 * mapping, HTTP error handling, HTML detection, and sparse upstream payloads.
 * All external HTTP is mocked — no real network calls.
 * @module tests/services/traffic-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Inline TrafficApiService so we can call normalization helpers directly
// without triggering the global init singleton.
// We import the class directly (not the singleton accessor).
// ---------------------------------------------------------------------------

// Mock getServerConfig so the class doesn't read env vars at instantiation
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ accessCode: 'test-access-code' }),
}));

// Mock withRetry to execute the wrapped function immediately (no retries), forwarding
// signal and deadlineMs so the shared deadline and timeout boundary are still exercised.
vi.mock('@cyanheads/mcp-ts-core/utils', () => ({
  withRetry: (
    fn: (attempt: { signal: AbortSignal; remainingMs: number }) => Promise<unknown>,
    options?: { signal?: AbortSignal; deadlineMs?: number },
  ) =>
    fn({
      signal: options?.signal ?? new AbortController().signal,
      remainingMs: options?.deadlineMs ?? Number.POSITIVE_INFINITY,
    }),
}));

import { type CameraSearchParams, TrafficApiService } from '@/services/traffic/traffic-service.js';
import type { Camera } from '@/services/traffic/types.js';
import { nth } from '../helpers/assertions.js';

/**
 * Obviously-fake stand-in for the credential. It matches the value returned by the mocked
 * `getServerConfig` above, so a leak assertion checks the real thing the service builds URLs with.
 */
const ACCESS_CODE = 'test-access-code';

/**
 * A request no test stubbed rejects, naming the endpoint (query string dropped, so the credential
 * never enters the message). The file-level reset below restores this default before every test,
 * so one test's `mockResolvedValue` cannot answer a later test's request.
 */
const mockFetch = vi.fn<(url: string | URL | Request) => Promise<unknown>>((url) =>
  Promise.reject(new Error(`Unstubbed fetch: ${String(url).split('?')[0]}`)),
);
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
});

// Helper to build a Response-like object
function makeResponse(body: unknown, status = 200, contentType = 'application/json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (h: string) => (h === 'content-type' ? contentType : null) },
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

describe('TrafficApiService — mountain pass normalization', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new TrafficApiService({} as never, {} as never);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('maps all raw fields to domain fields', async () => {
    const raw = [
      {
        MountainPassId: 1,
        MountainPassName: 'Snoqualmie Pass',
        ElevationInFeet: 3022,
        TemperatureInFahrenheit: 28,
        WeatherCondition: 'Snow',
        RoadCondition: 'Snow and Ice Covered',
        TravelAdvisoryActive: true,
        RestrictionOne: {
          RestrictionText: 'Traction Tires Required',
          TravelDirection: 'Eastbound',
        },
        DateUpdated: '/Date(1700000000000-0800)/',
        Latitude: 47.4273,
        Longitude: -121.4128,
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const passes = await svc.getMountainPasses(ctx);

    expect(passes).toHaveLength(1);
    const p = nth(passes);
    expect(p.mountainPassId).toBe(1);
    expect(p.mountainPassName).toBe('Snoqualmie Pass');
    expect(p.elevation).toBe(3022);
    expect(p.temperatureInFahrenheit).toBe(28);
    expect(p.weatherCondition).toBe('Snow');
    expect(p.roadCondition).toBe('Snow and Ice Covered');
    expect(p.travelAdvisoryActive).toBe(true);
    expect(p.restrictionOne?.text).toBe('Traction Tires Required');
    expect(p.restrictionOne?.travelDirection).toBe('Eastbound');
    // WCF date decoded to ISO 8601
    expect(p.dateUpdated).toBe('2023-11-14T22:13:20.000Z');
    expect(p.latitude).toBe(47.4273);
    expect(p.longitude).toBe(-121.4128);
  });

  it('omits optional fields when raw values are null', async () => {
    const raw = [
      {
        MountainPassId: 2,
        MountainPassName: 'Blewett Pass',
        ElevationInFeet: null,
        TemperatureInFahrenheit: null,
        WeatherCondition: null,
        RoadCondition: null,
        TravelAdvisoryActive: null,
        RestrictionOne: null,
        Latitude: null,
        Longitude: null,
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const passes = await svc.getMountainPasses(ctx);

    const p = nth(passes);
    expect(p.mountainPassId).toBe(2);
    expect(p.mountainPassName).toBe('Blewett Pass');
    expect('elevation' in p).toBe(false);
    expect('temperatureInFahrenheit' in p).toBe(false);
    expect('weatherCondition' in p).toBe(false);
    expect('roadCondition' in p).toBe(false);
    expect('travelAdvisoryActive' in p).toBe(false);
    expect('restrictionOne' in p).toBe(false);
    expect('latitude' in p).toBe(false);
    expect('longitude' in p).toBe(false);
  });

  it('keeps a pass with no ID or name without fabricating either', async () => {
    const raw = [
      { MountainPassId: null, MountainPassName: null, RoadCondition: 'Bare and dry' },
      { RoadCondition: 'Wet' },
      { MountainPassName: '', WeatherCondition: 'Rain' },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const passes = await svc.getMountainPasses(ctx);
    expect(passes).toEqual([
      { roadCondition: 'Bare and dry' },
      { roadCondition: 'Wet' },
      { weatherCondition: 'Rain' },
    ]);
  });

  it('omits restrictionOne when both text and travelDirection are absent', async () => {
    const raw = [
      {
        MountainPassId: 3,
        MountainPassName: 'White Pass',
        RestrictionOne: { RestrictionText: null, TravelDirection: null },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const passes = await svc.getMountainPasses(ctx);
    expect('restrictionOne' in nth(passes)).toBe(false);
  });

  it('omits dateUpdated when DateUpdated is the .NET MinValue sentinel', async () => {
    const raw = [
      {
        MountainPassId: 4,
        MountainPassName: 'Cayuse Pass',
        DateUpdated: '/Date(-62135568000000-0800)/',
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const passes = await svc.getMountainPasses(ctx);
    expect('dateUpdated' in nth(passes)).toBe(false);
  });

  it('returns empty array when API returns []', async () => {
    mockFetch.mockResolvedValue(makeResponse([]));
    const ctx = createMockContext();
    const passes = await svc.getMountainPasses(ctx);
    expect(passes).toHaveLength(0);
  });
});

describe('TrafficApiService — alert normalization', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new TrafficApiService({} as never, {} as never);
  });

  afterEach(() => vi.clearAllMocks());

  it('maps raw alert fields to domain fields', async () => {
    const raw = [
      {
        AlertID: 101,
        HeadlineDescription: 'I-90 Closure',
        ExtendedDescription: 'All lanes blocked',
        EventCategory: 'Closure',
        EventStatus: 'Active',
        Priority: 'High',
        Region: 'Northwest',
        County: 'King',
        StartRoadwayLocation: {
          RoadName: 'I-90',
          Direction: 'Both',
          MilePost: 30,
          Latitude: 47.5,
          Longitude: -121.7,
        },
        StartTime: '/Date(1700000000000-0800)/',
        LastUpdatedTime: '/Date(1700001000000-0800)/',
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { alerts } = await svc.searchAlerts({}, ctx);

    expect(alerts).toHaveLength(1);
    const a = nth(alerts);
    expect(a.alertId).toBe(101);
    expect(a.headlineDescription).toBe('I-90 Closure');
    expect(a.eventCategory).toBe('Closure');
    expect(a.region).toBe('Northwest');
    expect(a.startRoadwayLocation?.roadName).toBe('I-90');
    expect(a.startRoadwayLocation?.milePost).toBe(30);
    // WCF dates decoded to ISO 8601
    expect(a.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(a.lastUpdatedTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('omits optional fields when raw values are null', async () => {
    const raw = [
      {
        AlertID: 102,
        HeadlineDescription: null,
        EventCategory: null,
        StartRoadwayLocation: null,
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { alerts } = await svc.searchAlerts({}, ctx);
    const a = nth(alerts);
    expect(a.alertId).toBe(102);
    expect('headlineDescription' in a).toBe(false);
    expect('eventCategory' in a).toBe(false);
    expect('startRoadwayLocation' in a).toBe(false);
  });

  it('normalizes anchor markup in both descriptions to plain text with the destination inlined', async () => {
    const raw = [
      {
        AlertID: 705368,
        HeadlineDescription:
          'Ramp closed near Tacoma. <a href="https://content.govdelivery.com/accounts/WADOT/bulletins/420b6e6">Read the travel advisory</a>.',
        ExtendedDescription:
          'Detour posted. <a href="https://wsdot.wa.gov/x">Project webpage</a> has schedules.',
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const a = nth((await svc.searchAlerts({}, createMockContext())).alerts);

    expect(a.headlineDescription).toBe(
      'Ramp closed near Tacoma. Read the travel advisory (https://content.govdelivery.com/accounts/WADOT/bulletins/420b6e6).',
    );
    expect(a.extendedDescription).toBe(
      'Detour posted. Project webpage (https://wsdot.wa.gov/x) has schedules.',
    );
    expect(a.headlineDescription).not.toContain('<a');
    expect(a.extendedDescription).not.toContain('<a');
  });

  it('normalizes an anchor whose href is unquoted', async () => {
    // Two anchors in the live feed carry a bare href; a quoted-attribute-only fix misses them.
    const raw = [
      {
        AlertID: 705369,
        HeadlineDescription:
          'Kansas Street work continues. <a href=https://www.cityoforting.org/government/project-updates/kansas-street-reconstruction>Project updates</a>.',
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const a = nth((await svc.searchAlerts({}, createMockContext())).alerts);
    expect(a.headlineDescription).toBe(
      'Kansas Street work continues. Project updates (https://www.cityoforting.org/government/project-updates/kansas-street-reconstruction).',
    );
  });

  it('leaves a description carrying no markup byte-identical', async () => {
    const plain = 'All lanes blocked at MP 30.  Expect delays.';
    const raw = [{ AlertID: 705370, HeadlineDescription: plain, ExtendedDescription: plain }];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const a = nth((await svc.searchAlerts({}, createMockContext())).alerts);
    expect(a.headlineDescription).toBe(plain);
    expect(a.extendedDescription).toBe(plain);
  });

  it('omits a description that normalizes to nothing', async () => {
    // The live feed ships an empty ExtendedDescription on most alerts; a description that is only
    // markup reduces to the same thing, and neither is worth a blank field on the wire.
    const raw = [
      { AlertID: 705371, HeadlineDescription: 'Real headline.', ExtendedDescription: '' },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const a = nth((await svc.searchAlerts({}, createMockContext())).alerts);
    expect(a.headlineDescription).toBe('Real headline.');
    expect('extendedDescription' in a).toBe(false);
  });

  it('always uses GetAlertsAsJson endpoint (no SearchAlertsAsJson)', async () => {
    mockFetch.mockResolvedValue(makeResponse([]));
    const ctx = createMockContext();
    await svc.searchAlerts({ stateRoute: '090' }, ctx);
    const url: string = nth(mockFetch.mock.calls)[0] as string;
    expect(url).toContain('GetAlertsAsJson');
    expect(url).not.toContain('SearchAlertsAsJson');
  });

  it('filters alerts by stateRoute client-side against roadName', async () => {
    const raw = [
      {
        AlertID: 1,
        Region: 'Northwest',
        StartRoadwayLocation: { RoadName: '090', MilePost: 30 },
      },
      {
        AlertID: 2,
        Region: 'Northwest',
        StartRoadwayLocation: { RoadName: '005', MilePost: 170 },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { alerts } = await svc.searchAlerts({ stateRoute: '090' }, ctx);
    expect(alerts).toHaveLength(1);
    expect(nth(alerts).alertId).toBe(1);
  });

  it('matches natural stateRoute forms and rejects substring false positives (I-90 vs SR 290)', async () => {
    const raw = [
      { AlertID: 1, StartRoadwayLocation: { RoadName: 'I-90', MilePost: 30 } },
      { AlertID: 2, StartRoadwayLocation: { RoadName: 'SR 290', MilePost: 8 } },
    ];

    mockFetch.mockResolvedValue(makeResponse(raw));
    const { alerts: natural } = await svc.searchAlerts({ stateRoute: 'I-90' }, createMockContext());
    expect(natural.map((a) => a.alertId)).toEqual([1]);

    // "90" must match I-90 but NOT SR 290 — the old .includes() substring bug.
    mockFetch.mockResolvedValue(makeResponse(raw));
    const { alerts: bare } = await svc.searchAlerts({ stateRoute: '90' }, createMockContext());
    expect(bare.map((a) => a.alertId)).toEqual([1]);
  });

  it('matches an end-location roadName when the start location does not', async () => {
    const raw = [
      {
        AlertID: 7,
        StartRoadwayLocation: { RoadName: 'I-5', MilePost: 100 },
        EndRoadwayLocation: { RoadName: 'SR 520', MilePost: 5 },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const { alerts } = await svc.searchAlerts({ stateRoute: '520' }, createMockContext());
    expect(alerts.map((a) => a.alertId)).toEqual([7]);
  });

  it('matches multi-route stateRoute filters and WSDOT spur/direction suffixes (#78, #79)', async () => {
    const raw = [
      { AlertID: 1, StartRoadwayLocation: { RoadName: '005', MilePost: 165 } },
      { AlertID: 2, StartRoadwayLocation: { RoadName: '090', MilePost: 30 } },
      { AlertID: 3, StartRoadwayLocation: { RoadName: '510SPYELMLP', MilePost: 10 } },
      { AlertID: 4, StartRoadwayLocation: { RoadName: '405', MilePost: 12 } },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const multi = await svc.searchAlerts({ stateRoute: 'I-5 and I-90' }, createMockContext());
    expect(multi.alerts.map((a) => a.alertId)).toEqual([1, 2]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    const spur = await svc.searchAlerts({ stateRoute: 'SR 510' }, createMockContext());
    expect(spur.alerts.map((a) => a.alertId)).toEqual([3]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    const dir = await svc.searchAlerts({ stateRoute: 'I-405NB' }, createMockContext());
    expect(dir.alerts.map((a) => a.alertId)).toEqual([4]);
  });

  it('preserves alert milePost: 0 when coordinates are non-zero (#82)', async () => {
    const raw = [
      {
        AlertID: 731191,
        StartRoadwayLocation: {
          RoadName: '006',
          MilePost: 0,
          Latitude: 46.662,
          Longitude: -123.726,
        },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const alert = nth((await svc.searchAlerts({}, createMockContext())).alerts);
    expect(alert.startRoadwayLocation?.milePost).toBe(0);
  });

  it('filters alerts by region client-side (case-insensitive)', async () => {
    const raw = [
      { AlertID: 1, Region: 'Northwest' },
      { AlertID: 2, Region: 'Eastern' },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { alerts } = await svc.searchAlerts({ region: 'northwest' }, ctx);
    expect(alerts).toHaveLength(1);
    expect(nth(alerts).alertId).toBe(1);
  });

  it("matches a prefixed stateRoute against the feed's bare road names", async () => {
    // Alert road names are always bare zero-padded numbers, so a prefixed filter has to fall
    // back to comparing the number alone.
    const raw = [
      { AlertID: 1, StartRoadwayLocation: { RoadName: '005', MilePost: 100 } },
      { AlertID: 2, StartRoadwayLocation: { RoadName: '026', MilePost: 12 } },
      { AlertID: 3, StartRoadwayLocation: { RoadName: '520', MilePost: 3 } },
    ];

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect(
      (await svc.searchAlerts({ stateRoute: 'I-5' }, createMockContext())).alerts.map(
        (a) => a.alertId,
      ),
    ).toEqual([1]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect(
      (await svc.searchAlerts({ stateRoute: 'SR 26' }, createMockContext())).alerts.map(
        (a) => a.alertId,
      ),
    ).toEqual([2]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect(
      (await svc.searchAlerts({ stateRoute: 'SR 520' }, createMockContext())).alerts.map(
        (a) => a.alertId,
      ),
    ).toEqual([3]);
  });

  it('filters alerts by milepost range client-side', async () => {
    const raw = [
      { AlertID: 1, StartRoadwayLocation: { MilePost: 10, RoadName: '005' } },
      { AlertID: 2, StartRoadwayLocation: { MilePost: 60, RoadName: '005' } },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { alerts } = await svc.searchAlerts({ startMilepost: 5, endMilepost: 50 }, ctx);
    expect(alerts).toHaveLength(1);
    expect(nth(alerts).alertId).toBe(1);
  });

  it('keeps an alert whose extent spans the requested milepost range', async () => {
    // The alert starts before the range and runs into it — testing the start point alone drops it.
    const raw = [
      {
        AlertID: 1,
        StartRoadwayLocation: { RoadName: '005', MilePost: 10, Latitude: 47.1, Longitude: -122.1 },
        EndRoadwayLocation: { RoadName: '005', MilePost: 30, Latitude: 47.3, Longitude: -122.3 },
      },
    ];

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect(
      (await svc.searchAlerts({ startMilepost: 20 }, createMockContext())).alerts.map(
        (a) => a.alertId,
      ),
    ).toEqual([1]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect(
      (
        await svc.searchAlerts({ startMilepost: 20, endMilepost: 25 }, createMockContext())
      ).alerts.map((a) => a.alertId),
    ).toEqual([1]);

    // An extent wholly outside the range is still excluded.
    mockFetch.mockResolvedValue(makeResponse(raw));
    expect(
      (await svc.searchAlerts({ startMilepost: 40, endMilepost: 50 }, createMockContext())).alerts,
    ).toEqual([]);
  });

  it('handles an extent whose start milepost is greater than its end', async () => {
    // Mileposts descend on a decreasing-direction record; the span is still MP 10–30.
    const raw = [
      {
        AlertID: 2,
        StartRoadwayLocation: { RoadName: '395', MilePost: 30, Latitude: 47.3, Longitude: -117.3 },
        EndRoadwayLocation: { RoadName: '395', MilePost: 10, Latitude: 47.1, Longitude: -117.1 },
      },
    ];

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect(
      (
        await svc.searchAlerts({ startMilepost: 20, endMilepost: 25 }, createMockContext())
      ).alerts.map((a) => a.alertId),
    ).toEqual([2]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect((await svc.searchAlerts({ endMilepost: 5 }, createMockContext())).alerts).toEqual([]);
  });

  it('treats an unpopulated end location as absent, not as an extent reaching MP 0', async () => {
    // WSDOT fills the end location of a point alert with zeros; reading them as a real endpoint
    // would stretch every such alert from MP 0 and match almost any range.
    const raw = [
      {
        AlertID: 3,
        StartRoadwayLocation: {
          RoadName: '101',
          MilePost: 164.95,
          Latitude: 47.71,
          Longitude: -124.41,
        },
        EndRoadwayLocation: {
          RoadName: '101',
          Direction: 'B',
          MilePost: 0,
          Latitude: 0,
          Longitude: 0,
        },
      },
    ];

    mockFetch.mockResolvedValue(makeResponse(raw));
    const alert = nth((await svc.searchAlerts({}, createMockContext())).alerts);
    expect(alert.endRoadwayLocation).toEqual({ roadName: '101', direction: 'B' });

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect(
      (await svc.searchAlerts({ startMilepost: 160 }, createMockContext())).alerts.map(
        (a) => a.alertId,
      ),
    ).toEqual([3]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    expect((await svc.searchAlerts({ endMilepost: 50 }, createMockContext())).alerts).toEqual([]);
  });

  it('keeps an alert reporting no milepost at all', async () => {
    const raw = [{ AlertID: 4, StartRoadwayLocation: { RoadName: '005' } }];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const { alerts } = await svc.searchAlerts(
      { startMilepost: 20, endMilepost: 25 },
      createMockContext(),
    );
    expect(alerts.map((a) => a.alertId)).toEqual([4]);
  });
});

describe('TrafficApiService — travel time normalization', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new TrafficApiService({} as never, {} as never);
  });

  afterEach(() => vi.clearAllMocks());

  it('maps raw travel time fields to domain fields', async () => {
    const raw = [
      {
        TravelTimeID: 1,
        Name: 'I-5 NB: Northgate to Downtown',
        Description: 'I-5 northbound',
        CurrentTime: 18,
        AverageTime: 12,
        TimeUpdated: '/Date(1700000000000-0800)/',
        Distance: 6.2,
        StartPoint: {
          Description: 'I-5 NB at Northgate',
          RoadName: 'I-5',
          Direction: 'N',
          MilePost: 168,
          Latitude: 47.708,
          Longitude: -122.327,
        },
        EndPoint: {
          Description: 'I-5 NB at Downtown Seattle',
          RoadName: 'I-5',
          Direction: 'N',
          MilePost: 174,
          Latitude: 47.611,
          Longitude: -122.328,
        },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const times = await svc.getTravelTimes(ctx);

    expect(times).toHaveLength(1);
    const t = nth(times);
    expect(t.travelTimeId).toBe(1);
    expect(t.name).toBe('I-5 NB: Northgate to Downtown');
    expect(t.currentTimeInMinutes).toBe(18);
    expect(t.averageTimeInMinutes).toBe(12);
    expect(t.distanceInMiles).toBe(6.2);
    expect(t.startPoint).toEqual({
      description: 'I-5 NB at Northgate',
      roadName: 'I-5',
      direction: 'N',
      milePost: 168,
      latitude: 47.708,
      longitude: -122.327,
    });
    expect(t.endPoint).toEqual({
      description: 'I-5 NB at Downtown Seattle',
      roadName: 'I-5',
      direction: 'N',
      milePost: 174,
      latitude: 47.611,
      longitude: -122.328,
    });
    expect(t.timeUpdated).toBe('2023-11-14T22:13:20.000Z');
  });

  it('omits endpoint placeholder (0, 0) coordinates while preserving milePost and description (#73)', async () => {
    const raw = [
      {
        TravelTimeID: 59,
        Name: 'Woodinville-Seattle via 90',
        StartPoint: {
          Description: 'NE 160th St',
          RoadName: '405',
          Direction: 'S',
          MilePost: 23.01,
          Latitude: 0,
          Longitude: 0,
        },
        EndPoint: {
          Description: 'I-5 @ Dearborn St',
          RoadName: '005',
          Direction: 'N',
          MilePost: 164.5,
          Latitude: 47.595,
          Longitude: -122.318,
        },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const t = nth(await svc.getTravelTimes(createMockContext()));
    expect(t.startPoint).toEqual({
      description: 'NE 160th St',
      roadName: '405',
      direction: 'S',
      milePost: 23.01,
    });
    expect('latitude' in (t.startPoint ?? {})).toBe(false);
    expect('longitude' in (t.startPoint ?? {})).toBe(false);
    expect(t.endPoint?.latitude).toBe(47.595);
    expect(t.endPoint?.longitude).toBe(-122.318);
  });

  it('omits optional fields when raw values are null', async () => {
    const raw = [{ TravelTimeID: null, Name: null, CurrentTime: null, AverageTime: null }];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const times = await svc.getTravelTimes(ctx);
    const t = nth(times);
    expect('travelTimeId' in t).toBe(false);
    expect('name' in t).toBe(false);
    expect('currentTimeInMinutes' in t).toBe(false);
    expect('averageTimeInMinutes' in t).toBe(false);
  });

  it('drops the 0 sentinel on a corridor with distance rather than reporting a zero-minute trip', async () => {
    const raw = [
      {
        TravelTimeID: 10,
        Name: 'Everett-Seattle EL',
        CurrentTime: 0,
        AverageTime: 0,
        Distance: 26.72,
        StartPoint: { RoadName: '005', Direction: 'S', MilePost: 192 },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const t = nth(await svc.getTravelTimes(createMockContext()));
    expect('currentTimeInMinutes' in t).toBe(false);
    expect('averageTimeInMinutes' in t).toBe(false);
    expect(t.distanceInMiles).toBe(26.72);
    expect(t.name).toBe('Everett-Seattle EL');
  });

  it('keeps a measured time on an express-lane corridor (the sentinel is the value, not the name)', async () => {
    // The opposite-direction reversible lanes carry real measurements under the same naming —
    // suppressing by corridor name would drop live data.
    const raw = [
      {
        TravelTimeID: 11,
        Name: 'Seattle-Everett EL',
        CurrentTime: 47,
        AverageTime: 39,
        Distance: 26.94,
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const t = nth(await svc.getTravelTimes(createMockContext()));
    expect(t.currentTimeInMinutes).toBe(47);
    expect(t.averageTimeInMinutes).toBe(39);
  });

  it('keeps a 0 when the corridor reports no distance to contradict it', async () => {
    const raw = [
      { TravelTimeID: 12, Name: 'Zero-length corridor', CurrentTime: 0, AverageTime: 0 },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const t = nth(await svc.getTravelTimes(createMockContext()));
    expect(t.currentTimeInMinutes).toBe(0);
    expect(t.averageTimeInMinutes).toBe(0);
  });
});

describe('TrafficApiService — toll rate normalization', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new TrafficApiService({} as never, {} as never);
  });

  afterEach(() => vi.clearAllMocks());

  /** Stub both concurrent toll endpoints by URL path. */
  function mockTollEndpoints(ratesBody: unknown, tripRatesBody: unknown = { Trips: [] }) {
    mockFetch.mockImplementation((url) => {
      const s = String(url);
      if (s.includes('GetTollTripRatesAsJson')) return Promise.resolve(makeResponse(tripRatesBody));
      return Promise.resolve(makeResponse(ratesBody));
    });
  }

  it('maps raw toll rate fields to domain fields and joins sign messages', async () => {
    const raw = [
      {
        TripName: '099tp03060',
        StateRoute: '099',
        TravelDirection: 'S',
        StartMilepost: 33.0,
        EndMilepost: 30.0,
        CurrentToll: 125,
        CurrentMessage: null,
        StartLocationName: 'SB S Portal',
        EndLocationName: 'NB S Portal',
        StartLatitude: 47.626665944,
        StartLongitude: -122.343652437,
        EndLatitude: 47.587648851,
        EndLongitude: -122.338771924,
        TimeUpdated: '/Date(1700000000000-0800)/',
      },
    ];
    mockTollEndpoints(raw, { Trips: [{ TripName: '099tp03060', Toll: 1.25, Message: '$1.25' }] });
    const ctx = createMockContext();
    const { rates, tripRates } = await svc.getTollRates(ctx);

    expect(tripRates).toEqual({ kind: 'read' });
    expect(rates).toHaveLength(1);
    const r = nth(rates);
    expect(r.tripName).toBe('099tp03060');
    expect(r.stateRoute).toBe('099');
    expect(r.travelDirection).toBe('S');
    // CurrentToll 125 cents → $1.25
    expect(r.tollRateInDollars).toBeCloseTo(1.25);
    expect(r.startLocationName).toBe('SB S Portal');
    expect(r.endLocationName).toBe('NB S Portal');
    expect(r.startLatitude).toBeCloseTo(47.626665944);
    expect(r.endLatitude).toBeCloseTo(47.587648851);
    expect(r.timeUpdated).toBe('2023-11-14T22:13:20.000Z');
    expect(r.message).toBe('$1.25');
  });

  it('converts CurrentToll integer cents to dollars when TimeUpdated is absent (not MinValue)', async () => {
    mockTollEndpoints([{ TripName: 'test', CurrentToll: 350 }]);
    const ctx = createMockContext();
    const { rates } = await svc.getTollRates(ctx);
    expect(nth(rates).tollRateInDollars).toBeCloseTo(3.5);
  });

  it('omits tollRateInDollars when CurrentToll is null', async () => {
    mockTollEndpoints([{ TripName: null, CurrentToll: null }]);
    const ctx = createMockContext();
    const { rates } = await svc.getTollRates(ctx);
    expect('tripName' in nth(rates)).toBe(false);
    expect('tollRateInDollars' in nth(rates)).toBe(false);
  });

  it('falls back to CurrentMessage when trip-rate Message is absent', async () => {
    mockTollEndpoints([{ TripName: 'test', CurrentToll: 200, CurrentMessage: 'HOV 2+ free' }]);
    const ctx = createMockContext();
    const { rates } = await svc.getTollRates(ctx);
    expect(nth(rates).message).toBe('HOV 2+ free');
  });

  it('applies #77 Rules 1–3 for negative, MinValue, FREE, and non-FREE zero tolls', async () => {
    mockTollEndpoints(
      [
        { TripName: 'neg', CurrentToll: -50, TimeUpdated: '/Date(1798186487144-0800)/' },
        { TripName: 'minval', CurrentToll: 0, TimeUpdated: '/Date(-62135568000000-0800)/' },
        { TripName: 'minval-pos', CurrentToll: 200, TimeUpdated: '/Date(-62135568000000-0800)/' },
        { TripName: 'free-lane', CurrentToll: 0, TimeUpdated: '/Date(1798186487144-0800)/' },
        { TripName: 'blank-zero', CurrentToll: 0, TimeUpdated: '/Date(1798186487144-0800)/' },
        { TripName: 'hov-zero', CurrentToll: 0, TimeUpdated: '/Date(1798186487144-0800)/' },
      ],
      {
        Trips: [
          { TripName: 'free-lane', Toll: 0, Message: ' FREE ' },
          { TripName: 'blank-zero', Toll: 0, Message: '' },
          { TripName: 'hov-zero', Toll: 0, Message: 'HOV ONLY' },
        ],
      },
    );
    const { rates } = await svc.getTollRates(createMockContext());
    const byName = new Map(rates.map((r) => [r.tripName, r]));
    expect('tollRateInDollars' in byName.get('neg')!).toBe(false);
    expect('tollRateInDollars' in byName.get('minval')!).toBe(false);
    expect('tollRateInDollars' in byName.get('minval-pos')!).toBe(false);
    expect(byName.get('free-lane')).toMatchObject({ tollRateInDollars: 0, message: 'FREE' });
    expect('tollRateInDollars' in byName.get('blank-zero')!).toBe(false);
    expect('tollRateInDollars' in byName.get('hov-zero')!).toBe(false);
    expect(byName.get('hov-zero')?.message).toBe('HOV ONLY');
  });

  it('degrades cleanly on trip-rates HTTP 503 while rethrowing cancellation, invalid_access_code, and non-McpError', async () => {
    mockFetch.mockImplementation((url) => {
      const s = String(url);
      if (s.includes('GetTollTripRatesAsJson')) {
        return Promise.resolve(makeResponse('Service Unavailable', 503, 'text/plain'));
      }
      return Promise.resolve(
        makeResponse([
          { TripName: 'active-zero', CurrentToll: 0, TimeUpdated: '/Date(1798186487144-0800)/' },
          { TripName: 'minval-zero', CurrentToll: 0, TimeUpdated: '/Date(-62135568000000-0800)/' },
        ]),
      );
    });
    const degraded = await svc.getTollRates(createMockContext());
    expect(degraded.tripRates).toEqual({ kind: 'unavailable', detail: 'WSDOT answered HTTP 503' });
    expect(degraded.rates[0]?.tollRateInDollars).toBe(0);
    expect('tollRateInDollars' in degraded.rates[1]!).toBe(false);

    // invalid_access_code from GetTollTripRatesAsJson must propagate
    mockFetch.mockImplementation((url) => {
      if (String(url).includes('GetTollTripRatesAsJson')) {
        return Promise.resolve(makeResponse('Unauthorized', 401, 'text/plain'));
      }
      return Promise.resolve(makeResponse([{ TripName: 'a', CurrentToll: 100 }]));
    });
    await expect(svc.getTollRates(createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      data: { reason: 'invalid_access_code' },
    });

    // Caller cancellation must propagate
    const controller = new AbortController();
    controller.abort();
    const abortedCtx = createMockContext({ signal: controller.signal });
    mockFetch.mockImplementation((url) => {
      if (String(url).includes('GetTollTripRatesAsJson')) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      return Promise.resolve(makeResponse([{ TripName: 'a', CurrentToll: 100 }]));
    });
    await expect(svc.getTollRates(abortedCtx)).rejects.toBeInstanceOf(McpError);
  });

  it('caches toll metadata from getTollRates so a subsequent getTollRateHistory call makes only 1 request (#74)', async () => {
    mockTollEndpoints(
      [
        {
          TripName: '405tp02898',
          StateRoute: '405',
          TravelDirection: 'S',
          StartLocationName: 'SR 524',
          EndLocationName: 'NE 6th',
          CurrentToll: 100,
        },
      ],
      { Trips: [] },
    );
    await svc.getTollRates(createMockContext());
    mockFetch.mockClear();

    mockFetch.mockImplementation((url) => {
      const s = String(url);
      if (s.includes('GetTripRatesByDateAsJson')) {
        return Promise.resolve(
          makeResponse([
            {
              Version: 500219,
              LastUpdated: '/Date(1798124681000-0800)/',
              Trips: [{ TripName: '405tp02898', Toll: 1.5, Message: '$1.50' }],
            },
            {
              Version: 500218,
              LastUpdated: '/Date(1798124438000-0800)/',
              Trips: [{ TripName: '405tp02898', Toll: 1.0, Message: '$1.00' }],
            },
          ]),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${s}`));
    });

    const fromMs = Date.parse('2026-12-24T15:00:00.000Z');
    const history = await svc.getTollRateHistory(fromMs, {}, createMockContext());
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const requestedUrl = String(mockFetch.mock.calls[0]?.[0]);
    expect(requestedUrl).toContain('fromDate=12%2F24%2F2026%2007%3A00%3A00');
    expect(requestedUrl).toContain('toDate=12%2F24%2F2026%2008%3A00%3A00');
    expect(history.entries).toEqual([
      {
        tripName: '405tp02898',
        stateRoute: '405',
        travelDirection: 'S',
        startLocationName: 'SR 524',
        endLocationName: 'NE 6th',
        tollRateInDollars: 1,
        message: '$1.00',
        version: 500218,
        setAt: '2026-12-24T15:00:38.000Z',
        setAtLocal: '2026-12-24T07:00:38.000-08:00',
      },
      {
        tripName: '405tp02898',
        stateRoute: '405',
        travelDirection: 'S',
        startLocationName: 'SR 524',
        endLocationName: 'NE 6th',
        tollRateInDollars: 1.5,
        message: '$1.50',
        version: 500219,
        setAt: '2026-12-24T15:04:41.000Z',
        setAtLocal: '2026-12-24T07:04:41.000-08:00',
      },
    ]);
  });

  it('extends the query window to 2 elapsed hours during the Pacific DST fall-back hour while leaving normal hours at 1 hour', async () => {
    mockFetch.mockImplementation((url) => {
      const s = String(url);
      if (s.includes('GetTripRatesByDateAsJson')) return Promise.resolve(makeResponse([]));
      return Promise.resolve(
        makeResponse([{ TripName: '405tp02898', StateRoute: '405', CurrentToll: 100 }]),
      );
    });

    // 2026-11-01T01:30 PDT (first fall-back occurrence): +1h maps to 01:30 PST (same wall-clock string),
    // so the service must extend to +2h (02:30:00 PST).
    const fallBackMidMs = Date.parse('2026-11-01T08:30:00.000Z');
    const fallBackMid = await svc.getTollRateHistory(fallBackMidMs, {}, createMockContext());
    const midUrl = String(
      mockFetch.mock.calls.find(([u]) => String(u).includes('GetTripRatesByDateAsJson'))?.[0],
    );
    expect(midUrl).toContain('fromDate=11%2F01%2F2026%2001%3A30%3A00');
    expect(midUrl).toContain('toDate=11%2F01%2F2026%2002%3A30%3A00');
    expect(fallBackMid.windowEndMs).toBe(fallBackMidMs + 2 * 60 * 60 * 1_000);

    // 2026-11-01T01:00 PDT (start of fall-back hour): +1h maps to 01:00 PST → extends to 02:00:00 PST.
    mockFetch.mockClear();
    const fallBackStartMs = Date.parse('2026-11-01T08:00:00.000Z');
    const fallBackStart = await svc.getTollRateHistory(fallBackStartMs, {}, createMockContext());
    const startUrl = String(mockFetch.mock.calls[0]?.[0]);
    expect(startUrl).toContain('fromDate=11%2F01%2F2026%2001%3A00%3A00');
    expect(startUrl).toContain('toDate=11%2F01%2F2026%2002%3A00%3A00');
    expect(fallBackStart.windowEndMs).toBe(fallBackStartMs + 2 * 60 * 60 * 1_000);

    // Second fall-back occurrence (01:30 PST = 09:30Z) and a normal non-DST hour stay at 1 elapsed hour.
    mockFetch.mockClear();
    const fallBackPstMs = Date.parse('2026-11-01T09:30:00.000Z');
    const fallBackPst = await svc.getTollRateHistory(fallBackPstMs, {}, createMockContext());
    const pstUrl = String(mockFetch.mock.calls[0]?.[0]);
    expect(pstUrl).toContain('fromDate=11%2F01%2F2026%2001%3A30%3A00');
    expect(pstUrl).toContain('toDate=11%2F01%2F2026%2002%3A30%3A00');
    expect(fallBackPst.windowEndMs).toBe(fallBackPstMs + 60 * 60 * 1_000);

    mockFetch.mockClear();
    const normalMs = Date.parse('2026-12-24T15:00:00.000Z');
    const normal = await svc.getTollRateHistory(normalMs, {}, createMockContext());
    const normalUrl = String(mockFetch.mock.calls[0]?.[0]);
    expect(normalUrl).toContain('fromDate=12%2F24%2F2026%2007%3A00%3A00');
    expect(normalUrl).toContain('toDate=12%2F24%2F2026%2008%3A00%3A00');
    expect(normal.windowEndMs).toBe(normalMs + 60 * 60 * 1_000);
  });
});

describe('TrafficApiService — border crossing normalization', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new TrafficApiService({} as never, {} as never);
  });

  afterEach(() => vi.clearAllMocks());

  it('maps raw border crossing fields to domain fields', async () => {
    const raw = [
      {
        CrossingName: 'I5',
        WaitTime: 25,
        Time: '/Date(1700000000000-0800)/',
        BorderCrossingLocation: {
          Description: 'I-5 General Purpose',
          RoadName: '005',
          Direction: 'N',
          MilePost: 0,
          Latitude: 49.002,
          Longitude: -122.755,
        },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const crossings = await svc.getBorderCrossings(ctx);

    expect(crossings).toHaveLength(1);
    const c = nth(crossings);
    expect(c.crossingName).toBe('I5');
    expect(c.waitTimeInMinutes).toBe(25);
    expect(c.location?.description).toBe('I-5 General Purpose');
    expect(c.location?.roadName).toBe('005');
    expect(c.location?.latitude).toBe(49.002);
    // WCF date decoded to ISO 8601 (field is `Time`, not `UpdateTime`)
    expect(c.updateTime).toBe('2023-11-14T22:13:20.000Z');
  });

  it('omits location when BorderCrossingLocation is null', async () => {
    const raw = [{ CrossingName: 'Sumas', WaitTime: null, BorderCrossingLocation: null }];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const crossings = await svc.getBorderCrossings(ctx);
    expect('location' in nth(crossings)).toBe(false);
    expect('waitTimeInMinutes' in nth(crossings)).toBe(false);
  });

  it('omits waitTimeInMinutes when WaitTime is the -1 sentinel', async () => {
    const raw = [{ CrossingName: 'SR9', WaitTime: -1, BorderCrossingLocation: null }];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const crossings = await svc.getBorderCrossings(ctx);
    expect(nth(crossings).crossingName).toBe('SR9');
    expect('waitTimeInMinutes' in nth(crossings)).toBe(false);
  });

  it('omits location.milePost when upstream MilePost is 0 placeholder and preserves non-zero values (#82)', async () => {
    const raw = [
      {
        CrossingName: 'I5',
        WaitTime: 10,
        BorderCrossingLocation: {
          Description: 'I-5 General Purpose',
          RoadName: '005',
          MilePost: 0,
          Latitude: 49.002,
          Longitude: -122.755,
        },
      },
      {
        CrossingName: 'SR543',
        WaitTime: 5,
        BorderCrossingLocation: {
          Description: 'SR 543 General Purpose',
          RoadName: '543',
          MilePost: 0.9,
          Latitude: 49.001,
          Longitude: -122.735,
        },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const crossings = await svc.getBorderCrossings(createMockContext());
    expect(nth(crossings, 0).location).toEqual({
      description: 'I-5 General Purpose',
      roadName: '005',
      latitude: 49.002,
      longitude: -122.755,
    });
    expect('milePost' in (nth(crossings, 0).location ?? {})).toBe(false);
    expect(nth(crossings, 1).location?.milePost).toBe(0.9);
  });
});

describe('TrafficApiService — camera normalization', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new TrafficApiService({} as never, {} as never);
  });

  afterEach(() => vi.clearAllMocks());

  it('maps raw camera fields to domain fields (CameraLocation nested)', async () => {
    const raw = [
      {
        CameraID: 1001,
        Title: 'I-90 at Snoqualmie Pass',
        Description: 'Summit viewpoint',
        ImageURL: 'https://images.wsdot.wa.gov/nc/090vc12345.jpg',
        ImageWidth: 320,
        ImageHeight: 240,
        CameraLocation: {
          RoadName: 'I-90',
          Direction: 'EB',
          MilePost: 52,
          Latitude: 47.4,
          Longitude: -121.4,
        },
        Region: 'NW',
        IsActive: true,
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { cameras } = await svc.searchCameras({}, ctx);

    expect(cameras).toHaveLength(1);
    const c = nth(cameras);
    expect(c.cameraId).toBe(1001);
    expect(c.title).toBe('I-90 at Snoqualmie Pass');
    expect(c.imageUrl).toBe('https://images.wsdot.wa.gov/nc/090vc12345.jpg');
    expect(c.imageWidth).toBe(320);
    expect(c.region).toBe('NW');
    // Location fields from nested CameraLocation
    expect(c.roadName).toBe('I-90');
    expect(c.direction).toBe('EB');
    expect(c.milePost).toBe(52);
    expect(c.latitude).toBe(47.4);
    expect(c.longitude).toBe(-121.4);
    // No MP token and no "at <number>:" in this title, and no owner in the feed row.
    expect('titleMilePost' in c).toBe(false);
    expect('owner' in c).toBe(false);
    expect('ownerUrl' in c).toBe(false);
  });

  it('omits optional fields when raw values are null', async () => {
    const raw = [{ CameraID: null, Title: null, ImageURL: null, CameraLocation: null }];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { cameras } = await svc.searchCameras({}, ctx);
    expect('cameraId' in nth(cameras)).toBe(false);
    expect('title' in nth(cameras)).toBe(false);
    expect('imageUrl' in nth(cameras)).toBe(false);
    expect('roadName' in nth(cameras)).toBe(false);
    expect('latitude' in nth(cameras)).toBe(false);
  });

  it('always uses GetCamerasAsJson endpoint (no SearchCamerasAsJson)', async () => {
    mockFetch.mockResolvedValue(makeResponse([]));
    const ctx = createMockContext();
    await svc.searchCameras({ stateRoute: '090' }, ctx);
    const url: string = nth(mockFetch.mock.calls)[0] as string;
    expect(url).toContain('GetCamerasAsJson');
    expect(url).not.toContain('SearchCamerasAsJson');
  });

  it('filters cameras by stateRoute client-side (zero-padded route number)', async () => {
    const raw = [
      {
        CameraID: 1,
        Region: 'NW',
        CameraLocation: {
          RoadName: 'I-90',
          MilePost: 52,
          Latitude: 47.4,
          Longitude: -121.4,
          Direction: 'EB',
        },
      },
      {
        CameraID: 2,
        Region: 'NW',
        CameraLocation: {
          RoadName: 'I-5',
          MilePost: 172,
          Latitude: 47.6,
          Longitude: -122.3,
          Direction: 'NB',
        },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { cameras } = await svc.searchCameras({ stateRoute: '090' }, ctx);
    expect(cameras).toHaveLength(1);
    expect(nth(cameras).cameraId).toBe(1);
  });

  it('filters cameras by natural stateRoute forms (I-90, SR 520)', async () => {
    const raw = [
      { CameraID: 1, CameraLocation: { RoadName: 'I-90' } },
      { CameraID: 2, CameraLocation: { RoadName: 'SR 520' } },
      { CameraID: 3, CameraLocation: { RoadName: 'I-5' } },
    ];

    mockFetch.mockResolvedValue(makeResponse(raw));
    const { cameras: i90 } = await svc.searchCameras({ stateRoute: 'I-90' }, createMockContext());
    expect(i90.map((c) => c.cameraId)).toEqual([1]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    const { cameras: sr520 } = await svc.searchCameras(
      { stateRoute: 'SR 520' },
      createMockContext(),
    );
    expect(sr520.map((c) => c.cameraId)).toEqual([2]);
  });

  it('does not match a prefixed stateRoute against a different route type (SR 26 vs US 26)', async () => {
    const raw = [
      { CameraID: 1, CameraLocation: { RoadName: 'SR 26' } },
      { CameraID: 2, CameraLocation: { RoadName: 'US 26' } },
      { CameraID: 3, CameraLocation: { RoadName: 'US 97' } },
      { CameraID: 4, CameraLocation: { RoadName: 'US 97A' } },
    ];

    mockFetch.mockResolvedValue(makeResponse(raw));
    const { cameras: sr26 } = await svc.searchCameras({ stateRoute: 'SR 26' }, createMockContext());
    expect(sr26.map((c) => c.cameraId)).toEqual([1]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    const { cameras: us26 } = await svc.searchCameras({ stateRoute: 'US 26' }, createMockContext());
    expect(us26.map((c) => c.cameraId)).toEqual([2]);

    // A lettered suffix is part of the route number, so US 97 does not pull in US 97A.
    mockFetch.mockResolvedValue(makeResponse(raw));
    const { cameras: us97 } = await svc.searchCameras({ stateRoute: 'US 97' }, createMockContext());
    expect(us97.map((c) => c.cameraId)).toEqual([3]);

    // A bare number carries no route type, so it still returns both 26s.
    mockFetch.mockResolvedValue(makeResponse(raw));
    const { cameras: bare26 } = await svc.searchCameras({ stateRoute: '26' }, createMockContext());
    expect(bare26.map((c) => c.cameraId)).toEqual([1, 2]);
  });

  it('does not substring-match "90" against SR 290 (camera)', async () => {
    const raw = [
      { CameraID: 1, CameraLocation: { RoadName: 'I-90' } },
      { CameraID: 2, CameraLocation: { RoadName: 'SR 290' } },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const { cameras } = await svc.searchCameras({ stateRoute: '90' }, createMockContext());
    expect(cameras.map((c) => c.cameraId)).toEqual([1]);
  });

  it('matches multi-route filters and reports whole-feed wrong-type routes before region filtering (#78, #85)', async () => {
    const raw = [
      { CameraID: 1, Region: 'NW', CameraLocation: { RoadName: 'I-5' } },
      { CameraID: 2, Region: 'NW', CameraLocation: { RoadName: 'SR 520' } },
      { CameraID: 3, Region: 'OL', CameraLocation: { RoadName: 'US 101' } },
      { CameraID: 4, Region: 'ER', CameraLocation: { RoadName: 'US 395' } },
      { CameraID: 5, Region: 'ER', CameraLocation: { RoadName: 'US 395 NSC' } },
      { CameraID: 6, Region: 'SC', CameraLocation: { RoadName: 'US 97' } },
      { CameraID: 7, Region: 'SC', CameraLocation: { RoadName: 'US 97A' } },
    ];

    mockFetch.mockResolvedValue(makeResponse(raw));
    const multi = await svc.searchCameras({ stateRoute: 'I-5, SR 520' }, createMockContext());
    expect(multi.cameras.map((c) => c.cameraId)).toEqual([1, 2]);
    expect(multi.wrongTypeRoutes).toBeUndefined();

    mockFetch.mockResolvedValue(makeResponse(raw));
    const wrongWithRegion = await svc.searchCameras(
      { stateRoute: 'SR 101', region: 'NW' },
      createMockContext(),
    );
    expect(wrongWithRegion.cameras).toEqual([]);
    expect(wrongWithRegion.wrongTypeRoutes).toEqual([
      { requested: 'SR 101', posted: [{ designation: 'US 101', count: 1 }] },
    ]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    const grouped395 = await svc.searchCameras({ stateRoute: 'SR 395' }, createMockContext());
    expect(grouped395.wrongTypeRoutes).toEqual([
      { requested: 'SR 395', posted: [{ designation: 'US 395', count: 2 }] },
    ]);

    mockFetch.mockResolvedValue(makeResponse(raw));
    const exact97 = await svc.searchCameras({ stateRoute: 'SR 97' }, createMockContext());
    expect(exact97.wrongTypeRoutes).toEqual([
      { requested: 'SR 97', posted: [{ designation: 'US 97', count: 1 }] },
    ]);
  });

  it('filters cameras by region client-side (case-insensitive)', async () => {
    const raw = [
      { CameraID: 1, Region: 'NW', CameraLocation: null },
      { CameraID: 2, Region: 'ER', CameraLocation: null },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { cameras } = await svc.searchCameras({ region: 'nw' }, ctx);
    expect(cameras).toHaveLength(1);
    expect(nth(cameras).cameraId).toBe(1);
  });

  it('filters cameras by milepost range client-side', async () => {
    const raw = [
      {
        CameraID: 1,
        Region: 'NW',
        CameraLocation: {
          RoadName: 'I-90',
          MilePost: 10,
          Latitude: 47.4,
          Longitude: -121.4,
          Direction: 'EB',
        },
      },
      {
        CameraID: 2,
        Region: 'NW',
        CameraLocation: {
          RoadName: 'I-90',
          MilePost: 60,
          Latitude: 47.5,
          Longitude: -121.5,
          Direction: 'EB',
        },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const ctx = createMockContext();
    const { cameras } = await svc.searchCameras({ startMilepost: 5, endMilepost: 50 }, ctx);
    expect(cameras).toHaveLength(1);
    expect(nth(cameras).cameraId).toBe(1);
  });

  it('keeps a camera reporting no milepost under a range, and applies a lone bound', async () => {
    const raw = [
      { CameraID: 1, CameraLocation: { RoadName: 'I-90', MilePost: 10 } },
      { CameraID: 2, CameraLocation: { RoadName: 'I-90', MilePost: 60 } },
      { CameraID: 3, CameraLocation: { RoadName: 'I-90' } },
    ];
    const idsFor = async (params: CameraSearchParams) => {
      mockFetch.mockResolvedValue(makeResponse(raw));
      return (await svc.searchCameras(params, createMockContext())).cameras.map((c) => c.cameraId);
    };
    expect(await idsFor({ startMilepost: 5, endMilepost: 50 })).toEqual([1, 3]);
    expect(await idsFor({ startMilepost: 50 })).toEqual([2, 3]);
    expect(await idsFor({ endMilepost: 10 })).toEqual([1, 3]);
  });
});

describe('TrafficApiService — camera owner', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    svc = new TrafficApiService({} as never, {} as never);
  });

  const HOOD_CANAL_SIGN_UP = {
    CameraOwner: 'Sign up to receive Hood Canal traffic updates by e-mail.',
    OwnerURL: 'http://service.govdelivery.com/service/multi_subscribe.html?code=WADOT',
  };

  it.each([
    [
      'a named owner and its URL',
      { CameraOwner: 'City of Seattle', OwnerURL: 'http://web6.seattle.gov/travelers/' },
      { owner: 'City of Seattle', ownerUrl: 'http://web6.seattle.gov/travelers/' },
    ],
    [
      'a padded owner, trimmed',
      { CameraOwner: 'Whidbeytel.com ', OwnerURL: ' https://www.whidbeytel.com/cams/clinton/' },
      { owner: 'Whidbeytel.com', ownerUrl: 'https://www.whidbeytel.com/cams/clinton/' },
    ],
    ['an owner with no URL', { CameraOwner: 'WSDOT', OwnerURL: null }, { owner: 'WSDOT' }],
    [
      'a URL whose owner is blank',
      { CameraOwner: '  ', OwnerURL: 'https://example.org/cams' },
      { ownerUrl: 'https://example.org/cams' },
    ],
    [
      'an owner whose URL does not parse',
      { CameraOwner: 'Harvey Field', OwnerURL: 'not a url' },
      { owner: 'Harvey Field', ownerUrl: 'not a url' },
    ],
    ['neither, both absent', {}, {}],
    ['neither, both blank', { CameraOwner: '', OwnerURL: '' }, {}],
    ['a sign-up prompt on service.govdelivery.com, dropped as a pair', HOOD_CANAL_SIGN_UP, {}],
    [
      'the sign-up host in capitals over https, dropped as a pair',
      { CameraOwner: 'Sign up', OwnerURL: 'https://SERVICE.GovDelivery.com/x' },
      {},
    ],
    [
      'a host that only begins with the sign-up host',
      { CameraOwner: 'Example', OwnerURL: 'https://service.govdelivery.com.example.net/' },
      { owner: 'Example', ownerUrl: 'https://service.govdelivery.com.example.net/' },
    ],
  ])('maps %s', async (_label, raw, expected) => {
    mockFetch.mockResolvedValue(makeResponse([{ CameraID: 1, ...raw }]));
    expect((await svc.searchCameras({}, createMockContext())).cameras).toEqual([
      { cameraId: 1, ...expected },
    ]);
  });
});

describe('TrafficApiService — camera title milepost', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    svc = new TrafficApiService({} as never, {} as never);
  });

  it.each([
    ['US 97 at MP 119.5: W. End Odabashian Br (US 2)', 119.5],
    ['I-90 at MP 0: Seattle', 0],
    ['SR 290 at MP .7: Hamilton', 0.7],
    ['SR 18 at Mp 20.3: Issaquah-Hobart Rd', 20.3],
    ['SR 28 at MP 4.3B: Bypass at Grant Rd', 4.3],
    ['I-5 @MP 118.16: Center Dr VMS', 118.16],
    ['I-5 at MP 73.3', 73.3],
    ['I-5 at 133.7: SB I-705 to NB I-5/SB SR 7, Ground', 133.7],
    ['I-5 @ 119: Clark Rd NB Ramp', 119],
    ['I-5 at 5: MP 7 sign', 7],
    ['SR 7 at 152nd St S', undefined],
    ['Anacortes Airport Fuel Pump', undefined],
    ['Olympia Airport Ramp 12', undefined],
    ['I-90 at Exit 52: Snoqualmie', undefined],
  ])('reads %j as %j', async (Title, expected) => {
    mockFetch.mockResolvedValue(makeResponse([{ CameraID: 1, Title }]));
    const camera = nth((await svc.searchCameras({}, createMockContext())).cameras);
    expect(camera).toEqual({
      cameraId: 1,
      title: Title,
      ...(expected !== undefined && { titleMilePost: expected }),
    });
  });

  it('carries no title milepost for a camera with no title', async () => {
    mockFetch.mockResolvedValue(makeResponse([{ CameraID: 1, Title: null }]));
    expect((await svc.searchCameras({}, createMockContext())).cameras).toEqual([{ cameraId: 1 }]);
  });
});

describe('TrafficApiService — camera milepost filter reads both WSDOT mileposts', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    svc = new TrafficApiService({} as never, {} as never);
  });

  const cam = (id: number, title: string | null, roadName: string, milePost?: number) => ({
    CameraID: id,
    Title: title,
    CameraLocation: { RoadName: roadName, ...(milePost !== undefined && { MilePost: milePost }) },
  });

  /** Titles and feed mileposts as the live camera feed serves them. */
  const live = [
    cam(8310, 'I-90 at MP 220: US 395 Interchange @ Ritzville (1)', 'I-90', 218),
    cam(8230, 'US 395 at MP 270.1: Laurier (1)', 'US 395', 275),
    cam(9013, 'US 97 at MP 119.5: W. End Odabashian Br (US 2)', 'US 97', 200),
    cam(9359, 'SR 28 Spur at MP 0.2 looking North', 'SR 28', 4),
    cam(9363, 'SR 28 Spur at MP 0.67', 'SR 28', 4),
  ];

  const idsFor = async (raw: object[], params: CameraSearchParams) => {
    mockFetch.mockResolvedValue(makeResponse(raw));
    return (await svc.searchCameras(params, createMockContext())).cameras.map((c) => c.cameraId);
  };

  it.each([
    [{ stateRoute: 'I-90', startMilepost: 219.5, endMilepost: 220.5 }, [8310]],
    [{ stateRoute: 'US 395', startMilepost: 270, endMilepost: 271 }, [8230]],
    [{ stateRoute: 'US 97', startMilepost: 119, endMilepost: 120 }, [9013]],
    [{ stateRoute: 'US 97', startMilepost: 199, endMilepost: 201 }, [9013]],
    [{ stateRoute: 'SR 28', startMilepost: 4, endMilepost: 5 }, [9359, 9363]],
    [{ stateRoute: 'SR 28', startMilepost: 0, endMilepost: 0.5 }, [9359]],
    [{ startMilepost: 220, endMilepost: 220 }, [8310]],
    [{ stateRoute: 'US 97', endMilepost: 120 }, [9013]],
    [{ stateRoute: 'US 395', startMilepost: 276 }, []],
    [{ stateRoute: 'I-90', startMilepost: 100, endMilepost: 200 }, []],
  ])('%j returns %j', async (params, expected) => {
    expect(await idsFor(live, params)).toEqual(expected);
  });

  it('keeps a camera with no feed milepost whatever its title milepost, as 0.5.0 did', async () => {
    const raw = [
      cam(1, 'I-5 at MP 300: Far', 'I-5'),
      cam(2, 'I-5 at MP 5: Near', 'I-5'),
      cam(3, 'I-5 at Exit 9', 'I-5'),
      cam(4, 'I-5 at MP 300: Far', 'I-5', 300),
    ];
    expect(await idsFor(raw, { startMilepost: 0, endMilepost: 10 })).toEqual([1, 2, 3]);
  });

  /** The 0.5.0 milepost filter, copied verbatim: the baseline no milepost search may undercut. */
  function milepostFilterV050(cameras: Camera[], params: CameraSearchParams): Camera[] {
    let out = cameras;
    if (params.startMilepost != null) {
      const minMp = params.startMilepost;
      out = out.filter((c) => c.milePost == null || c.milePost >= minMp);
    }
    if (params.endMilepost != null) {
      const maxMp = params.endMilepost;
      out = out.filter((c) => c.milePost == null || c.milePost <= maxMp);
    }
    return out;
  }

  it('never returns fewer cameras than the 0.5.0 filter, over every feed and title milepost pairing', async () => {
    const feedPosts = [undefined, 0, 4, 52, 200, 218, 275];
    const titles = [
      null,
      'X at MP 0.2',
      'X at MP 52',
      'X at MP 119.5: Y',
      'X at MP 220: Y',
      'X at 270.1: Y',
      'X at Exit 3',
    ];
    const raw = feedPosts.flatMap((mp, i) =>
      titles.map((title, j) => cam(i * titles.length + j + 1, title, 'I-90', mp)),
    );
    mockFetch.mockResolvedValue(makeResponse(raw));
    const { cameras: all } = await svc.searchCameras({}, createMockContext());
    expect(all).toHaveLength(49);

    const bounds = [undefined, 0, 0.2, 4, 50, 119, 200, 220, 300];
    let widened = 0;
    for (const startMilepost of bounds) {
      for (const endMilepost of bounds) {
        if (startMilepost != null && endMilepost != null && startMilepost > endMilepost) continue;
        const params = {
          ...(startMilepost != null && { startMilepost }),
          ...(endMilepost != null && { endMilepost }),
        };
        const before = milepostFilterV050(all, params).map((c) => c.cameraId);
        const after = await idsFor(raw, params);
        expect(after, JSON.stringify(params)).toEqual(expect.arrayContaining(before));
        widened += after.length - before.length;
      }
    }
    // The title milepost adds cameras somewhere in the grid, so the subset check is not vacuous.
    expect(widened).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Blank and padded upstream strings — a blank or whitespace-only string is absent from the
// normalized record; a populated one is kept with its ends trimmed.
// ---------------------------------------------------------------------------

describe('TrafficApiService — blank and padded upstream strings', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    svc = new TrafficApiService({} as never, {} as never);
  });

  /** Every optional upstream string each traffic feed maps, set to `blank`. */
  function blankFeeds(blank: string) {
    const location = { RoadName: blank, Direction: blank };
    return {
      passes: [
        {
          MountainPassId: 1,
          MountainPassName: blank,
          WeatherCondition: blank,
          RoadCondition: blank,
          RestrictionOne: { RestrictionText: blank, TravelDirection: blank },
          RestrictionTwo: { RestrictionText: blank, TravelDirection: blank },
          DateUpdated: blank,
        },
      ],
      alerts: [
        {
          AlertID: 1,
          HeadlineDescription: blank,
          ExtendedDescription: blank,
          EventCategory: blank,
          EventStatus: blank,
          Priority: blank,
          Region: blank,
          County: blank,
          StartRoadwayLocation: { ...location, MilePost: 5 },
          EndRoadwayLocation: { ...location, MilePost: 9 },
          StartTime: blank,
          EndTime: blank,
          LastUpdatedTime: blank,
        },
      ],
      travelTimes: [
        {
          TravelTimeID: 1,
          Name: blank,
          Description: blank,
          TimeUpdated: blank,
          StartPoint: { ...location, MilePost: 1 },
          EndPoint: { ...location, MilePost: 2 },
        },
      ],
      tolls: [
        {
          TripName: blank,
          StateRoute: blank,
          TravelDirection: blank,
          CurrentToll: 100,
          CurrentMessage: blank,
          StartLocationName: blank,
          EndLocationName: blank,
          TimeUpdated: blank,
        },
      ],
      crossings: [
        {
          CrossingName: blank,
          Time: blank,
          BorderCrossingLocation: { Description: blank, ...location, MilePost: 276 },
        },
      ],
      cameras: [
        {
          CameraID: 1,
          Title: blank,
          Description: blank,
          ImageURL: blank,
          Region: blank,
          CameraOwner: blank,
          OwnerURL: blank,
          CameraLocation: { ...location, MilePost: 3 },
        },
      ],
    };
  }

  describe.each([
    ['empty', ''],
    ['whitespace-only', ' \t\r\n   '],
  ])('an all-%s fixture yields no string field from any mapper', (_label, blank) => {
    const feeds = blankFeeds(blank);

    it('mountain passes', async () => {
      mockFetch.mockResolvedValue(makeResponse(feeds.passes));
      expect(await svc.getMountainPasses(createMockContext())).toEqual([{ mountainPassId: 1 }]);
    });

    it('highway alerts, roadway locations included', async () => {
      mockFetch.mockResolvedValue(makeResponse(feeds.alerts));
      expect((await svc.searchAlerts({}, createMockContext())).alerts).toEqual([
        {
          alertId: 1,
          startRoadwayLocation: { milePost: 5 },
          endRoadwayLocation: { milePost: 9 },
        },
      ]);
    });

    it('travel times, start and end points included', async () => {
      mockFetch.mockResolvedValue(makeResponse(feeds.travelTimes));
      expect(await svc.getTravelTimes(createMockContext())).toEqual([
        { travelTimeId: 1, startPoint: { milePost: 1 }, endPoint: { milePost: 2 } },
      ]);
    });

    it('toll rates', async () => {
      mockFetch.mockImplementation((url) =>
        Promise.resolve(
          makeResponse(
            String(url).includes('GetTollTripRatesAsJson') ? { Trips: [] } : feeds.tolls,
          ),
        ),
      );
      expect((await svc.getTollRates(createMockContext())).rates).toEqual([
        { tollRateInDollars: 1 },
      ]);
    });

    it('border crossings, the nested location included', async () => {
      mockFetch.mockResolvedValue(makeResponse(feeds.crossings));
      expect(await svc.getBorderCrossings(createMockContext())).toEqual([
        { location: { milePost: 276 } },
      ]);
    });

    it('cameras', async () => {
      mockFetch.mockResolvedValue(makeResponse(feeds.cameras));
      expect((await svc.searchCameras({}, createMockContext())).cameras).toEqual([
        { cameraId: 1, milePost: 3 },
      ]);
    });
  });

  it('keeps a restriction whose direction is populated and whose text is blank', async () => {
    const raw = [
      {
        MountainPassId: 2,
        MountainPassName: 'Stevens Pass',
        RestrictionOne: { RestrictionText: '  ', TravelDirection: 'Eastbound ' },
        RestrictionTwo: { RestrictionText: ' No restrictions', TravelDirection: '' },
      },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const p = nth(await svc.getMountainPasses(createMockContext()));
    expect(p.restrictionOne).toEqual({ travelDirection: 'Eastbound' });
    expect(p.restrictionTwo).toEqual({ text: 'No restrictions' });
  });

  it('drops a blank WeatherCondition — the live shape on most passes', async () => {
    const raw = [
      { MountainPassId: 11, MountainPassName: 'Snoqualmie Pass', WeatherCondition: '' },
      { MountainPassId: 12, MountainPassName: 'Stevens Pass', WeatherCondition: 'Snowing' },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    const passes = await svc.getMountainPasses(createMockContext());
    expect('weatherCondition' in nth(passes)).toBe(false);
    expect(nth(passes, 1).weatherCondition).toBe('Snowing');
  });

  it('drops an alert description holding only markup', async () => {
    const raw = [
      { AlertID: 3, HeadlineDescription: '<p> </p><br />', ExtendedDescription: '&nbsp;' },
    ];
    mockFetch.mockResolvedValue(makeResponse(raw));
    expect((await svc.searchAlerts({}, createMockContext())).alerts).toEqual([{ alertId: 3 }]);
  });

  it('trims padded values at the ends, keeping internal whitespace and line breaks', async () => {
    mockFetch.mockResolvedValue(
      makeResponse([
        {
          MountainPassId: 1,
          MountainPassName: 'Snoqualmie Pass ',
          WeatherCondition: '  Light snow  ',
        },
      ]),
    );
    const pass = nth(await svc.getMountainPasses(createMockContext()));
    expect(pass.mountainPassName).toBe('Snoqualmie Pass');
    expect(pass.weatherCondition).toBe('Light snow');

    mockFetch.mockResolvedValue(
      makeResponse([
        {
          AlertID: 4,
          HeadlineDescription: '  Lane closed.\n  Expect  delays.  ',
          StartRoadwayLocation: { RoadName: '005 ', Direction: ' N' },
        },
      ]),
    );
    const alert = nth((await svc.searchAlerts({}, createMockContext())).alerts);
    expect(alert.headlineDescription).toBe('Lane closed.\n  Expect  delays.');
    expect(alert.startRoadwayLocation).toEqual({ roadName: '005', direction: 'N' });

    mockFetch.mockResolvedValue(
      makeResponse([
        {
          CameraID: 7,
          Title: 'I-405 at MP 27.8: 210th St SE, SB ',
          CameraLocation: { RoadName: 'ORE217 ' },
        },
      ]),
    );
    const camera = nth((await svc.searchCameras({}, createMockContext())).cameras);
    expect(camera.title).toBe('I-405 at MP 27.8: 210th St SE, SB');
    expect(camera.roadName).toBe('ORE217');
  });

  it('matches a padded upstream route name against a stateRoute filter', async () => {
    mockFetch.mockResolvedValue(
      makeResponse([
        { CameraID: 1, CameraLocation: { RoadName: 'ORE217 ' } },
        { CameraID: 2, CameraLocation: { RoadName: 'I-5' } },
      ]),
    );
    const { cameras } = await svc.searchCameras({ stateRoute: '217' }, createMockContext());
    expect(cameras.map((c) => c.cameraId)).toEqual([1]);
  });
});

describe('TrafficApiService — HTTP error handling', () => {
  let svc: TrafficApiService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new TrafficApiService({} as never, {} as never);
  });

  afterEach(() => vi.clearAllMocks());

  it('throws serviceUnavailable on HTTP 503', async () => {
    mockFetch.mockResolvedValue(makeResponse('Service Unavailable', 503, 'text/plain'));
    const ctx = createMockContext();
    await expect(svc.getMountainPasses(ctx)).rejects.toThrow(/503/);
  });

  it('names the api_unavailable reason on a non-2xx and leaves the hint to the tool contract', async () => {
    mockFetch.mockResolvedValue(makeResponse('Service Unavailable', 503, 'text/plain'));
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable', status: 503 });
    expect((err as McpError).data).not.toHaveProperty('recovery');
  });

  it('surfaces the upstream body on a non-2xx instead of discarding it', async () => {
    mockFetch.mockResolvedValue(makeResponse('Upstream is draining', 503, 'text/plain'));
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect((err as McpError).message).toContain('Upstream is draining');
    expect((err as McpError).data).toMatchObject({ body: 'Upstream is draining' });
  });

  it('classifies HTTP 401 as invalid_access_code naming WSDOT_ACCESS_CODE', async () => {
    mockFetch.mockResolvedValue(makeResponse('Unauthorized', 401, 'text/plain'));
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect((err as McpError).message).toMatch(/401/);
    expect((err as McpError).message).toContain('WSDOT_ACCESS_CODE');
    expect((err as McpError).data).toMatchObject({ reason: 'invalid_access_code', status: 401 });
  });

  it('reads the 400 body an unregistered access code produces (text/html "Bad Request")', async () => {
    // WSDOT answers an unregistered code with HTTP 400 + Content-Type text/html + body "Bad Request".
    // Before the fix the status check threw first and the body was never read.
    mockFetch.mockResolvedValue(makeResponse('Bad Request', 400, 'text/html'));
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect((err as McpError).message).toContain('WSDOT_ACCESS_CODE');
    expect((err as McpError).message).toContain('Bad Request');
    expect((err as McpError).data).toMatchObject({
      reason: 'invalid_access_code',
      status: 400,
      body: 'Bad Request',
    });
  });

  it('marks 4xx errors non-retryable (data.retryable === false)', async () => {
    mockFetch.mockResolvedValue(makeResponse('Bad Request', 400, 'text/plain'));
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).data).toMatchObject({ retryable: false, status: 400 });
  });

  it('does not mark 5xx errors non-retryable', async () => {
    mockFetch.mockResolvedValue(makeResponse('Server Error', 503, 'text/plain'));
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect((err as McpError).data?.retryable).toBeUndefined();
  });

  it('treats an HTML page (Content-Type) as an access-code failure', async () => {
    mockFetch.mockResolvedValue(makeResponse('<html>Login</html>', 200, 'text/html'));
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect((err as McpError).message).toMatch(/HTML page/);
    expect((err as McpError).data).toMatchObject({ reason: 'invalid_access_code' });
  });

  it('treats an HTML document body (no CT header) as an access-code failure', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: () => Promise.resolve('<!DOCTYPE html><html><body>Login</body></html>'),
    });
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect((err as McpError).message).toMatch(/HTML content/);
    expect((err as McpError).data).toMatchObject({ reason: 'invalid_access_code' });
  });

  it('keeps a 5xx HTML outage page as a retryable api_unavailable', async () => {
    // IIS and CDN outage pages are HTML too. Blaming the access code for an upstream outage sends
    // the operator after their credential and drops the retry the failure deserves.
    mockFetch.mockResolvedValue(
      makeResponse('<html><body>503 Service Unavailable</body></html>', 503, 'text/html'),
    );
    const ctx = createMockContext();
    const err = await svc.getMountainPasses(ctx).catch((e) => e);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).message).not.toContain('WSDOT_ACCESS_CODE');
    expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable', status: 503 });
    expect((err as McpError).data?.retryable).toBeUndefined();
  });

  it('appends AccessCode to every request URL', async () => {
    mockFetch.mockResolvedValue(makeResponse([]));
    const ctx = createMockContext();
    await svc.getMountainPasses(ctx);
    const url: string = nth(mockFetch.mock.calls)[0] as string;
    expect(url).toContain('AccessCode=test-access-code');
  });

  it('uses BASE_URL prefix', async () => {
    mockFetch.mockResolvedValue(makeResponse([]));
    const ctx = createMockContext();
    await svc.getMountainPasses(ctx);
    const url: string = nth(mockFetch.mock.calls)[0] as string;
    expect(url).toContain('https://www.wsdot.wa.gov/Traffic/api');
  });
});

describe('TrafficApiService — access code never reaches the error payload', () => {
  let svc: TrafficApiService;

  /**
   * Everything a client or log sink would see from a thrown service error, including own
   * properties the runtime hung off it — Bun and Node attach the requested URL as `path`, which
   * a log sink serializing the error would pick up.
   */
  function wirePayload(err: unknown): string {
    const mcp = err as McpError;
    return JSON.stringify({
      ...(err as object),
      code: mcp.code,
      message: mcp.message,
      data: mcp.data,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new TrafficApiService({} as never, {} as never);
  });

  afterEach(() => vi.clearAllMocks());

  it('strips the query string from data.url on a non-2xx', async () => {
    mockFetch.mockResolvedValue(makeResponse('Service Unavailable', 503, 'text/plain'));
    const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
    expect(wirePayload(err)).not.toContain(ACCESS_CODE);
    expect((err as McpError).data?.url).toBe(
      'https://www.wsdot.wa.gov/Traffic/api/MountainPassConditions/MountainPassConditionsREST.svc/GetMountainPassConditionsAsJson',
    );
  });

  it('strips the query string on an access-code rejection', async () => {
    mockFetch.mockResolvedValue(makeResponse('Bad Request', 400, 'text/html'));
    const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
    expect(wirePayload(err)).not.toContain(ACCESS_CODE);
    expect(String((err as McpError).data?.url)).not.toContain('?');
  });

  it('scrubs an upstream body that echoes the request query string', async () => {
    // ASP.NET error pages echo the request line — the credential must not ride back out in data.body.
    mockFetch.mockResolvedValue(
      makeResponse(
        `Server Error in '/Traffic' Application. GET /Traffic/api/x?AccessCode=${ACCESS_CODE} failed.`,
        500,
        'text/plain',
      ),
    );
    const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
    expect(wirePayload(err)).not.toContain(ACCESS_CODE);
    expect((err as McpError).data?.body).toContain('[credential redacted]');
    // An echoed query parameter must not be mistaken for the upstream naming the credential.
    expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable' });
  });

  it('strips the query string when the network layer fails', async () => {
    // Bun and Node hang the requested URL off network errors as `error.path`.
    const networkError = Object.assign(
      new Error('Unable to connect. Is the computer able to access the url?'),
      {
        path: `https://www.wsdot.wa.gov/Traffic/api/x?AccessCode=${ACCESS_CODE}`,
        code: 'ConnectionRefused',
      },
    );
    mockFetch.mockRejectedValue(networkError);
    const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect(wirePayload(err)).not.toContain(ACCESS_CODE);
    expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable' });
  });

  it('classifies an upstream timeout as Timeout without the query string', async () => {
    const timeoutError = new Error('The operation timed out.');
    timeoutError.name = 'TimeoutError';
    mockFetch.mockRejectedValue(timeoutError);
    const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(wirePayload(err)).not.toContain(ACCESS_CODE);
  });

  it('classifies a mid-body drop as retryable api_unavailable without leaking path/cause', async () => {
    const bodyDrop = Object.assign(new TypeError('ECONNRESET: socket closed'), {
      path: `https://www.wsdot.wa.gov/Traffic/api/x?AccessCode=${ACCESS_CODE}`,
    });
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: () => Promise.reject(bodyDrop),
    });
    const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable' });
    expect((err as McpError).data?.retryable).toBeUndefined();
    expect((err as McpError).cause).toBeUndefined();
    expect(wirePayload(err)).not.toContain(ACCESS_CODE);
  });

  it('classifies empty and truncated JSON bodies as retryable api_unavailable', async () => {
    for (const badBody of ['', '   ', '[{"MountainPassId": 1']) {
      mockFetch.mockResolvedValue(makeResponse(badBody));
      const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable', status: 200 });
      expect((err as McpError).data?.retryable).toBeUndefined();
      expect(wirePayload(err)).not.toContain(ACCESS_CODE);
    }
  });

  it('rejects null and non-array JSON root shapes as non-retryable api_unavailable', async () => {
    for (const wrongRoot of [null, {}, '"ok"', 42, true]) {
      mockFetch.mockResolvedValue(makeResponse(wrongRoot));
      const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({
        reason: 'api_unavailable',
        retryable: false,
        status: 200,
      });
    }
  });
});

describe('TrafficApiService — the fetch stub', () => {
  it('rejects a request no test stubbed, naming the endpoint without the credential', async () => {
    const svc = new TrafficApiService({} as never, {} as never);
    const err = await svc.getMountainPasses(createMockContext()).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).message).toContain(
      'Unstubbed fetch: https://www.wsdot.wa.gov/Traffic/api/MountainPassConditions/MountainPassConditionsREST.svc/GetMountainPassConditionsAsJson',
    );
    expect((err as McpError).message).not.toContain(ACCESS_CODE);
  });
});
