/**
 * @fileoverview Tests for WSDOT traffic tools: mountain passes, alerts, travel times,
 * toll rates, border waits, and cameras.
 * @module tests/tools/traffic-tools.test
 */

import {
  configurationError,
  type ErrorContract,
  JsonRpcErrorCode,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Mocks (hoisted so vi.mock factory runs before imports) ---

const mockService = {
  getMountainPasses: vi.fn(),
  searchAlerts: vi.fn(),
  getTravelTimes: vi.fn(),
  getTollRates: vi.fn(),
  getBorderCrossings: vi.fn(),
  searchCameras: vi.fn(),
};

vi.mock('@/services/traffic/traffic-service.js', () => ({
  getTrafficApiService: () => mockService,
}));

// --- Import tools after mocks are set up ---

import { getBorderWaits } from '@/mcp-server/tools/definitions/get-border-waits.tool.js';
import { getMountainPasses } from '@/mcp-server/tools/definitions/get-mountain-passes.tool.js';
import { getTollRates } from '@/mcp-server/tools/definitions/get-toll-rates.tool.js';
import { getTravelTimes } from '@/mcp-server/tools/definitions/get-travel-times.tool.js';
import { searchAlerts } from '@/mcp-server/tools/definitions/search-alerts.tool.js';
import { searchCameras } from '@/mcp-server/tools/definitions/search-cameras.tool.js';
import { formattedText, nth, wireError, wireText } from '../helpers/assertions.js';
import { describePaginationContract } from '../helpers/pagination.js';
import { expectSubQuadratic } from '../helpers/timing.js';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Zero-padded so no row's marker is a substring of another's. */
const pad = (index: number) => String(index).padStart(3, '0');

// ---------------------------------------------------------------------------
// Upstream failure contract — shared by every traffic tool
// ---------------------------------------------------------------------------

describe('traffic tools — upstream failure contract', () => {
  const trafficTools = [
    getBorderWaits,
    getMountainPasses,
    getTollRates,
    getTravelTimes,
    searchAlerts,
    searchCameras,
  ];

  for (const t of trafficTools) {
    it(`${t.name} declares api_unavailable, retry_deadline_exceeded, and invalid_access_code`, () => {
      const byReason = new Map<string, ErrorContract>(t.errors!.map((e) => [e.reason, e]));
      expect(byReason.get('api_unavailable')?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(byReason.get('retry_deadline_exceeded')?.code).toBe(JsonRpcErrorCode.Timeout);
      expect(byReason.get('retry_deadline_exceeded')?.retryable).toBe(true);
      expect(byReason.get('retry_deadline_exceeded')?.thrownBy).toBe('service');
      expect(byReason.get('invalid_access_code')?.code).toBe(JsonRpcErrorCode.ConfigurationError);
      expect(byReason.get('invalid_access_code')?.retryable).toBe(false);
      expect(byReason.get('api_unavailable')?.recovery).not.toBe(
        byReason.get('invalid_access_code')?.recovery,
      );
    });
  }

  it('surfaces retry_deadline_exceeded with its recovery hint when a traffic call exceeds budget', async () => {
    mockService.getMountainPasses.mockImplementation(() => {
      throw timeout(
        'WSDOT Traffic API request exceeded its 50000ms retry deadline after 3 attempts.',
        {
          reason: 'retry_deadline_exceeded',
          deadlineMs: 50_000,
        },
      );
    });
    const error = wireError(await runToolContract(getMountainPasses, {}));
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({
      reason: 'retry_deadline_exceeded',
      retryable: true,
      recovery: { hint: expect.stringContaining('Retry in 30 seconds') },
    });
  });

  it('surfaces api_unavailable with its recovery hint when the service reports an outage', async () => {
    // Mirrors what TrafficApiService.fetchJson throws for a non-2xx: the reason only. The hint
    // comes from the tool's errors[] entry on the way out.
    mockService.getMountainPasses.mockImplementation(() => {
      throw serviceUnavailable('WSDOT Traffic API returned HTTP 503.', {
        status: 503,
        reason: 'api_unavailable',
      });
    });
    const error = wireError(await runToolContract(getMountainPasses, {}));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      reason: 'api_unavailable',
      recovery: { hint: expect.stringContaining('Retry in 30 seconds') },
    });
  });

  it('surfaces invalid_access_code with a configuration-repair recovery hint', async () => {
    mockService.getMountainPasses.mockImplementation(() => {
      throw configurationError(
        'WSDOT Traffic API returned an HTML page instead of JSON — WSDOT_ACCESS_CODE is missing, invalid, or not registered.',
        { status: 400, reason: 'invalid_access_code' },
      );
    });
    const error = wireError(await runToolContract(getMountainPasses, {}));
    expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(error.data).toMatchObject({
      reason: 'invalid_access_code',
      recovery: { hint: expect.stringContaining('WSDOT_ACCESS_CODE') },
    });
  });
});

// ---------------------------------------------------------------------------
// getMountainPasses
// ---------------------------------------------------------------------------

describe('getMountainPasses', () => {
  const passFixture = {
    mountainPassId: 1,
    mountainPassName: 'Snoqualmie Pass',
    elevation: 3022,
    temperatureInFahrenheit: 28,
    weatherCondition: 'Snow',
    roadCondition: 'Snow and Ice Covered',
    travelAdvisoryActive: true,
    restrictionOne: { text: 'Traction Tires Required', travelDirection: 'Eastbound' },
    dateUpdated: '2023-11-14T22:13:20.000Z',
    latitude: 47.4273,
    longitude: -121.4128,
  };

  it('returns passes from the service', async () => {
    mockService.getMountainPasses.mockResolvedValue([passFixture]);
    const ctx = createMockContext({ errors: getMountainPasses.errors });
    const input = getMountainPasses.input.parse({});
    const result = await getMountainPasses.handler(input, ctx);
    expect(result.passes).toHaveLength(1);
    expect(nth(result.passes).mountainPassId).toBe(1);
    expect(nth(result.passes).mountainPassName).toBe('Snoqualmie Pass');
  });

  it('enriches with totalCount', async () => {
    mockService.getMountainPasses.mockResolvedValue([passFixture]);
    const ctx = createMockContext({ errors: getMountainPasses.errors });
    const input = getMountainPasses.input.parse({});
    await getMountainPasses.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.notice).toBeUndefined();
  });

  it('enriches notice when no passes returned', async () => {
    mockService.getMountainPasses.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getMountainPasses.errors });
    const input = getMountainPasses.input.parse({});
    const result = await getMountainPasses.handler(input, ctx);
    expect(result.passes).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('formats passes with key fields', () => {
    const output = {
      passes: [passFixture],
    };
    const blocks = getMountainPasses.format!(output);
    expect(nth(blocks).type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Snoqualmie Pass');
    expect(text).toContain('3022');
    expect(text).toContain('28');
    expect(text).toContain('Snow');
    expect(text).toContain('ACTIVE');
    expect(text).toContain('1'); // mountainPassId
  });

  it('formats empty passes list', () => {
    const blocks = getMountainPasses.format!({ passes: [] });
    expect((blocks[0] as { text: string }).text).toContain('No mountain pass data');
  });

  it('handles sparse pass (minimal fields only)', () => {
    const sparsePass = { mountainPassId: 99, mountainPassName: 'Test Pass' };
    const output = { passes: [sparsePass] };
    const blocks = getMountainPasses.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Test Pass');
    expect(text).toContain('99');
  });
});

// ---------------------------------------------------------------------------
// searchAlerts
// ---------------------------------------------------------------------------

describe('searchAlerts', () => {
  const alertFixture = {
    alertId: 101,
    headlineDescription: 'I-90 Lane Closure',
    extendedDescription: 'All lanes blocked at MP 30',
    eventCategory: 'Closure',
    eventStatus: 'Active',
    priority: 'High',
    region: 'Northwest',
    county: 'King',
    startRoadwayLocation: {
      roadName: 'I-90',
      direction: 'Both',
      milePost: 30,
      latitude: 47.5,
      longitude: -121.7,
    },
    startTime: '2023-11-14T22:13:20.000Z',
    lastUpdatedTime: '2023-11-14T22:30:00.000Z',
  };

  it('returns all alerts when no filters provided', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: [alertFixture], feedCategories: [] });
    const ctx = createMockContext({ errors: searchAlerts.errors });
    const input = searchAlerts.input.parse({});
    const result = await searchAlerts.handler(input, ctx);
    expect(result.alerts).toHaveLength(1);
    expect(nth(result.alerts).alertId).toBe(101);
  });

  it('enriches with totalCount and empty appliedFilters', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: [alertFixture], feedCategories: [] });
    const ctx = createMockContext({ errors: searchAlerts.errors });
    const input = searchAlerts.input.parse({});
    await searchAlerts.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.appliedFilters).toEqual({});
    expect(enrichment.hasMore).toBe(false);
    expect(enrichment.nextOffset).toBeNull();
    expect(enrichment.notice).toBe('Showing alerts 1–1 of 1.');
  });

  it('enriches appliedFilters with stateRoute', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: [alertFixture], feedCategories: [] });
    const ctx = createMockContext({ errors: searchAlerts.errors });
    const input = searchAlerts.input.parse({ stateRoute: '090' });
    await searchAlerts.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.appliedFilters).toEqual({ stateRoute: '090' });
  });

  it('enriches notice on empty results with filters', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: [], feedCategories: [] });
    const ctx = createMockContext({ errors: searchAlerts.errors });
    const input = searchAlerts.input.parse({ stateRoute: '090' });
    await searchAlerts.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('filter');
  });

  it('enriches notice on empty results with no filters', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: [], feedCategories: [] });
    const ctx = createMockContext({ errors: searchAlerts.errors });
    const input = searchAlerts.input.parse({});
    await searchAlerts.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('No active');
  });

  it('passes stateRoute filter to service', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: [alertFixture], feedCategories: [] });
    const ctx = createMockContext({ errors: searchAlerts.errors });
    const input = searchAlerts.input.parse({ stateRoute: '090' });
    await searchAlerts.handler(input, ctx);
    expect(mockService.searchAlerts).toHaveBeenCalledWith(
      expect.objectContaining({ stateRoute: '090' }),
      ctx,
    );
  });

  it('passes region filter to service', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: [], feedCategories: [] });
    const ctx = createMockContext({ errors: searchAlerts.errors });
    const input = searchAlerts.input.parse({ region: 'Northwest' });
    await searchAlerts.handler(input, ctx);
    expect(mockService.searchAlerts).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'Northwest' }),
      ctx,
    );
  });

  it('strips whitespace-only stateRoute filter', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: [], feedCategories: [] });
    const ctx = createMockContext({ errors: searchAlerts.errors });
    const input = searchAlerts.input.parse({ stateRoute: '   ' });
    await searchAlerts.handler(input, ctx);
    // whitespace-only stateRoute is treated as absent — service receives no stateRoute key
    expect(mockService.searchAlerts).toHaveBeenCalledWith(
      expect.not.objectContaining({ stateRoute: expect.anything() }),
      ctx,
    );
  });

  it('formats alerts with key fields', () => {
    const output = { alerts: [alertFixture] };
    const blocks = searchAlerts.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('I-90 Lane Closure');
    expect(text).toContain('101');
    expect(text).toContain('Closure');
    expect(text).toContain('Northwest');
    expect(text).toContain('I-90');
  });

  it('formats empty alerts list', () => {
    const blocks = searchAlerts.format!({ alerts: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No active alerts');
  });

  it('renders a normalized description with its inlined link destination', () => {
    // The service hands format() plain text, so the markdown surface carries the same string
    // structuredContent does — including the URL the anchor used to hide.
    const normalized = {
      alertId: 705368,
      headlineDescription: 'Ramp closed near Tacoma.',
      extendedDescription: 'Read the travel advisory (https://content.govdelivery.com/x/420b6e6).',
      impactedRouteIds: [],
    };
    const text = (searchAlerts.format!({ alerts: [normalized] })[0] as { text: string }).text;
    expect(text).toContain('https://content.govdelivery.com/x/420b6e6');
    expect(text).not.toContain('<a');
  });

  it('keeps the alert ID on the heading when a headline runs to several lines', () => {
    // A normalized headline can carry paragraph breaks; putting the whole thing in the `###`
    // heading buried the ID at the end of the last paragraph.
    const multiline = {
      alertId: 706220,
      headlineDescription: 'Overnight lane closures on I-5.\nSpeed limit reduced to 55 mph.',
    };
    const text = (searchAlerts.format!({ alerts: [multiline] })[0] as { text: string }).text;
    expect(text).toContain('### Overnight lane closures on I-5. #706220');
    expect(text).toContain('Speed limit reduced to 55 mph.');
  });

  it('renders a CRLF headline as a clean heading and body, leaving structuredContent raw', async () => {
    // Alert 687259 as the live feed serves it: plain text, a trailing space, then a CRLF blank line.
    const headline =
      'I-90 Exit 154/Adams Rd. overpass (east of George): the overpass is closed due to a hole in the bridge deck. There is currently no estimated time to reopen. Traffic is currently detoured to the junction I-90/SR 281 Spur. \r\n\r\nContact: North Central Region communications 509-667-2815';
    mockService.searchAlerts.mockResolvedValue({
      alerts: [{ alertId: 687259, headlineDescription: headline }],
      feedCategories: [],
    });
    const result = await runToolContract(searchAlerts, {});
    expect(
      (result.structuredContent as { alerts: { headlineDescription: string }[] }).alerts[0]
        ?.headlineDescription,
    ).toBe(headline);
    expect(formattedText(result.content)).toBe(
      [
        '### I-90 Exit 154/Adams Rd. overpass (east of George): the overpass is closed due to a hole in the bridge deck. There is currently no estimated time to reopen. Traffic is currently detoured to the junction I-90/SR 281 Spur. #687259',
        'Contact: North Central Region communications 509-667-2815',
        '',
      ].join('\n'),
    );
  });

  describe.each([
    ['CRLF', '\r\n'],
    ['CR', '\r'],
    ['LF', '\n'],
  ])('a headline broken by %s', (_style, lineBreak) => {
    // Wrapped mid-sentence after a space, then a paragraph break of a blank and a space-only line.
    const headline = [
      ' Lane closures on SR 3 near Gorst ',
      '(milepost 11) ',
      'will close nightly. *Expect* delays. ',
      '',
      ' ',
      '- Detour via SR 16.',
      '',
    ].join(lineBreak);

    it('renders each line trimmed, the wrap as one paragraph, and the blank lines as one break', () => {
      const text = formattedText(
        searchAlerts.format!({ alerts: [{ alertId: 900, headlineDescription: headline }] }),
      );
      expect(text).toBe(
        [
          '### Lane closures on SR 3 near Gorst #900',
          '(milepost 11)',
          'will close nightly. \\*Expect\\* delays.',
          '',
          '\\- Detour via SR 16.',
          '',
        ].join('\n'),
      );
      expect(text).not.toMatch(/&#\d+;|^\\$/m);
    });
  });

  it('heads a headline of only line breaks with the generic label', () => {
    const text = formattedText(
      searchAlerts.format!({ alerts: [{ alertId: 901, headlineDescription: ' \r\n\r\n ' }] }),
    );
    expect(text).toBe('### Alert #901\n');
  });

  it('renders a CRLF extended description line by line, leaving structuredContent raw', async () => {
    // Blank lines at both ends, a mid-sentence wrap after a space, and a blank plus space-only line.
    const extendedDescription = [
      '',
      ' Detour via SR 16 ',
      '(milepost 11) ',
      'will close nightly. *Expect* delays. ',
      '',
      ' ',
      'Contact: Olympic Region 360-357-2600',
      '',
    ].join('\r\n');
    mockService.searchAlerts.mockResolvedValue({
      alerts: [
        {
          alertId: 902,
          headlineDescription: 'Ramp closed.',
          extendedDescription,
          startTime: '2026-09-01T08:00:00.000Z',
        },
      ],
      feedCategories: [],
    });
    const result = await runToolContract(searchAlerts, {});
    expect(
      (result.structuredContent as { alerts: { extendedDescription: string }[] }).alerts[0]
        ?.extendedDescription,
    ).toBe(extendedDescription);
    const text = formattedText(result.content);
    expect(text).toBe(
      [
        '### Ramp closed. #902',
        'Detour via SR 16',
        '(milepost 11)',
        'will close nightly. \\*Expect\\* delays.',
        '',
        'Contact: Olympic Region 360-357-2600',
        '**Start:** 2026-09-01T08:00:00.000Z',
        '',
      ].join('\n'),
    );
    expect(text).not.toMatch(/&#\d+;|^\\$/m);
  });
});

describe('searchAlerts — alert text rendering stays linear on long upstream text', () => {
  /**
   * Headlines and extended descriptions are upstream text with no length cap, and `format()`
   * renders each line by line.
   */
  const fields: [string, (text: string) => unknown][] = [
    [
      'headline',
      (headlineDescription) =>
        searchAlerts.format!({ alerts: [{ alertId: 1, headlineDescription }] }),
    ],
    [
      'extended description',
      (extendedDescription) =>
        searchAlerts.format!({ alerts: [{ alertId: 1, extendedDescription }] }),
    ],
  ];
  const shapes: [string, (chars: number) => string][] = [
    ['one long line ending in a break', (n) => `${'x'.repeat(n)}\ny`],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
    ['short lines of escapable text', (n) => '*_[#\r\n'.repeat(n / 6)],
  ];

  for (const [field, render] of fields) {
    for (const [label, build] of shapes) {
      it(`format() ${field}: ${label}`, () => expectSubQuadratic(build, render), 0);
    }
  }
});

describe('searchAlerts — page windows are reproducible across upstream row orders', () => {
  /**
   * The alerts endpoint serves the same alert set in more than one row order, so two fetches of
   * one page can differ unless the handler imposes an order. Same alerts, shuffled arrival order.
   */
  const alerts = Array.from({ length: 12 }, (_, i) => ({
    alertId: 700_100 + i,
    headlineDescription: `Alert ${pad(i)}`,
  }));

  it('orders by alertId so the same offset selects the same alerts', async () => {
    const pageOf = async (rows: typeof alerts) => {
      mockService.searchAlerts.mockResolvedValue({ alerts: rows, feedCategories: [] });
      const result = await searchAlerts.handler(
        searchAlerts.input.parse({ offset: 4, limit: 4 }),
        createMockContext({ errors: searchAlerts.errors }),
      );
      return result.alerts.map((a) => a.alertId);
    };
    const inOrder = await pageOf([...alerts]);
    const shuffled = await pageOf([...alerts].reverse());
    expect(inOrder).toEqual([700_104, 700_105, 700_106, 700_107]);
    expect(shuffled).toEqual(inOrder);
  });

  it('sorts an alert carrying no alertId to the end rather than dropping it', async () => {
    mockService.searchAlerts.mockResolvedValue({
      alerts: [{ headlineDescription: 'No ID' }, ...alerts.slice(0, 2)],
      feedCategories: [],
    });
    const result = await searchAlerts.handler(
      searchAlerts.input.parse({}),
      createMockContext({ errors: searchAlerts.errors }),
    );
    expect(result.alerts.map((a) => a.alertId)).toEqual([700_100, 700_101, undefined]);
  });

  /**
   * A comparator that returns 0 leaves the tied rows in arrival order, so an order decisive on
   * distinct ids but tied elsewhere still hands a page boundary inside a tie group the same
   * skip-and-repeat the ordering exists to prevent. Both ways a tie arises — a repeated alertId
   * and a missing one — resolve from the row's own content instead.
   */
  describe.each([
    {
      case: 'alerts sharing one alertId',
      tied: (label: string) => ({ alertId: 700_500, headlineDescription: label }),
    },
    {
      case: 'alerts carrying no alertId',
      tied: (label: string) => ({ headlineDescription: label }),
    },
  ])('ties resolve from row content — $case', ({ tied }) => {
    /** One tie group wide enough that whole pages land inside it. */
    const labels = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((l) => `Tied ${l}`);
    const rows = [
      { alertId: 700_001, headlineDescription: 'Before' },
      ...labels.map((label) => tied(label)),
    ];

    const pageOf = async (arrival: typeof rows, offset: number, limit: number) => {
      mockService.searchAlerts.mockResolvedValue({ alerts: arrival, feedCategories: [] });
      const result = await searchAlerts.handler(
        searchAlerts.input.parse({ offset, limit }),
        createMockContext({ errors: searchAlerts.errors }),
      );
      return result.alerts.map((a) => a.headlineDescription);
    };

    it('selects the same page from either arrival order', async () => {
      const forward = await pageOf([...rows], 2, 2);
      const reversed = await pageOf([...rows].reverse(), 2, 2);
      expect(forward).toHaveLength(2);
      expect(reversed).toEqual(forward);
    });

    it('walks every alert exactly once when arrival order flips mid-walk', async () => {
      const seen: (string | undefined)[] = [];
      for (let offset = 0; offset < rows.length; offset += 3) {
        // A fresh upstream fetch backs every page, and consecutive fetches disagree on order.
        const arrival = offset % 6 === 0 ? [...rows] : [...rows].reverse();
        seen.push(...(await pageOf(arrival, offset, 3)));
      }
      expect([...seen].sort()).toEqual(['Before', ...labels]);
    });
  });
});

describePaginationContract({
  tool: searchAlerts,
  createContext: () => createMockContext({ errors: searchAlerts.errors }),
  stubRows: (rows) =>
    mockService.searchAlerts.mockResolvedValue({ alerts: rows, feedCategories: [] }),
  makeRows: (count) =>
    Array.from({ length: count }, (_, i) => ({
      alertId: i,
      headlineDescription: `Alert ${pad(i)}`,
      eventCategory: 'Incident',
    })),
  pageMarkers: (result) => result.alerts.map((a) => a.alertId as number),
  markerText: (i) => `Alert ${pad(i)}`,
  fixtureSize: 120,
  defaultLimit: 20,
  maxLimit: 500,
  unit: 'alerts',
});

// ---------------------------------------------------------------------------
// getTravelTimes
// ---------------------------------------------------------------------------

describe('getTravelTimes', () => {
  const corridorFixture = {
    travelTimeId: 1,
    name: 'I-5 NB: Northgate to Downtown',
    description: 'I-5 northbound',
    currentTimeInMinutes: 18,
    averageTimeInMinutes: 12,
    timeUpdated: '2023-11-14T22:13:20.000Z',
    distanceInMiles: 6.2,
    startPoint: { roadName: 'I-5', direction: 'N', milePost: 168 },
    endPoint: { roadName: 'I-5', direction: 'N', milePost: 174 },
  };

  it('returns all corridors when no route filter provided', async () => {
    mockService.getTravelTimes.mockResolvedValue([corridorFixture]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const input = getTravelTimes.input.parse({});
    const result = await getTravelTimes.handler(input, ctx);
    expect(result.corridors).toHaveLength(1);
  });

  it('enriches with totalCount and no routeFilter when no filter', async () => {
    mockService.getTravelTimes.mockResolvedValue([corridorFixture]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const input = getTravelTimes.input.parse({});
    await getTravelTimes.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.routeFilter).toBeUndefined();
  });

  it('enriches routeFilter when filter is provided', async () => {
    mockService.getTravelTimes.mockResolvedValue([corridorFixture]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const input = getTravelTimes.input.parse({ route: 'I-5' });
    await getTravelTimes.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.routeFilter).toBe('i-5');
  });

  it('enriches notice when no corridors matched', async () => {
    mockService.getTravelTimes.mockResolvedValue([corridorFixture]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const input = getTravelTimes.input.parse({ route: 'SR 999' });
    await getTravelTimes.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('filters corridors by route name', async () => {
    const sr520 = { ...corridorFixture, name: 'SR 520 EB: 148th to I-5', travelTimeId: 2 };
    mockService.getTravelTimes.mockResolvedValue([corridorFixture, sr520]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const input = getTravelTimes.input.parse({ route: 'SR 520' });
    const result = await getTravelTimes.handler(input, ctx);
    expect(result.corridors).toHaveLength(1);
    expect(nth(result.corridors).name).toContain('SR 520');
  });

  it('filter is case-insensitive', async () => {
    mockService.getTravelTimes.mockResolvedValue([corridorFixture]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const input = getTravelTimes.input.parse({ route: 'i-5' });
    const result = await getTravelTimes.handler(input, ctx);
    expect(result.corridors).toHaveLength(1);
  });

  it('matches the route against corridor start/end road names, not just the corridor name', async () => {
    // Most corridor names are endpoint pairs with no route in them; the route lives on the points.
    const endpointNamed = {
      travelTimeId: 10,
      name: 'Seattle-Everett',
      startPoint: { roadName: '005', direction: 'N', milePost: 165 },
      endPoint: { roadName: '005', direction: 'N', milePost: 192 },
    };
    const offRoute = {
      travelTimeId: 11,
      name: 'Bellevue-Issaquah',
      startPoint: { roadName: 'I-90', direction: 'E', milePost: 10 },
      endPoint: { roadName: 'I-90', direction: 'E', milePost: 17 },
    };
    mockService.getTravelTimes.mockResolvedValue([endpointNamed, offRoute]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const result = await getTravelTimes.handler(getTravelTimes.input.parse({ route: 'I-5' }), ctx);
    expect(result.corridors.map((c) => c.travelTimeId)).toEqual([10]);
  });

  it("matches a prefixed route filter across the feed's mixed bare and prefixed road names", async () => {
    // The upstream reports both "405" and "I-405" for corridors on the same route.
    const bare = { travelTimeId: 20, name: 'Bellevue-Renton', startPoint: { roadName: '405' } };
    const prefixed = {
      travelTimeId: 21,
      name: 'Renton-Tukwila',
      startPoint: { roadName: 'I-405' },
    };
    const other = { travelTimeId: 22, name: 'Tacoma-Federal Way', startPoint: { roadName: '005' } };
    mockService.getTravelTimes.mockResolvedValue([bare, prefixed, other]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const result = await getTravelTimes.handler(
      getTravelTimes.input.parse({ route: 'I-405' }),
      ctx,
    );
    expect(result.corridors.map((c) => c.travelTimeId)).toEqual([20, 21]);
  });

  it('returns corridors for "SR 520", the form the description advertises', async () => {
    const sr520 = { travelTimeId: 30, name: 'Redmond-Seattle', endPoint: { roadName: '520' } };
    const notOnRoute = { travelTimeId: 31, name: 'Everett-Seattle', endPoint: { roadName: '005' } };
    mockService.getTravelTimes.mockResolvedValue([sr520, notOnRoute]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const result = await getTravelTimes.handler(
      getTravelTimes.input.parse({ route: 'SR 520' }),
      ctx,
    );
    expect(result.corridors.map((c) => c.travelTimeId)).toEqual([30]);
  });

  it('keeps free-text corridor-name matching alongside route matching', async () => {
    const everett = { travelTimeId: 40, name: 'Seattle-Everett', startPoint: { roadName: '005' } };
    const tacoma = { travelTimeId: 41, name: 'Seattle-Tacoma', startPoint: { roadName: '005' } };
    mockService.getTravelTimes.mockResolvedValue([everett, tacoma]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const result = await getTravelTimes.handler(
      getTravelTimes.input.parse({ route: 'Everett' }),
      ctx,
    );
    expect(result.corridors.map((c) => c.travelTimeId)).toEqual([40]);
  });

  it('calculates delayInMinutes as current minus average', async () => {
    mockService.getTravelTimes.mockResolvedValue([corridorFixture]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const input = getTravelTimes.input.parse({});
    const result = await getTravelTimes.handler(input, ctx);
    expect(nth(result.corridors).delayInMinutes).toBe(6); // 18 - 12
  });

  it('omits delayInMinutes when currentTime or averageTime is missing', async () => {
    mockService.getTravelTimes.mockResolvedValue([{ travelTimeId: 3, name: 'I-405 SB' }]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const input = getTravelTimes.input.parse({});
    const result = await getTravelTimes.handler(input, ctx);
    expect(nth(result.corridors).delayInMinutes).toBeUndefined();
  });

  it('reports no delay and no zero-minute trip for an unmeasured corridor', async () => {
    // The service drops WSDOT's 0 sentinel, so the corridor arrives with no times at all.
    const unmeasured = {
      travelTimeId: 4,
      name: 'Everett-Seattle EL',
      distanceInMiles: 26.72,
      startPoint: { roadName: '005', direction: 'S', milePost: 192 },
    };
    mockService.getTravelTimes.mockResolvedValue([unmeasured]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const result = await getTravelTimes.handler(getTravelTimes.input.parse({}), ctx);
    const corridor = nth(result.corridors);
    expect(corridor.currentTimeInMinutes).toBeUndefined();
    expect(corridor.delayInMinutes).toBeUndefined();

    const text = (getTravelTimes.format!(result)[0] as { text: string }).text;
    expect(text).toContain('Everett-Seattle EL');
    expect(text).toContain('**Current:** Not available');
    expect(text).not.toContain('0 min');
    expect(text).toContain('26.72 mi');
  });

  it('formats corridors with key fields', () => {
    const output = {
      corridors: [{ ...corridorFixture, delayInMinutes: 6 }],
    };
    const blocks = getTravelTimes.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('I-5 NB: Northgate to Downtown');
    expect(text).toContain('18 min');
    expect(text).toContain('12 min');
    expect(text).toContain('+6 min');
    expect(text).toContain('congested');
    expect(text).toContain('6.2 mi');
  });

  it('formats empty corridors list', () => {
    const blocks = getTravelTimes.format!({ corridors: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No corridors matched');
  });
});

describePaginationContract({
  tool: getTravelTimes,
  createContext: () => createMockContext({ errors: getTravelTimes.errors }),
  stubRows: (rows) => mockService.getTravelTimes.mockResolvedValue(rows),
  makeRows: (count) =>
    Array.from({ length: count }, (_, i) => ({
      travelTimeId: i,
      name: `Corridor ${pad(i)}`,
      currentTimeInMinutes: 20,
      averageTimeInMinutes: 15,
      startPoint: { roadName: '005', direction: 'N', milePost: i },
    })),
  pageMarkers: (result) => result.corridors.map((c) => c.travelTimeId as number),
  markerText: (i) => `Corridor ${pad(i)}`,
  fixtureSize: 120,
  defaultLimit: 50,
  maxLimit: 500,
  unit: 'corridors',
});

/** The route filter runs in the handler, so paging must slice what the filter produced. */
describe('getTravelTimes — paging applies after the route filter', () => {
  it('pages the filtered corridors, not the unfiltered feed', async () => {
    const onRoute = Array.from({ length: 60 }, (_, i) => ({
      travelTimeId: i,
      name: `On-route ${pad(i)}`,
      startPoint: { roadName: '005' },
    }));
    const offRoute = Array.from({ length: 40 }, (_, i) => ({
      travelTimeId: 900 + i,
      name: `Off-route ${pad(i)}`,
      startPoint: { roadName: 'I-90' },
    }));
    mockService.getTravelTimes.mockResolvedValue([...offRoute, ...onRoute]);
    const ctx = createMockContext({ errors: getTravelTimes.errors });
    const result = await getTravelTimes.handler(
      getTravelTimes.input.parse({ route: 'I-5', offset: 10, limit: 5 }),
      ctx,
    );
    expect(result.corridors.map((c) => c.travelTimeId)).toEqual([10, 11, 12, 13, 14]);
    const enrichment = getEnrichment(ctx);
    // 60 matches, not the 100 the feed carries — totalCount counts the filtered set.
    expect(enrichment.totalCount).toBe(60);
    expect(enrichment.nextOffset).toBe(15);
    expect(enrichment.routeFilter).toBe('i-5');
  });
});

/**
 * A route designation matches the routes a corridor starts or ends on, and the routes its name
 * writes ("via 90", "I-84JCT") — never digits inside another number, a serial prefix ("020 …"), or
 * an ordinal ("171st"). Names and road names are live corridors from the travel-times feed.
 */
describe('getTravelTimes — route designations', () => {
  const corridor = (travelTimeId: number, name: string, start: string, end: string) => ({
    travelTimeId,
    name,
    startPoint: { roadName: start },
    endPoint: { roadName: end },
  });
  const corridors = [
    corridor(1, 'Seattle-Everett', '005', '005'),
    corridor(2, 'Alderwood-Southcenter via 405', '405', '405'),
    corridor(3, 'Alderwood-Southcenter via 5', '005', '005'),
    corridor(4, 'Bellevue-SR 522 HOV', '405', '405'),
    corridor(5, 'Woodinville-Seattle via 520', '405', '005'),
    corridor(6, 'Woodinville-Seattle via 90', '405', '005'),
    corridor(7, 'Bellevue-Issaquah', '405', '090'),
    corridor(8, 'Snoqualmie Pass EB', 'I-90', 'I-90'),
    corridor(9, 'Redmond-Seattle', '520', '005'),
    corridor(10, 'SR14 and 171st Ave to I-205 and I-84 JCT', 'SR 14', 'I-84'),
    corridor(11, 'I-5 SB and 159th to I-84JCT', 'I-5', 'I-5'),
    corridor(12, '020 SR14 and Cascade Pk to I-205 to I-5 and I-84 JCT', 'SR 14', 'I-84'),
    corridor(13, 'Hazel Dell to I-405-US26', 'I-5', 'I-405'),
    corridor(14, 'I-405-US 26 to Hazel Dell', 'I-405', 'I-5'),
    corridor(15, '1A Lacey-Olympia (SB)', '005', '005'),
    corridor(16, 'Mill Plain Vancouver to I-84', 'I-205', 'I-205'),
  ];
  const run = async (route: string) => {
    mockService.getTravelTimes.mockResolvedValue(corridors);
    const result = await runToolContract(getTravelTimes, { route, limit: 500 });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      corridors: { travelTimeId: number }[];
      notice: string;
      totalCount: number;
    };
    return { ids: sc.corridors.map((c) => c.travelTimeId), sc, text: wireText(result) };
  };

  it.each([
    { route: 'I-84', ids: [10, 11, 12, 16] },
    { route: '405', ids: [2, 4, 5, 6, 7, 13, 14] },
    { route: 'I-405', ids: [2, 4, 5, 6, 7, 13, 14] },
    { route: 'Everett', ids: [1] },
    { route: 'Seattle-Everett', ids: [1] },
    { route: '1A', ids: [15] },
  ])('keeps $route matching corridors $ids', async ({ route, ids }) => {
    expect((await run(route)).ids).toEqual(ids);
  });

  it.each([
    // On I-5 by an endpoint, or by "via 5" / "I-5" in the name; not I-405, SR 522, or I-205.
    { route: '5', ids: [1, 3, 5, 6, 9, 11, 12, 13, 14, 15] },
    { route: '005', ids: [1, 3, 5, 6, 9, 11, 12, 13, 14, 15] },
    { route: 'I-5', ids: [1, 3, 5, 6, 9, 11, 12, 13, 14, 15] },
    { route: '90', ids: [6, 7, 8] },
    { route: '090', ids: [6, 7, 8] },
    { route: 'I-90', ids: [6, 7, 8] },
    { route: 'i90', ids: [6, 7, 8] },
    { route: 'I 90', ids: [6, 7, 8] },
    { route: '520', ids: [5, 9] },
    { route: 'SR 520', ids: [5, 9] },
    { route: 'US26', ids: [13, 14] },
    { route: 'us 26', ids: [13, 14] },
    { route: 'US 2', ids: [] },
    // The serial prefix "020" and the "205" of I-205 are not route 20.
    { route: '20', ids: [] },
  ])('$route matches the corridors on or naming that route: $ids', async ({ route, ids }) => {
    expect((await run(route)).ids).toEqual(ids);
  });

  it('renders the designation-matched page in content[]', async () => {
    const { text } = await run('5');
    expect(text).toContain('### Alderwood-Southcenter via 5');
    expect(text).toContain('### 020 SR14 and Cascade Pk to I-205 to I-5 and I-84 JCT');
    expect(text).not.toContain('Alderwood-Southcenter via 405');
    expect(text).not.toContain('Bellevue-SR 522 HOV');
    expect(text).toContain('**totalCount:** 10');
  });

  it('answers a route no corridor is on with an empty page saying so', async () => {
    const { ids, sc, text } = await run('2');
    expect(ids).toEqual([]);
    expect(sc.totalCount).toBe(0);
    expect(sc.notice).toBe(
      'No corridor starts or ends on route "2" or names it. Omit the filter to list all corridors.',
    );
    expect(text).toContain('No corridors matched.');
    expect(text).toContain(`> ${sc.notice}`);
  });

  it('keeps the broader-filter notice for free text that matched nothing', async () => {
    const { sc, text } = await run('Spokane');
    expect(sc.notice).toBe(
      'No corridors matched the route filter "spokane". Broaden the filter, or omit it to list all corridors.',
    );
    expect(text).toContain(`> ${sc.notice}`);
  });

  it('matches route-bearing direction filters on both endpoints and written routes (#73, #78)', async () => {
    // Direction words do not narrow direction, and written designations ("I-5", "via 520") match too.
    expect((await run('I-5 NB')).ids).toEqual([1, 3, 5, 6, 9, 11, 12, 13, 14, 15]);
  });

  it.each([
    // The direction word filters nothing: 13 and 14 run opposite ways between I-5 and I-405.
    { route: 'I-405 southbound', ids: [2, 4, 5, 6, 7, 13, 14] },
    // Written routes included: 5 writes "via 520" in its name.
    { route: 'SR 520 westbound', ids: [5, 9] },
    // Multi-route union and deduplication (#78).
    { route: 'I-5, SR 520', ids: [1, 3, 5, 6, 9, 11, 12, 13, 14, 15] },
    { route: 'I-5, I-5', ids: [1, 3, 5, 6, 9, 11, 12, 13, 14, 15] },
    { route: 'I-5 and I-90', ids: [1, 3, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15] },
    // Unicode dashes and spaced dashes (#80).
    { route: 'Seattle\u2013Everett', ids: [1] },
    { route: 'Seattle - Everett', ids: [1] },
    { route: 'I\u20135', ids: [1, 3, 5, 6, 9, 11, 12, 13, 14, 15] },
    // Full corridor name never widens to every written route in its name (#78).
    { route: '020 SR14 and Cascade Pk to I-205 to I-5 and I-84 JCT', ids: [12] },
  ])('matches "$route" to corridors $ids', async ({ route, ids }) => {
    expect((await run(route)).ids).toEqual(ids);
  });

  it('rejects mid-number substring matches for digit-leading filters while matching whole street numbers', async () => {
    mockService.getTravelTimes.mockResolvedValue([
      {
        travelTimeId: 67,
        name: 'Auburn-Renton',
        startPoint: { description: 'SR 167 @ 15th St NW in Auburn', roadName: '167' },
        endPoint: { description: 'SR 167 @ I-405 in Renton', roadName: '167' },
      },
      {
        travelTimeId: 340,
        name: 'SR14 and 171st Ave to I-205 and I-84 JCT',
        description: 'SR 14 at 192nd Ave in Vancouver to I-205 and I-84 JCT',
        startPoint: { description: 'SR14 and 171st Ave in Vancouver', roadName: 'SR 14' },
        endPoint: { description: 'I-205 and I-84 JCT in Portland', roadName: 'I-84' },
      },
      {
        travelTimeId: 11,
        name: 'I-5 SB and 159th to I-84JCT',
        startPoint: { roadName: 'I-5' },
        endPoint: { roadName: 'I-5' },
      },
    ]);
    const idsFor = async (route: string) => {
      const result = await runToolContract(getTravelTimes, { route });
      return (result.structuredContent as { corridors: { travelTimeId: number }[] }).corridors.map(
        (c) => c.travelTimeId,
      );
    };

    expect(await idsFor('5th')).toEqual([]);
    expect(await idsFor('2nd Ave')).toEqual([]);
    expect(await idsFor('59th')).toEqual([]);
    expect(await idsFor('15th St')).toEqual([67]);
    expect(await idsFor('192nd Ave')).toEqual([340]);
    expect(await idsFor('159th')).toEqual([11]);
  });

  it('matches endpoint descriptions and renders endpoint descriptions and coordinates on both surfaces (#73)', async () => {
    mockService.getTravelTimes.mockResolvedValue([
      {
        travelTimeId: 55,
        name: 'Bellevue-SR 522',
        description: 'I-405 NB Bellevue to Bothell',
        currentTimeInMinutes: 14,
        averageTimeInMinutes: 12,
        startPoint: {
          description: 'I-405 @ NE 8th St in Bellevue',
          roadName: '405',
          direction: 'N',
          milePost: 13.8,
          latitude: 47.617,
          longitude: -122.189,
        },
        endPoint: {
          description: 'I-405 @ SR 522 in Bothell',
          roadName: '405',
          direction: 'N',
          milePost: 23.01,
          latitude: 47.76,
        },
      },
    ]);
    const result = await runToolContract(getTravelTimes, { route: 'Bothell' });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      corridors: [
        {
          travelTimeId: 55,
          startPoint: {
            description: 'I-405 @ NE 8th St in Bellevue',
            latitude: 47.617,
            longitude: -122.189,
          },
          endPoint: {
            description: 'I-405 @ SR 522 in Bothell',
            latitude: 47.76,
          },
        },
      ],
    });
    const text = wireText(result);
    expect(text).toContain('**From:** 405 N MP 13.8 — I-405 @ NE 8th St in Bellevue');
    expect(text).toContain('**From Coords:** 47.617, -122.189');
    expect(text).toContain('**To:** 405 N MP 23.01 — I-405 @ SR 522 in Bothell');
    expect(text).toContain('**To Coords:** 47.76, longitude not reported');
  });

  it('reports wrong-route-type guidance including name-only routes and partial multi-route filters (#85, #78)', async () => {
    const sr26 = await run('SR 26');
    expect(sr26.ids).toEqual([]);
    expect(sr26.sc.notice).toBe(
      'No corridors on SR 26. The feed lists that number as US 26 (2 corridors). Pass "US 26".',
    );
    expect(sr26.text).toContain('US 26 (2 corridors)');

    const partial = await run('I-5, SR 205');
    expect(partial.ids).toEqual([1, 3, 5, 6, 9, 11, 12, 13, 14, 15]);
    expect(partial.sc.notice).toContain(
      'No corridors on SR 205. The feed lists that number as I-205 (3 corridors). Pass "I-205".',
    );
  });

  it('describes designation matching by endpoints and written routes, naming only fed routes', () => {
    expect(getTravelTimes.description).toContain('"via 520"');
    expect(getTravelTimes.description).not.toContain('SR 99');
    const route = getTravelTimes.input.shape.route.description ?? '';
    expect(route).toContain('"via 520"');
    expect(route).toContain('"5" does not match I-405');
    expect(route).toContain('"1A"');
    expect(route).toContain('endpoint descriptions');
    expect(getTravelTimes.enrichment?.notice.description).toContain('SR 205');
  });

  it('describes free text that writes a route as matching that route’s endpoints in both directions', () => {
    const route = getTravelTimes.input.shape.route.description ?? '';
    for (const text of [getTravelTimes.description, route]) {
      expect(text).toContain('"I-405 southbound"');
      expect(text).toContain('in both directions');
      expect(text).toContain('direction word is not applied');
    }
  });
});

// ---------------------------------------------------------------------------
// getTollRates
// ---------------------------------------------------------------------------

describe('getTollRates', () => {
  const rateFixture = {
    tripName: '099tp03060',
    stateRoute: '099',
    travelDirection: 'S',
    startMilepost: 33.0,
    endMilepost: 30.0,
    tollRateInDollars: 1.25,
    message: undefined,
    startLocationName: 'SB S Portal',
    endLocationName: 'NB S Portal',
    startLatitude: 47.626665944,
    startLongitude: -122.343652437,
    endLatitude: 47.587648851,
    endLongitude: -122.338771924,
    timeUpdated: '2023-11-14T22:13:20.000Z',
  };

  const tollResult = (
    rates: unknown[],
    tripRates: { kind: 'read' } | { kind: 'unavailable'; detail: string } = { kind: 'read' },
  ) => ({
    rates,
    tripRates,
  });

  it('returns all toll rates', async () => {
    mockService.getTollRates.mockResolvedValue(tollResult([rateFixture]));
    const ctx = createMockContext({ errors: getTollRates.errors });
    const input = getTollRates.input.parse({});
    const result = await getTollRates.handler(input, ctx);
    expect(result.rates).toHaveLength(1);
    expect(nth(result.rates).tollRateInDollars).toBe(1.25);
  });

  it('enriches with totalCount', async () => {
    mockService.getTollRates.mockResolvedValue(tollResult([rateFixture]));
    const ctx = createMockContext({ errors: getTollRates.errors });
    const input = getTollRates.input.parse({});
    await getTollRates.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.hasMore).toBe(false);
    expect(enrichment.nextOffset).toBeNull();
    expect(enrichment.notice).toBe(
      'Showing toll rates 1–1 of 1. On SR 99 and SR 520, toll rates apply in both directions.',
    );
  });

  it('enriches notice when trip-rate sign messages are unavailable (#77)', async () => {
    mockService.getTollRates.mockResolvedValue(
      tollResult([rateFixture], { kind: 'unavailable', detail: 'WSDOT answered HTTP 503' }),
    );
    const ctx = createMockContext({ errors: getTollRates.errors });
    await getTollRates.handler(getTollRates.input.parse({}), ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toContain(
      'Toll sign messages could not be read (WSDOT answered HTTP 503)',
    );
    expect(enrichment.notice).toContain('$0.00');
  });

  it('enriches notice when no rates returned', async () => {
    mockService.getTollRates.mockResolvedValue(tollResult([]));
    const ctx = createMockContext({ errors: getTollRates.errors });
    const input = getTollRates.input.parse({});
    await getTollRates.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('returns empty rates list', async () => {
    mockService.getTollRates.mockResolvedValue(tollResult([]));
    const ctx = createMockContext({ errors: getTollRates.errors });
    const input = getTollRates.input.parse({});
    const result = await getTollRates.handler(input, ctx);
    expect(result.rates).toHaveLength(0);
  });

  it('formats rates with key fields and renders omitted rates as Not available', () => {
    const output = { rates: [rateFixture, { tripName: '167tp01898', stateRoute: '167' }] };
    const blocks = getTollRates.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('099tp03060');
    expect(text).toContain('SR 99');
    expect(text).toContain('$1.25');
    expect(text).toContain('SB S Portal');
    expect(text).toContain('NB S Portal');
    expect(text).toContain('Direction');
    expect(text).toContain('S'); // travelDirection
    expect(text).toContain('**Rate:** Not available');
  });

  it('formats empty rates list', () => {
    const blocks = getTollRates.format!({ rates: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No toll rate data');
  });
});

describePaginationContract({
  tool: getTollRates,
  createContext: () => createMockContext({ errors: getTollRates.errors }),
  stubRows: (rows) =>
    mockService.getTollRates.mockResolvedValue({ rates: rows, tripRates: { kind: 'read' } }),
  makeRows: (count) =>
    Array.from({ length: count }, (_, i) => ({
      tripName: `Trip ${pad(i)}`,
      stateRoute: '520',
      startMilepost: i,
      tollRateInDollars: 1.25,
    })),
  pageMarkers: (result) => result.rates.map((r) => r.startMilepost as number),
  markerText: (i) => `Trip ${pad(i)}`,
  fixtureSize: 120,
  defaultLimit: 50,
  maxLimit: 500,
  unit: 'toll rate',
});

// ---------------------------------------------------------------------------
// getBorderWaits
// ---------------------------------------------------------------------------

describe('getBorderWaits', () => {
  const crossingFixture = {
    crossingName: 'I5',
    waitTimeInMinutes: 25,
    updateTime: '2023-11-14T22:13:20.000Z',
    location: {
      description: 'I-5 General Purpose',
      roadName: '005',
      direction: 'N',
      latitude: 49.002,
      longitude: -122.755,
    },
  };

  it('returns all border crossings', async () => {
    mockService.getBorderCrossings.mockResolvedValue([crossingFixture]);
    const ctx = createMockContext({ errors: getBorderWaits.errors });
    const input = getBorderWaits.input.parse({});
    const result = await getBorderWaits.handler(input, ctx);
    expect(result.crossings).toHaveLength(1);
    expect(nth(result.crossings).crossingName).toBe('I5');
    expect(nth(result.crossings).waitTimeInMinutes).toBe(25);
  });

  it('enriches with totalCount', async () => {
    mockService.getBorderCrossings.mockResolvedValue([crossingFixture]);
    const ctx = createMockContext({ errors: getBorderWaits.errors });
    const input = getBorderWaits.input.parse({});
    await getBorderWaits.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.notice).toBeUndefined();
  });

  it('enriches notice when no crossings returned', async () => {
    mockService.getBorderCrossings.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getBorderWaits.errors });
    const input = getBorderWaits.input.parse({});
    await getBorderWaits.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('returns empty crossings list', async () => {
    mockService.getBorderCrossings.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getBorderWaits.errors });
    const input = getBorderWaits.input.parse({});
    const result = await getBorderWaits.handler(input, ctx);
    expect(result.crossings).toHaveLength(0);
  });

  it('formats crossings with key fields and omits Milepost when absent while rendering non-zero values (#82)', () => {
    const output = { crossings: [crossingFixture] };
    const blocks = getBorderWaits.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('I-5 General Purpose'); // readable heading (location.description)
    expect(text).toContain('I5'); // crossing code line
    expect(text).toContain('25 min');
    expect(text).toContain('005'); // roadName
    expect(text).toContain('49.002');
    expect(text).toContain('-122.755');
    expect(text).not.toContain('**Milepost:**');

    const withMp = getBorderWaits.format!({
      crossings: [
        { ...crossingFixture, location: { ...crossingFixture.location, milePost: 276.5 } },
      ],
    });
    expect((withMp[0] as { text: string }).text).toContain('**Milepost:** 276.5');
  });

  it('shows "Not available" when wait time is missing', () => {
    const sparseOutput = {
      crossings: [{ crossingName: 'Sumas' }],
    };
    const blocks = getBorderWaits.format!(sparseOutput);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Not available');
  });

  it('formats empty crossings list', () => {
    const blocks = getBorderWaits.format!({ crossings: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No border crossing data');
  });
});

// ---------------------------------------------------------------------------
// searchCameras
// ---------------------------------------------------------------------------

describe('searchCameras', () => {
  const cameraFixture = {
    cameraId: 1001,
    title: 'I-90 at Snoqualmie Pass',
    description: 'Summit viewpoint',
    imageUrl: 'https://images.wsdot.wa.gov/nc/090vc12345.jpg',
    imageWidth: 320,
    imageHeight: 240,
    roadName: 'I-90',
    direction: 'EB',
    milePost: 52,
    region: 'NW',
    latitude: 47.4,
    longitude: -121.4,
  };

  it('returns cameras matching filter', async () => {
    mockService.searchCameras.mockResolvedValue({ cameras: [cameraFixture] });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({ stateRoute: '090' });
    const result = await searchCameras.handler(input, ctx);
    expect(result.cameras).toHaveLength(1);
    expect(nth(result.cameras).cameraId).toBe(1001);
    expect(mockService.searchCameras).toHaveBeenCalledWith(
      expect.objectContaining({ stateRoute: '090' }),
      ctx,
    );
  });

  it('enriches with totalCount and stateRoute filter', async () => {
    mockService.searchCameras.mockResolvedValue({ cameras: [cameraFixture] });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({ stateRoute: '090' });
    await searchCameras.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.appliedFilters).toEqual({ stateRoute: '090' });
  });

  it('enriches notice with image ownership when results fit inline', async () => {
    mockService.searchCameras.mockResolvedValue({ cameras: [cameraFixture] });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({});
    await searchCameras.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toContain(
      'Camera images belong to the owner each camera lists, and to WSDOT when none is listed.',
    );
    expect(enrichment.notice).not.toContain('copyright');
  });

  it('carries the owner and title milepost the service reports onto both surfaces', async () => {
    mockService.searchCameras.mockResolvedValue({
      cameras: [
        {
          cameraId: 9013,
          title: 'US 97 at MP 119.5: W. End Odabashian Br (US 2)',
          roadName: 'US 97',
          direction: 'E',
          milePost: 200,
          titleMilePost: 119.5,
        },
        {
          cameraId: 9377,
          title: 'WSF Fauntleroy Way and Cloverdale St.',
          imageUrl: 'https://www.seattle.gov/trafficcams/images/Fauntleroy_SW_Cloverdale_NS.jpg',
          owner: 'City of Seattle',
          ownerUrl: 'http://web6.seattle.gov/travelers/',
        },
      ],
    });
    const result = await runToolContract(searchCameras, {});
    expect(result.isError).toBeFalsy();
    const { cameras } = result.structuredContent as { cameras: Record<string, unknown>[] };
    expect(cameras[0]).toMatchObject({ titleMilePost: 119.5, milePost: 200 });
    expect(cameras[1]).toMatchObject({
      owner: 'City of Seattle',
      ownerUrl: 'http://web6.seattle.gov/travelers/',
    });
    const text = wireText(result);
    expect(text).toContain('**Location:** US 97 E MP 200 (title MP 119.5)');
    expect(text).toContain('**Owner:** [City of Seattle](<http://web6.seattle.gov/travelers/>)');
  });

  it('pages results and reports continuation metadata when the total exceeds the page limit', async () => {
    const manyCameras = Array.from({ length: 25 }, (_, i) => ({ ...cameraFixture, cameraId: i }));
    mockService.searchCameras.mockResolvedValue({ cameras: manyCameras });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({ limit: 10 });
    const result = await searchCameras.handler(input, ctx);
    expect(result.cameras).toHaveLength(10);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(25); // full match count, not the page size
    expect(enrichment.hasMore).toBe(true);
    expect(enrichment.nextOffset).toBe(10);
    expect(enrichment.notice).toContain('offset=10');
  });

  it('returns all cameras when no filter provided', async () => {
    mockService.searchCameras.mockResolvedValue({ cameras: [cameraFixture] });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({});
    const result = await searchCameras.handler(input, ctx);
    expect(result.cameras).toHaveLength(1);
  });

  it('formats cameras with key fields', () => {
    const output = {
      cameras: [cameraFixture],
    };
    const blocks = searchCameras.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('I-90 at Snoqualmie Pass');
    expect(text).toContain('images.wsdot.wa.gov');
    expect(text).toContain('1001');
    expect(text).toContain('NW');
    expect(text).toContain('320×240px');
    // location fields now present
    expect(text).toContain('I-90');
    expect(text).toContain('MP 52');
  });

  it('formats empty cameras list with a no-match summary', () => {
    const output = { cameras: [] };
    const blocks = searchCameras.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No cameras found');
  });

  it('applies the default page limit on a no-arg call', async () => {
    const manyCameras = Array.from({ length: 80 }, (_, i) => ({ ...cameraFixture, cameraId: i }));
    mockService.searchCameras.mockResolvedValue({ cameras: manyCameras });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({});
    const result = await searchCameras.handler(input, ctx);
    expect(result.cameras).toHaveLength(50); // the default limit
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(80);
    expect(enrichment.hasMore).toBe(true);
    expect(enrichment.nextOffset).toBe(50);
  });

  it('returns the requested page via offset/limit and keeps totalCount at the full count', async () => {
    const manyCameras = Array.from({ length: 25 }, (_, i) => ({ ...cameraFixture, cameraId: i }));
    mockService.searchCameras.mockResolvedValue({ cameras: manyCameras });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({ offset: 10, limit: 5 });
    const result = await searchCameras.handler(input, ctx);
    expect(result.cameras.map((c) => c.cameraId)).toEqual([10, 11, 12, 13, 14]);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(25);
    expect(enrichment.nextOffset).toBe(15);
    expect(enrichment.hasMore).toBe(true);
  });

  it('reports hasMore false and null nextOffset on the final page', async () => {
    const manyCameras = Array.from({ length: 25 }, (_, i) => ({ ...cameraFixture, cameraId: i }));
    mockService.searchCameras.mockResolvedValue({ cameras: manyCameras });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({ offset: 20, limit: 10 });
    const result = await searchCameras.handler(input, ctx);
    expect(result.cameras).toHaveLength(5); // records 20..24
    const enrichment = getEnrichment(ctx);
    expect(enrichment.hasMore).toBe(false);
    expect(enrichment.nextOffset).toBeNull();
  });

  it('renders exactly the structuredContent page in content[] (parity)', async () => {
    const manyCameras = Array.from({ length: 25 }, (_, i) => ({
      ...cameraFixture,
      cameraId: i,
      title: `Cam ${i}`,
    }));
    mockService.searchCameras.mockResolvedValue({ cameras: manyCameras });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({ offset: 5, limit: 3 });
    const result = await searchCameras.handler(input, ctx);
    const text = (searchCameras.format!(result)[0] as { text: string }).text;
    // content[] carries the identical page as structuredContent — the 3 sliced records, no more.
    expect(result.cameras.map((c) => c.cameraId)).toEqual([5, 6, 7]);
    for (const c of result.cameras) expect(text).toContain(`Cam ${c.cameraId}`);
    expect(text).not.toContain('Cam 0');
    expect(text).not.toContain('Cam 24');
    expect(text.match(/^### /gm)?.length).toBe(3);
  });

  it('returns an empty page with actionable guidance when the offset is past the end', async () => {
    const manyCameras = Array.from({ length: 25 }, (_, i) => ({ ...cameraFixture, cameraId: i }));
    mockService.searchCameras.mockResolvedValue({ cameras: manyCameras });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const result = await searchCameras.handler(searchCameras.input.parse({ offset: 40 }), ctx);
    expect(result.cameras).toEqual([]);
    const enrichment = getEnrichment(ctx);
    // totalCount stays the full match count so the agent can compute a reachable offset.
    expect(enrichment.totalCount).toBe(25);
    expect(enrichment.hasMore).toBe(false);
    expect(enrichment.nextOffset).toBeNull();
    expect(enrichment.notice).toContain('Offset 40 is past the end of 25 matching cameras');
    expect(enrichment.notice).toContain('between 0 and 24');
    expect(formattedText(searchCameras.format!(result))).toContain('No cameras found');
  });

  it('serves limit 501 as 500 cameras and says so while WSDOT_CLAMP_LIMITS is unset', async () => {
    vi.stubEnv('WSDOT_CLAMP_LIMITS', undefined);
    const manyCameras = Array.from({ length: 520 }, (_, i) => ({ ...cameraFixture, cameraId: i }));
    mockService.searchCameras.mockResolvedValue({ cameras: manyCameras });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const result = await searchCameras.handler(searchCameras.input.parse({ limit: 501 }), ctx);
    expect(result.cameras).toHaveLength(500);
    expect(getEnrichment(ctx).notice).toMatch(
      /Pass offset=500 for the next page\. limit 501 exceeds the maximum of 500; using limit 500\.$/,
    );
  });

  it('rejects limit 501 while WSDOT_CLAMP_LIMITS=false, and a negative offset', () => {
    vi.stubEnv('WSDOT_CLAMP_LIMITS', 'false');
    expect(() => searchCameras.input.parse({ limit: 501 })).toThrow();
    expect(() => searchCameras.input.parse({ offset: -1 })).toThrow();
  });

  it('strips whitespace-only stateRoute filter', async () => {
    mockService.searchCameras.mockResolvedValue({ cameras: [] });
    const ctx = createMockContext({ errors: searchCameras.errors });
    const input = searchCameras.input.parse({ stateRoute: '  ' });
    await searchCameras.handler(input, ctx);
    expect(mockService.searchCameras).toHaveBeenCalledWith(
      expect.not.objectContaining({ stateRoute: expect.anything() }),
      ctx,
    );
  });

  it('qualifies wrong-route-type notice with statewide wording only when secondary filters are active', async () => {
    const wrongTypeRoutes = [
      { requested: 'SR 101', posted: [{ designation: 'US 101', count: 15 }] },
    ];
    mockService.searchCameras.mockResolvedValue({ cameras: [], wrongTypeRoutes });

    const routeOnly = await runToolContract(searchCameras, { stateRoute: 'SR 101' });
    expect((routeOnly.structuredContent as { notice: string }).notice).toBe(
      'No cameras on SR 101. The feed lists that number as US 101 (15 cameras). Pass "US 101".',
    );

    for (const extra of [
      { region: 'NW' },
      { startMilepost: 10 },
      { endMilepost: 50 },
      { titleContains: 'Olympia' },
    ]) {
      const withExtra = await runToolContract(searchCameras, { stateRoute: 'SR 101', ...extra });
      expect((withExtra.structuredContent as { notice: string }).notice).toBe(
        'No cameras on SR 101. The feed lists that number statewide as US 101 (15 cameras). Pass "US 101" (and broaden other filters if none match).',
      );
    }
  });
});

describe('searchCameras — page windows are reproducible across upstream row orders', () => {
  /**
   * The camera feed serves one 1,700-row set in more than one order, and a full walk takes
   * several fetches even at the largest page, so an unordered page window straddles the reorder.
   */
  const cameras = Array.from({ length: 12 }, (_, i) => ({
    cameraId: 5000 + i,
    title: `Cam ${pad(i)}`,
  }));

  const pageOf = async (arrival: typeof cameras, offset: number, limit: number) => {
    mockService.searchCameras.mockResolvedValue({ cameras: arrival });
    const result = await searchCameras.handler(
      searchCameras.input.parse({ offset, limit }),
      createMockContext({ errors: searchCameras.errors }),
    );
    return result.cameras.map((c) => c.cameraId);
  };

  it('orders by cameraId so the same offset selects the same cameras', async () => {
    const forward = await pageOf([...cameras], 4, 4);
    const reversed = await pageOf([...cameras].reverse(), 4, 4);
    expect(forward).toEqual([5004, 5005, 5006, 5007]);
    expect(reversed).toEqual(forward);
  });

  it('walks every camera exactly once when arrival order flips mid-walk', async () => {
    const seen: (number | undefined)[] = [];
    for (let offset = 0; offset < cameras.length; offset += 4) {
      const arrival = offset % 8 === 0 ? [...cameras] : [...cameras].reverse();
      seen.push(...(await pageOf(arrival, offset, 4)));
    }
    expect(seen).toEqual(cameras.map((c) => c.cameraId));
  });

  it('sorts a camera carrying no cameraId to the end rather than dropping it', async () => {
    mockService.searchCameras.mockResolvedValue({
      cameras: [{ title: 'No ID' }, ...cameras.slice(0, 2)],
    });
    const result = await searchCameras.handler(
      searchCameras.input.parse({}),
      createMockContext({ errors: searchCameras.errors }),
    );
    expect(result.cameras.map((c) => c.cameraId)).toEqual([5000, 5001, undefined]);
  });

  it('resolves cameras tied on cameraId from row content, not arrival position', async () => {
    const tied = ['A', 'B', 'C', 'D'].map((t) => ({ cameraId: 5100, title: `Tied ${t}` }));
    const rows = [{ cameraId: 5001, title: 'Before' }, ...tied];
    const titlesAt = async (arrival: typeof rows) => {
      mockService.searchCameras.mockResolvedValue({ cameras: arrival });
      const result = await searchCameras.handler(
        searchCameras.input.parse({ offset: 2, limit: 2 }),
        createMockContext({ errors: searchCameras.errors }),
      );
      return result.cameras.map((c) => c.title);
    };
    const forward = await titlesAt([...rows]);
    expect(forward).toHaveLength(2);
    expect(await titlesAt([...rows].reverse())).toEqual(forward);
  });
});

// ---------------------------------------------------------------------------
// format() parity — sparse, false, and empty shapes
//
// A field carried by structuredContent needs a representation in content[] whatever its value.
// Coordinates, image dimensions, and roadway detail are each independently optional upstream, so
// a guard requiring the whole group drops the members that did arrive.
// ---------------------------------------------------------------------------

describe('traffic format() parity — one-sided and partial values', () => {
  const render = formattedText;

  describe('getBorderWaits', () => {
    it('keeps a populated latitude when the longitude is absent', () => {
      const text = render(
        getBorderWaits.format!({
          crossings: [{ crossingName: 'I5', location: { description: 'I-5', latitude: 49.002 } }],
        }),
      );
      expect(text).toContain('**Coords:** 49.002, longitude not reported');
    });

    it('keeps a populated longitude when the latitude is absent', () => {
      const text = render(
        getBorderWaits.format!({
          crossings: [
            { crossingName: 'I5', location: { description: 'I-5', longitude: -122.755 } },
          ],
        }),
      );
      expect(text).toContain('**Coords:** latitude not reported, -122.755');
    });

    it('names the four routes and every lane class the feed returns', () => {
      // The feed returns eleven lanes: I5 and I5Nexus; SR539, SR539Nexus, SR539Trucks; SR543,
      // SR543Nexus, SR543Trucks, SR543TrucksFast; SR9 and SR9Nexus. Pacific Highway is SR 543,
      // not I-5, and the truck lanes are not exclusive to it.
      const description = getBorderWaits.description ?? '';
      for (const route of ['I-5', 'SR 543', 'SR 539', 'SR 9', 'Pacific Highway']) {
        expect(description).toContain(route);
      }
      expect(description).toMatch(/SR 539 adds a truck lane/);
      expect(description).toMatch(/SR 543 adds truck and FAST truck lanes/);
      expect(description).toContain('eleven entries in crossings[], one per lane');
      expect(description).not.toMatch(/no current data is omitted/);
      expect(description).toMatch(/northbound.*Canada.*not US-bound/i);
      const crossing = getBorderWaits.output.shape.crossings.element.shape;
      expect(crossing.waitTimeInMinutes.description).toMatch(/northbound.*Canada.*not US-bound/i);
      expect(crossing.location.unwrap().shape.milePost.description).toMatch(
        /placeholder.*omitted/i,
      );
    });
  });

  describe('getMountainPasses', () => {
    it('keeps a populated latitude when the longitude is absent', () => {
      const text = render(
        getMountainPasses.format!({
          passes: [{ mountainPassId: 1, mountainPassName: 'Snoqualmie Pass', latitude: 47.4273 }],
        }),
      );
      expect(text).toContain('**Coords:** 47.4273, longitude not reported');
    });

    it('renders a pass with no ID or name under a generic heading, keeping its other fields', () => {
      const text = render(
        getMountainPasses.format!({
          passes: [{ roadCondition: 'Bare and dry', weatherCondition: 'Clear' }],
        }),
      );
      expect(text).toContain('### Mountain pass\n');
      expect(text).toContain('**Road:** Bare and dry');
      expect(text).toContain('**Weather:** Clear');
      expect(text).not.toContain('**ID:**');
      expect(text).not.toContain('undefined');
    });

    it('headings a pass with an ID but no name by the generic label, keeping the ID line', () => {
      const text = render(getMountainPasses.format!({ passes: [{ mountainPassId: 7 }] }));
      expect(text).toContain('### Mountain pass\n');
      expect(text).toContain('**ID:** 7');
    });
  });

  describe('getTollRates', () => {
    it('renders an Interstate route as I-, not a blanket SR prefix', () => {
      const text = render(getTollRates.format!({ rates: [{ tripName: 't', stateRoute: '405' }] }));
      expect(text).toContain('**Route:** I-405');
      expect(text).not.toContain('SR 405');
    });

    it('strips the upstream zero padding from a state route', () => {
      const text = render(getTollRates.format!({ rates: [{ tripName: 't', stateRoute: '099' }] }));
      expect(text).toContain('**Route:** SR 99');
      expect(text).not.toContain('SR 099');
    });

    it('renders the other tolled facilities with their own designations', () => {
      const text = render(
        getTollRates.format!({
          rates: [
            { tripName: 'a', stateRoute: '167' },
            { tripName: 'b', stateRoute: '509' },
            { tripName: 'c', stateRoute: '520' },
          ],
        }),
      );
      expect(text).toContain('**Route:** SR 167');
      expect(text).toContain('**Route:** SR 509');
      expect(text).toContain('**Route:** SR 520');
    });

    it('leads with the readable segment and keeps the opaque trip key as a field', () => {
      const text = render(
        getTollRates.format!({
          rates: [
            {
              tripName: '099tp03268',
              startLocationName: 'SB S Portal',
              endLocationName: 'NB S Portal',
            },
          ],
        }),
      );
      expect(text).toContain('### SB S Portal → NB S Portal');
      expect(text).not.toContain('### 099tp03268');
      expect(text).toContain('**Trip:** 099tp03268');
    });

    it('collapses a segment whose two ends carry the same name', () => {
      // The SR 509 rows report "SR 509 Toll" on both ends.
      const text = render(
        getTollRates.format!({
          rates: [
            {
              tripName: '509tp02093',
              startLocationName: 'SR 509 Toll',
              endLocationName: 'SR 509 Toll',
            },
          ],
        }),
      );
      expect(text).toContain('### SR 509 Toll\n');
      expect(text).not.toContain('SR 509 Toll → SR 509 Toll');
    });

    it('falls back to the trip key when neither end is named', () => {
      const text = render(getTollRates.format!({ rates: [{ tripName: '167tp02565' }] }));
      expect(text).toContain('### 167tp02565');
    });

    it('keeps one-sided start and end coordinates', () => {
      const text = render(
        getTollRates.format!({
          rates: [{ tripName: 't', startLatitude: 47.6266, endLongitude: -122.3387 }],
        }),
      );
      expect(text).toContain('**Start Coords:** 47.6266, longitude not reported');
      expect(text).toContain('**End Coords:** latitude not reported, -122.3387');
    });

    it('lists all five tolled facilities with common labels, dynamic-pricing caveats, and drops unserved routes (#72)', () => {
      expect(getTollRates.description).toContain('SR 99 (WSDOT Tunnel)');
      expect(getTollRates.description).toContain('SR 167 HOT Lanes');
      expect(getTollRates.description).toContain('I-405 Express Lanes');
      expect(getTollRates.description).toContain('SR 509');
      expect(getTollRates.description).toContain('SR 520 Bridge');
      expect(getTollRates.description).toMatch(/time-banded/i);
      expect(getTollRates.description).toMatch(/change dynamically with traffic/i);
      expect(getTollRates.description).not.toContain('I-90');
    });
  });

  describe('searchAlerts', () => {
    it('keeps one-sided start and end coordinates', () => {
      const text = render(
        searchAlerts.format!({
          alerts: [
            {
              alertId: 1,
              headlineDescription: 'Closure',
              startRoadwayLocation: { roadName: 'I-90', latitude: 47.5 },
              endRoadwayLocation: { roadName: 'I-90', longitude: -121.7 },
            },
          ],
        }),
      );
      expect(text).toContain('**Coords:** 47.5, longitude not reported');
      expect(text).toContain('**End Coords:** latitude not reported, -121.7');
    });
  });

  describe('searchCameras', () => {
    it('renders direction and milepost for a camera that reports no road name', () => {
      const text = render(
        searchCameras.format!({
          cameras: [{ cameraId: 1, title: 'Cam', direction: 'EB', milePost: 52 }],
        }),
      );
      expect(text).toContain('**Location:** EB MP 52');
    });

    it('renders a width reported without a height, and the reverse', () => {
      const wide = render(
        searchCameras.format!({ cameras: [{ cameraId: 1, title: 'Cam', imageWidth: 320 }] }),
      );
      expect(wide).toContain('**Size:** 320px wide (height not reported)');

      const tall = render(
        searchCameras.format!({ cameras: [{ cameraId: 2, title: 'Cam', imageHeight: 240 }] }),
      );
      expect(tall).toContain('**Size:** 240px tall (width not reported)');
    });

    it('keeps a populated latitude when the longitude is absent', () => {
      const text = render(
        searchCameras.format!({ cameras: [{ cameraId: 1, title: 'Cam', latitude: 47.4 }] }),
      );
      expect(text).toContain('**Coords:** 47.4, longitude not reported');
    });

    it('appends the title milepost to the Location line, MP 0 included', () => {
      const location = (camera: Record<string, unknown>) =>
        render(searchCameras.format!({ cameras: [{ cameraId: 1, title: 'Cam', ...camera }] }))
          .split('\n')
          .find((line) => line.startsWith('**Location:**'));
      expect(
        location({ roadName: 'US 97', direction: 'E', milePost: 200, titleMilePost: 119.5 }),
      ).toBe('**Location:** US 97 E MP 200 (title MP 119.5)');
      expect(location({ roadName: 'I-5', titleMilePost: 133.7 })).toBe(
        '**Location:** I-5 (title MP 133.7)',
      );
      expect(location({ titleMilePost: 0 })).toBe('**Location:** (title MP 0)');
      expect(location({ roadName: 'I-90', milePost: 52 })).toBe('**Location:** I-90 MP 52');
    });

    it('renders the owner after the image, linked when the feed gives its URL', () => {
      const lines = (camera: Record<string, unknown>) =>
        render(
          searchCameras.format!({ cameras: [{ cameraId: 1, title: 'Cam', ...camera }] }),
        ).split('\n');
      const linked = lines({
        imageUrl: 'https://www.seattle.gov/trafficcams/images/Fauntleroy_SW_Cloverdale_NS.jpg',
        owner: 'City of Seattle',
        ownerUrl: 'http://web6.seattle.gov/travelers/',
      });
      const image = linked.findIndex((line) => line.startsWith('**Image:**'));
      expect(image).toBeGreaterThan(-1);
      expect(linked[image + 1]).toBe(
        '**Owner:** [City of Seattle](<http://web6.seattle.gov/travelers/>)',
      );

      expect(lines({ owner: 'WSDOT' })).toContain('**Owner:** WSDOT');
      expect(lines({ ownerUrl: 'https://example.org/cams' })).toContain(
        '**Owner URL:** [https://example.org/cams](<https://example.org/cams>)',
      );
      expect(lines({ imageUrl: 'https://images.wsdot.wa.gov/nw/x.jpg' }).join('\n')).not.toContain(
        'Owner',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Wire-level filter contract — runToolContract runs the real handler, output parse, enrichment,
// and error envelope, so these assert what a client actually receives.
// ---------------------------------------------------------------------------

/** Rows in the toll feed's own order, one or more per tolled facility. */
const tollFeed = [
  {
    tripName: '099tp03268',
    stateRoute: '099',
    travelDirection: 'S',
    startMilepost: 33,
    endMilepost: 30,
    tollRateInDollars: 1.25,
    startLocationName: 'SB S Portal',
    endLocationName: 'NB S Portal',
  },
  {
    tripName: '099tp03060',
    stateRoute: '099',
    travelDirection: 'S',
    startMilepost: 30,
    endMilepost: 33,
    tollRateInDollars: 1.25,
    startLocationName: 'NB S Portal',
    endLocationName: 'SB S Portal',
  },
  {
    tripName: '405tp01351',
    stateRoute: '405',
    travelDirection: 'N',
    startMilepost: 1.35,
    endMilepost: 3.5,
    tollRateInDollars: 0.75,
    startLocationName: 'SR 167',
    endLocationName: 'NE 4th',
  },
  {
    tripName: '167tp02565',
    stateRoute: '167',
    travelDirection: 'S',
    startMilepost: 25.6,
    endMilepost: 18.4,
    tollRateInDollars: 1,
    startLocationName: 'S 180th',
    endLocationName: 'SR 18',
  },
  {
    tripName: '509tp02093',
    stateRoute: '509',
    travelDirection: 'S',
    startMilepost: 20.92,
    endMilepost: 20.5,
    tollRateInDollars: 1.3,
    startLocationName: 'SR 509 Toll',
    endLocationName: 'SR 509 Toll',
  },
  {
    tripName: '405tp02718',
    stateRoute: '405',
    travelDirection: 'S',
    startMilepost: 27.18,
    endMilepost: 23,
    tollRateInDollars: 2.5,
    startLocationName: 'SR 527',
    endLocationName: 'NE 160th',
  },
  {
    tripName: '520tp00422',
    stateRoute: '520',
    travelDirection: 'E',
    startMilepost: 4.2,
    endMilepost: 1.6,
    tollRateInDollars: 3.4,
    startLocationName: 'WB 78th Ave',
    endLocationName: 'EB 78th Ave',
  },
  {
    tripName: '520tp00421',
    stateRoute: '520',
    travelDirection: 'E',
    startMilepost: 1.6,
    endMilepost: 4.2,
    tollRateInDollars: 3.4,
    startLocationName: 'EB 78th Ave',
    endLocationName: 'WB 78th Ave',
  },
];

/**
 * The I-90 MP 50–55 window as the live camera feed serves it — six cameras, two of them titled
 * for Snoqualmie — plus cameras elsewhere so a filter has something to exclude. Arrival order is
 * deliberately not cameraId order.
 */
const snoqualmieWindow = [
  {
    cameraId: 1100,
    title: 'I-90 at MP 52: Snoqualmie Summit',
    roadName: 'I-90',
    milePost: 52,
    region: 'SC',
  },
  {
    cameraId: 1099,
    title: 'I-90 at MP 51.3: Franklin Falls',
    roadName: 'I-90',
    milePost: 51.3,
    region: 'SC',
  },
  {
    cameraId: 9428,
    title: 'I-90 at MP 53.4: East Snoqualmie Summit',
    roadName: 'I-90',
    milePost: 53.4,
    region: 'SC',
  },
  {
    cameraId: 1102,
    title: 'I-90 at MP 55.1: Hyak',
    roadName: 'I-90',
    milePost: 55.1,
    region: 'SC',
  },
  {
    cameraId: 10296,
    title: 'I-90 at MP 54.5: Hyak Hill',
    roadName: 'I-90',
    milePost: 54.5,
    region: 'SC',
  },
  { cameraId: 10070, title: 'I-90 at MP 55.2: ', roadName: 'I-90', milePost: 55.2, region: 'SC' },
];
const elsewhereCameras = [
  { cameraId: 3059, title: 'I-205 at Stafford Rd.', roadName: 'I-205', milePost: 3, region: 'OS' },
  { cameraId: 9818, title: 'Anacortes Airport Fuel Pump', roadName: 'Airports', region: 'WA' },
  {
    cameraId: 1500,
    title: 'SR 18 at MP 1: Snoqualmie Parkway',
    roadName: 'SR 18',
    milePost: 1,
    region: 'NW',
  },
];

const alertFeed = [
  {
    alertId: 702,
    headlineDescription: 'Right lane closed on I-90 EB',
    region: 'South Central',
    startRoadwayLocation: { roadName: '090', direction: 'E', milePost: 52 },
    endRoadwayLocation: { roadName: '090', direction: 'E', milePost: 54 },
  },
  {
    alertId: 701,
    headlineDescription: 'Collision on I-5 NB',
    region: 'Northwest',
    startRoadwayLocation: { roadName: '005', direction: 'N', milePost: 165 },
  },
];

describe('unfiltered calls — pinned wire output', () => {
  it('wsdot_get_toll_rates preserves feed rows and labels endpoints and direction codes', async () => {
    mockService.getTollRates.mockResolvedValue({ rates: tollFeed, tripRates: { kind: 'read' } });
    const result = await runToolContract(getTollRates, {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchInlineSnapshot(`
      {
        "hasMore": false,
        "nextOffset": null,
        "notice": "Showing toll rates 1–8 of 8. On SR 99 and SR 520, toll rates apply in both directions.",
        "rates": [
          {
            "endLocationName": "NB S Portal",
            "endMilepost": 30,
            "startLocationName": "SB S Portal",
            "startMilepost": 33,
            "stateRoute": "099",
            "tollRateInDollars": 1.25,
            "travelDirection": "S",
            "tripName": "099tp03268",
          },
          {
            "endLocationName": "SB S Portal",
            "endMilepost": 33,
            "startLocationName": "NB S Portal",
            "startMilepost": 30,
            "stateRoute": "099",
            "tollRateInDollars": 1.25,
            "travelDirection": "S",
            "tripName": "099tp03060",
          },
          {
            "endLocationName": "NE 4th",
            "endMilepost": 3.5,
            "startLocationName": "SR 167",
            "startMilepost": 1.35,
            "stateRoute": "405",
            "tollRateInDollars": 0.75,
            "travelDirection": "N",
            "tripName": "405tp01351",
          },
          {
            "endLocationName": "SR 18",
            "endMilepost": 18.4,
            "startLocationName": "S 180th",
            "startMilepost": 25.6,
            "stateRoute": "167",
            "tollRateInDollars": 1,
            "travelDirection": "S",
            "tripName": "167tp02565",
          },
          {
            "endLocationName": "SR 509 Toll",
            "endMilepost": 20.5,
            "startLocationName": "SR 509 Toll",
            "startMilepost": 20.92,
            "stateRoute": "509",
            "tollRateInDollars": 1.3,
            "travelDirection": "S",
            "tripName": "509tp02093",
          },
          {
            "endLocationName": "NE 160th",
            "endMilepost": 23,
            "startLocationName": "SR 527",
            "startMilepost": 27.18,
            "stateRoute": "405",
            "tollRateInDollars": 2.5,
            "travelDirection": "S",
            "tripName": "405tp02718",
          },
          {
            "endLocationName": "EB 78th Ave",
            "endMilepost": 1.6,
            "startLocationName": "WB 78th Ave",
            "startMilepost": 4.2,
            "stateRoute": "520",
            "tollRateInDollars": 3.4,
            "travelDirection": "E",
            "tripName": "520tp00422",
          },
          {
            "endLocationName": "WB 78th Ave",
            "endMilepost": 4.2,
            "startLocationName": "EB 78th Ave",
            "startMilepost": 1.6,
            "stateRoute": "520",
            "tollRateInDollars": 3.4,
            "travelDirection": "E",
            "tripName": "520tp00421",
          },
        ],
        "totalCount": 8,
      }
    `);
    expect(wireText(result)).toMatchInlineSnapshot(`
      "### SB S Portal ↔ NB S Portal
      **Trip:** 099tp03268
      **Route:** SR 99
      **Feed Direction Code:** S
      **Feed Start:** SB S Portal
      **Feed End:** NB S Portal
      **Start MP:** 33
      **End MP:** 30
      **Rate:** $1.25

      ### NB S Portal ↔ SB S Portal
      **Trip:** 099tp03060
      **Route:** SR 99
      **Feed Direction Code:** S
      **Feed Start:** NB S Portal
      **Feed End:** SB S Portal
      **Start MP:** 30
      **End MP:** 33
      **Rate:** $1.25

      ### SR 167 → NE 4th
      **Trip:** 405tp01351
      **Route:** I-405
      **Direction:** N
      **From:** SR 167
      **To:** NE 4th
      **Start MP:** 1.35
      **End MP:** 3.5
      **Rate:** $0.75

      ### S 180th → SR 18
      **Trip:** 167tp02565
      **Route:** SR 167
      **Direction:** S
      **From:** S 180th
      **To:** SR 18
      **Start MP:** 25.6
      **End MP:** 18.4
      **Rate:** $1.00

      ### SR 509 Toll
      **Trip:** 509tp02093
      **Route:** SR 509
      **Feed Direction Code:** S
      **Feed Start:** SR 509 Toll
      **Feed End:** SR 509 Toll
      **Start MP:** 20.92
      **End MP:** 20.5
      **Rate:** $1.30

      ### SR 527 → NE 160th
      **Trip:** 405tp02718
      **Route:** I-405
      **Direction:** S
      **From:** SR 527
      **To:** NE 160th
      **Start MP:** 27.18
      **End MP:** 23
      **Rate:** $2.50

      ### WB 78th Ave ↔ EB 78th Ave
      **Trip:** 520tp00422
      **Route:** SR 520
      **Feed Direction Code:** E
      **Feed Start:** WB 78th Ave
      **Feed End:** EB 78th Ave
      **Start MP:** 4.2
      **End MP:** 1.6
      **Rate:** $3.40

      ### EB 78th Ave ↔ WB 78th Ave
      **Trip:** 520tp00421
      **Route:** SR 520
      **Feed Direction Code:** E
      **Feed Start:** EB 78th Ave
      **Feed End:** WB 78th Ave
      **Start MP:** 1.6
      **End MP:** 4.2
      **Rate:** $3.40



      **totalCount:** 8
      **nextOffset:** null
      **hasMore:** false
      > Showing toll rates 1–8 of 8. On SR 99 and SR 520, toll rates apply in both directions."
    `);
  });

  it('wsdot_search_cameras serves every camera in cameraId order, rendered unchanged', async () => {
    mockService.searchCameras.mockResolvedValue({
      cameras: [...snoqualmieWindow, ...elsewhereCameras],
    });
    const result = await runToolContract(searchCameras, {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchInlineSnapshot(`
      {
        "appliedFilters": {},
        "cameras": [
          {
            "cameraId": 1099,
            "milePost": 51.3,
            "region": "SC",
            "roadName": "I-90",
            "title": "I-90 at MP 51.3: Franklin Falls",
          },
          {
            "cameraId": 1100,
            "milePost": 52,
            "region": "SC",
            "roadName": "I-90",
            "title": "I-90 at MP 52: Snoqualmie Summit",
          },
          {
            "cameraId": 1102,
            "milePost": 55.1,
            "region": "SC",
            "roadName": "I-90",
            "title": "I-90 at MP 55.1: Hyak",
          },
          {
            "cameraId": 1500,
            "milePost": 1,
            "region": "NW",
            "roadName": "SR 18",
            "title": "SR 18 at MP 1: Snoqualmie Parkway",
          },
          {
            "cameraId": 3059,
            "milePost": 3,
            "region": "OS",
            "roadName": "I-205",
            "title": "I-205 at Stafford Rd.",
          },
          {
            "cameraId": 9428,
            "milePost": 53.4,
            "region": "SC",
            "roadName": "I-90",
            "title": "I-90 at MP 53.4: East Snoqualmie Summit",
          },
          {
            "cameraId": 9818,
            "region": "WA",
            "roadName": "Airports",
            "title": "Anacortes Airport Fuel Pump",
          },
          {
            "cameraId": 10070,
            "milePost": 55.2,
            "region": "SC",
            "roadName": "I-90",
            "title": "I-90 at MP 55.2: ",
          },
          {
            "cameraId": 10296,
            "milePost": 54.5,
            "region": "SC",
            "roadName": "I-90",
            "title": "I-90 at MP 54.5: Hyak Hill",
          },
        ],
        "hasMore": false,
        "nextOffset": null,
        "notice": "Showing cameras 1–9 of 9. Camera images belong to the owner each camera lists, and to WSDOT when none is listed.",
        "totalCount": 9,
      }
    `);
    expect(wireText(result)).toMatchInlineSnapshot(`
      "### I-90 at MP 51.3: Franklin Falls
      **Location:** I-90 MP 51.3
      **Region:** SC
      **ID:** 1099

      ### I-90 at MP 52: Snoqualmie Summit
      **Location:** I-90 MP 52
      **Region:** SC
      **ID:** 1100

      ### I-90 at MP 55.1: Hyak
      **Location:** I-90 MP 55.1
      **Region:** SC
      **ID:** 1102

      ### SR 18 at MP 1: Snoqualmie Parkway
      **Location:** SR 18 MP 1
      **Region:** NW
      **ID:** 1500

      ### I-205 at Stafford Rd.
      **Location:** I-205 MP 3
      **Region:** OS
      **ID:** 3059

      ### I-90 at MP 53.4: East Snoqualmie Summit
      **Location:** I-90 MP 53.4
      **Region:** SC
      **ID:** 9428

      ### Anacortes Airport Fuel Pump
      **Location:** Airports
      **Region:** WA
      **ID:** 9818

      ### I-90 at MP 55.2:&#32;
      **Location:** I-90 MP 55.2
      **Region:** SC
      **ID:** 10070

      ### I-90 at MP 54.5: Hyak Hill
      **Location:** I-90 MP 54.5
      **Region:** SC
      **ID:** 10296



      **totalCount:** 9
      **Applied Filters:** none
      **nextOffset:** null
      **hasMore:** false
      > Showing cameras 1–9 of 9. Camera images belong to the owner each camera lists, and to WSDOT when none is listed."
    `);
  });

  it('wsdot_search_alerts serves every alert in alertId order, rendered unchanged', async () => {
    mockService.searchAlerts.mockResolvedValue({ alerts: alertFeed, feedCategories: [] });
    const result = await runToolContract(searchAlerts, {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchInlineSnapshot(`
      {
        "alerts": [
          {
            "alertId": 701,
            "headlineDescription": "Collision on I-5 NB",
            "region": "Northwest",
            "startRoadwayLocation": {
              "direction": "N",
              "milePost": 165,
              "roadName": "005",
            },
          },
          {
            "alertId": 702,
            "endRoadwayLocation": {
              "direction": "E",
              "milePost": 54,
              "roadName": "090",
            },
            "headlineDescription": "Right lane closed on I-90 EB",
            "region": "South Central",
            "startRoadwayLocation": {
              "direction": "E",
              "milePost": 52,
              "roadName": "090",
            },
          },
        ],
        "appliedFilters": {},
        "hasMore": false,
        "nextOffset": null,
        "notice": "Showing alerts 1–2 of 2.",
        "totalCount": 2,
      }
    `);
    expect(wireText(result)).toMatchInlineSnapshot(`
      "### Collision on I-5 NB #701
      **Region:** Northwest
      **Location:** 005 N MP 165

      ### Right lane closed on I-90 EB #702
      **Region:** South Central
      **Location:** 090 E MP 52
      **End Location:** 090 E MP 54



      **totalCount:** 2
      **Applied Filters:** none
      **nextOffset:** null
      **hasMore:** false
      > Showing alerts 1–2 of 2."
    `);
  });
});

/**
 * `format()` output byte for byte, for the multi-row shapes the wire tests above do not reach:
 * a corridor page, and an alert page with a multi-paragraph headline and extended description.
 * Each row renders as its own block, blocks are separated by one blank line, and the text ends
 * with a single newline.
 */
describe('format() — pinned multi-row layout', () => {
  it('wsdot_get_travel_times renders each corridor as its own block', () => {
    const text = formattedText(
      getTravelTimes.format!({
        corridors: [
          {
            travelTimeId: 1,
            name: 'I-5 NB: Northgate to Downtown',
            description: 'I-5 northbound',
            currentTimeInMinutes: 18,
            averageTimeInMinutes: 12,
            delayInMinutes: 6,
            distanceInMiles: 6.2,
            startPoint: { roadName: 'I-5', direction: 'N', milePost: 168 },
            endPoint: { roadName: 'I-5', direction: 'N', milePost: 174 },
            timeUpdated: '2023-11-14T22:13:20.000Z',
          },
          { averageTimeInMinutes: 10 },
          {
            name: 'SR 520 EB',
            currentTimeInMinutes: 8,
            averageTimeInMinutes: 10,
            delayInMinutes: -2,
          },
        ],
      }),
    );
    expect(text).toBe(
      [
        '### I-5 NB: Northgate to Downtown',
        'I-5 northbound',
        '**Current:** 18 min',
        '**Average:** 12 min',
        '**Delay:** +6 min (congested)',
        '**Distance:** 6.2 mi',
        '**From:** I-5 N MP 168',
        '**To:** I-5 N MP 174',
        '**Updated:** 2023-11-14T22:13:20.000Z',
        '**ID:** 1',
        '',
        '### Corridor',
        '**Current:** Not available — WSDOT reports no measurement for this corridor',
        '**Average:** 10 min',
        '',
        '### SR 520 EB',
        '**Current:** 8 min',
        '**Average:** 10 min',
        '**Delay:** -2 min',
        '',
      ].join('\n'),
    );
  });

  it('wsdot_search_alerts keeps multi-line headline and description text inside its block', () => {
    const text = formattedText(
      searchAlerts.format!({
        alerts: [
          {
            alertId: 5,
            headlineDescription: 'Line one\nLine two',
            extendedDescription: 'Para A\n\nPara B',
            eventCategory: 'Closure',
            eventStatus: 'Active',
            priority: 'High',
            region: 'Northwest',
            county: 'King',
            startRoadwayLocation: {
              roadName: '090',
              direction: 'E',
              milePost: 52,
              latitude: 47.5,
              longitude: -121.7,
            },
            endRoadwayLocation: { roadName: '090', direction: 'E', milePost: 54, latitude: 47.6 },
            startTime: '2026-09-01T08:00:00.000Z',
            endTime: '2026-09-30T08:00:00.000Z',
            lastUpdatedTime: '2026-09-02T08:00:00.000Z',
          },
          { eventCategory: 'Incident' },
        ],
      }),
    );
    expect(text).toBe(
      [
        '### Line one #5',
        'Line two',
        '**Category:** Closure',
        '**Status:** Active',
        '**Priority:** High',
        '**Region:** Northwest',
        '**County:** King',
        '**Location:** 090 E MP 52',
        '**Coords:** 47.5, -121.7',
        '**End Location:** 090 E MP 54',
        '**End Coords:** 47.6, longitude not reported',
        'Para A',
        '',
        'Para B',
        '**Start:** 2026-09-01T08:00:00.000Z',
        '**End:** 2026-09-30T08:00:00.000Z',
        '**Updated:** 2026-09-02T08:00:00.000Z',
        '',
        '### Alert',
        '**Category:** Incident',
        '',
      ].join('\n'),
    );
  });
});

describe('filter inputs the tools accept today', () => {
  it.each(['Northwest', 'northwest', ' Northwest ', 'NORTHWEST'])(
    'wsdot_search_alerts accepts region %j and echoes it trimmed',
    async (region) => {
      mockService.searchAlerts.mockResolvedValue({ alerts: [], feedCategories: [] });
      const result = await runToolContract(searchAlerts, { region });
      expect(result.isError).toBeFalsy();
      expect(mockService.searchAlerts).toHaveBeenCalledWith(
        { region: region.trim() },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({ appliedFilters: { region: region.trim() } });
    },
  );

  it.each(['NW', 'nw', ' Nw '])(
    'wsdot_search_cameras accepts region %j and echoes it trimmed',
    async (region) => {
      mockService.searchCameras.mockResolvedValue({ cameras: [] });
      const result = await runToolContract(searchCameras, { region });
      expect(result.isError).toBeFalsy();
      expect(mockService.searchCameras).toHaveBeenCalledWith(
        { region: region.trim() },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({ appliedFilters: { region: region.trim() } });
    },
  );

  describe.each(['', '   '])('blank value %j is treated as omitted', (blank) => {
    it('wsdot_search_alerts: region and stateRoute', async () => {
      mockService.searchAlerts.mockResolvedValue({ alerts: alertFeed, feedCategories: [] });
      const result = await runToolContract(searchAlerts, { region: blank, stateRoute: blank });
      expect(result.isError).toBeFalsy();
      expect(mockService.searchAlerts).toHaveBeenCalledWith({}, expect.anything());
      expect(result.structuredContent).toMatchObject({ appliedFilters: {}, totalCount: 2 });
      expect(wireText(result)).toContain('**Applied Filters:** none');
    });

    it('wsdot_search_cameras: region and stateRoute', async () => {
      mockService.searchCameras.mockResolvedValue({ cameras: snoqualmieWindow });
      const result = await runToolContract(searchCameras, { region: blank, stateRoute: blank });
      expect(result.isError).toBeFalsy();
      expect(mockService.searchCameras).toHaveBeenCalledWith({}, expect.anything());
      expect(result.structuredContent).toMatchObject({ appliedFilters: {}, totalCount: 6 });
      expect(wireText(result)).toContain('**Applied Filters:** none');
    });

    it('wsdot_get_travel_times: route', async () => {
      mockService.getTravelTimes.mockResolvedValue([{ travelTimeId: 1, name: 'Seattle-Everett' }]);
      const result = await runToolContract(getTravelTimes, { route: blank });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ totalCount: 1 });
      expect(result.structuredContent).not.toHaveProperty('routeFilter');
    });
  });

  describe.each([
    { tool: 'wsdot_search_alerts', run: (input: object) => runToolContract(searchAlerts, input) },
    { tool: 'wsdot_search_cameras', run: (input: object) => runToolContract(searchCameras, input) },
  ])('$tool milepost bounds', ({ run }) => {
    beforeEach(() => {
      mockService.searchAlerts.mockResolvedValue({ alerts: [], feedCategories: [] });
      mockService.searchCameras.mockResolvedValue({ cameras: [] });
    });

    it.each([
      { startMilepost: 10 },
      { endMilepost: 100 },
      { startMilepost: 52, endMilepost: 52 },
      { startMilepost: 10, endMilepost: 100 },
    ])('accepts %j and forwards it', async (bounds) => {
      const result = await run(bounds);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ appliedFilters: bounds });
    });
  });
});

// ---------------------------------------------------------------------------
// Region vocabulary and milepost order are checked before any upstream call
// ---------------------------------------------------------------------------

describe('region values outside the tool vocabulary fail with invalid_region', () => {
  const ALERT_REGIONS = [
    'Eastern',
    'North Central',
    'Northwest',
    'Olympic',
    'South Central',
    'Southwest',
  ];
  const CAMERA_REGIONS = ['ER', 'NC', 'NW', 'OL', 'OS', 'SC', 'SW', 'WA'];

  it.each(['NW', 'nw', 'East', 'Puget Sound'])(
    'wsdot_search_alerts rejects region %j and lists the region names it takes',
    async (region) => {
      mockService.searchAlerts.mockResolvedValue({ alerts: alertFeed, feedCategories: [] });
      const result = await runToolContract(searchAlerts, { region });
      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data?.reason).toBe('invalid_region');
      expect(error.message).toContain('region');
      expect(error.message).toContain(`"${region}"`);
      const hint = error.data?.recovery?.hint ?? '';
      for (const name of ALERT_REGIONS) expect(hint).toContain(name);
      expect(wireText(result)).toContain(hint);
      expect(mockService.searchAlerts).not.toHaveBeenCalled();
    },
  );

  it.each(['East', 'Northwest', 'northwest', 'XX'])(
    'wsdot_search_cameras rejects region %j and lists the region codes it takes',
    async (region) => {
      mockService.searchCameras.mockResolvedValue({ cameras: snoqualmieWindow });
      const result = await runToolContract(searchCameras, { region });
      const error = wireError(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data?.reason).toBe('invalid_region');
      expect(error.message).toContain('region');
      expect(error.message).toContain(`"${region}"`);
      const hint = error.data?.recovery?.hint ?? '';
      for (const code of CAMERA_REGIONS) expect(hint).toContain(code);
      expect(hint).not.toContain('Northwest');
      expect(wireText(result)).toContain(hint);
      expect(mockService.searchCameras).not.toHaveBeenCalled();
    },
  );

  it('declares invalid_region on both search tools with the ValidationError code', () => {
    for (const t of [searchAlerts, searchCameras]) {
      const entry = t.errors?.find((e) => e.reason === 'invalid_region');
      expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
    }
  });
});

describe('a reversed milepost range fails with invalid_milepost_range', () => {
  it.each([
    { name: 'wsdot_search_alerts', run: (input: object) => runToolContract(searchAlerts, input) },
    { name: 'wsdot_search_cameras', run: (input: object) => runToolContract(searchCameras, input) },
  ])('$name rejects startMilepost 100 with endMilepost 10', async ({ run }) => {
    mockService.searchAlerts.mockResolvedValue({ alerts: alertFeed, feedCategories: [] });
    mockService.searchCameras.mockResolvedValue({ cameras: snoqualmieWindow });
    const result = await run({ startMilepost: 100, endMilepost: 10 });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('invalid_milepost_range');
    expect(error.message).toContain('startMilepost');
    expect(error.message).toContain('endMilepost');
    const hint = error.data?.recovery?.hint ?? '';
    expect(hint).toContain('startMilepost');
    expect(wireText(result)).toContain(hint);
    expect(mockService.searchAlerts).not.toHaveBeenCalled();
    expect(mockService.searchCameras).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// wsdot_get_toll_rates — stateRoute filter
// ---------------------------------------------------------------------------

describe('wsdot_get_toll_rates stateRoute filter', () => {
  const tripsOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { rates: { tripName?: string }[] }).rates.map((r) => r.tripName);

  beforeEach(() =>
    mockService.getTollRates.mockResolvedValue({ rates: tollFeed, tripRates: { kind: 'read' } }),
  );

  it.each(['SR 520', '520', '0520', 'sr520', 'SR-520', ' SR 520 '])(
    '%j returns exactly the SR 520 rows',
    async (stateRoute) => {
      const result = await runToolContract(getTollRates, { stateRoute });
      expect(result.isError).toBeFalsy();
      expect(tripsOf(result)).toEqual(['520tp00422', '520tp00421']);
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        hasMore: false,
        nextOffset: null,
        appliedFilters: { stateRoute: stateRoute.trim() },
      });
    },
  );

  it.each(['I-405', '405', 'i-405', '0405'])(
    '%j returns exactly the I-405 rows',
    async (stateRoute) => {
      const result = await runToolContract(getTollRates, { stateRoute });
      expect(tripsOf(result)).toEqual(['405tp01351', '405tp02718']);
      expect(result.structuredContent).toMatchObject({ totalCount: 2 });
    },
  );

  it('matches on the posted designation, so SR 99 and 099 both reach the tunnel rows', async () => {
    for (const stateRoute of ['SR 99', '99', '099']) {
      const result = await runToolContract(getTollRates, { stateRoute });
      expect(tripsOf(result)).toEqual(['099tp03268', '099tp03060']);
    }
  });

  it.each(['SR 405', 'I-520', 'SR 2', 'US 2', 'I-90'])(
    '%j names a route with no tolled facility — an empty page naming the tolled routes',
    async (stateRoute) => {
      const result = await runToolContract(getTollRates, { stateRoute });
      expect(result.isError).toBeFalsy();
      expect(tripsOf(result)).toEqual([]);
      const sc = result.structuredContent as { notice: string };
      expect(result.structuredContent).toMatchObject({
        totalCount: 0,
        hasMore: false,
        nextOffset: null,
        appliedFilters: { stateRoute },
      });
      expect(sc.notice).toContain('SR 99, SR 167, I-405, SR 509, SR 520');
      const text = wireText(result);
      expect(text).toContain('No toll rate data available.');
      expect(text).toContain(sc.notice);
      expect(text).toContain(`**Applied Filters:**\n- **Route:** ${stateRoute}`);
    },
  );

  it('lists each tolled route once when the feed pads one route two ways', async () => {
    mockService.getTollRates.mockResolvedValue({
      rates: [
        { tripName: '099tp03268', stateRoute: '099' },
        { tripName: '99tp03060', stateRoute: '99' },
        { tripName: '520tp00422', stateRoute: '520' },
      ],
      tripRates: { kind: 'read' },
    });
    const result = await runToolContract(getTollRates, { stateRoute: 'SR 2' });
    const sc = result.structuredContent as { notice: string };
    expect(sc.notice).toContain('The feed carries tolls on SR 99, SR 520 —');
  });

  it.each(['', '   '])(
    'a blank stateRoute %j is treated as omitted — output identical to an unfiltered call',
    async (blank) => {
      const unfiltered = await runToolContract(getTollRates, {});
      const result = await runToolContract(getTollRates, { stateRoute: blank });
      expect(result.structuredContent).toEqual(unfiltered.structuredContent);
      expect(wireText(result)).toBe(wireText(unfiltered));
      expect(result.structuredContent).not.toHaveProperty('appliedFilters');
    },
  );

  it('renders the filtered page in content[] with the filter echoed in the trailer', async () => {
    const result = await runToolContract(getTollRates, {
      stateRoute: 'I-405',
      limit: 1,
      offset: 1,
    });
    expect(tripsOf(result)).toEqual(['405tp02718']);
    const text = wireText(result);
    expect(text.match(/^### /gm)?.length).toBe(1);
    expect(text).toContain('**Trip:** 405tp02718');
    expect(text).not.toContain('405tp01351');
    expect(text).toContain('**Applied Filters:**\n- **Route:** I-405');
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      hasMore: false,
      nextOffset: null,
    });
  });

  describe('paging walks the filtered set', () => {
    /** SR 167 and I-405 rows interleaved the way the live feed serves them. */
    const bigFeed = Array.from({ length: 100 }, (_, i) => ({
      tripName: `${i % 5 === 0 ? '405' : '167'}tp${pad(i)}`,
      stateRoute: i % 5 === 0 ? '405' : '167',
      startMilepost: i,
    }));
    const sr167 = bigFeed.filter((r) => r.stateRoute === '167').map((r) => r.startMilepost);

    beforeEach(() =>
      mockService.getTollRates.mockResolvedValue({ rates: bigFeed, tripRates: { kind: 'read' } }),
    );

    const page = async (input: object) => {
      const result = await runToolContract(getTollRates, { stateRoute: 'SR 167', ...input });
      const sc = result.structuredContent as {
        hasMore: boolean;
        nextOffset: number | null;
        notice: string;
        rates: { startMilepost?: number }[];
        totalCount: number;
      };
      return { sc, markers: sc.rates.map((r) => r.startMilepost) };
    };

    it('reports the matching count and continues within it on the default page', async () => {
      const { sc, markers } = await page({});
      expect(markers).toEqual(sr167.slice(0, 50));
      expect(sc.totalCount).toBe(80);
      expect(sc.hasMore).toBe(true);
      expect(sc.nextOffset).toBe(50);
      expect(sc.notice).toContain('of 80');
    });

    it('visits every matching row exactly once, in feed order', async () => {
      const seen: (number | undefined)[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const { sc, markers } = await page({ offset, limit: 7 });
        expect(sc.totalCount).toBe(80);
        seen.push(...markers);
        offset = sc.nextOffset;
      }
      expect(seen).toEqual(sr167);
    });

    it('reports an offset past the end of the matching set', async () => {
      const { sc, markers } = await page({ offset: 80 });
      expect(markers).toEqual([]);
      expect(sc.notice).toContain('Offset 80 is past the end of 80');
    });
  });

  it('handles multi-route toll filters, deduplicates repeated routes, and notes unmatched routes on partial matches (#78)', async () => {
    const partial = await runToolContract(getTollRates, { stateRoute: 'I-5, SR 520' });
    expect(tripsOf(partial)).toEqual(['520tp00422', '520tp00421']);
    expect((partial.structuredContent as { notice: string }).notice).toContain(
      'No tolled facility on I-5. The feed carries tolls on SR 99, SR 167, I-405, SR 509, SR 520.',
    );

    const dup = await runToolContract(getTollRates, { stateRoute: 'I-405, I-405' });
    expect(tripsOf(dup)).toEqual(['405tp01351', '405tp02718']);
    expect((dup.structuredContent as { notice: string }).notice).not.toContain(
      'No tolled facility',
    );
  });

  it('describes the input forms, the bare output value, and the fixed direction codes', () => {
    const inputDescription = getTollRates.input.shape.stateRoute.description ?? '';
    expect(inputDescription).toContain('"SR 520"');
    expect(inputDescription).toContain('"I-405"');
    const rate = getTollRates.output.shape.rates.element.shape;
    expect(rate.stateRoute.description).toContain('"099"');
    expect(rate.travelDirection.description).toMatch(/SR 99.*SR 509.*SR 520/);
    expect(rate.travelDirection.description).not.toMatch(
      /^Travel direction code for this toll segment/,
    );
  });
});

// ---------------------------------------------------------------------------
// wsdot_search_cameras — titleContains
// ---------------------------------------------------------------------------

describe('wsdot_search_cameras titleContains', () => {
  const idsOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { cameras: { cameraId?: number }[] }).cameras.map(
      (c) => c.cameraId,
    );

  beforeEach(() =>
    mockService.searchCameras.mockResolvedValue({
      cameras: [...snoqualmieWindow, ...elsewhereCameras],
    }),
  );

  it('returns the cameras whose titles contain the text, case-insensitively', async () => {
    const result = await runToolContract(searchCameras, { titleContains: 'snoqualmie' });
    expect(result.isError).toBeFalsy();
    expect(idsOf(result)).toEqual([1100, 1500, 9428]);
    expect(result.structuredContent).toMatchObject({
      totalCount: 3,
      appliedFilters: { titleContains: 'snoqualmie' },
    });
    // The filter runs on this side; the service is never asked to apply it.
    expect(mockService.searchCameras).toHaveBeenCalledWith({}, expect.anything());
  });

  it.each(['Snoqualmie Summit', 'Summit Snoqualmie', '  SUMMIT   snoqualmie '])(
    'requires every token of %j in any order',
    async (titleContains) => {
      const result = await runToolContract(searchCameras, { titleContains });
      expect(idsOf(result)).toEqual([1100, 9428]);
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        appliedFilters: { titleContains: titleContains.trim() },
      });
    },
  );

  it('composes with the route and milepost filters the service applied', async () => {
    mockService.searchCameras.mockResolvedValue({ cameras: snoqualmieWindow });
    const result = await runToolContract(searchCameras, {
      stateRoute: 'I-90',
      startMilepost: 50,
      endMilepost: 55,
      titleContains: 'Snoqualmie',
    });
    expect(mockService.searchCameras).toHaveBeenCalledWith(
      { stateRoute: 'I-90', startMilepost: 50, endMilepost: 55 },
      expect.anything(),
    );
    expect(idsOf(result)).toEqual([1100, 9428]);
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      appliedFilters: {
        stateRoute: 'I-90',
        startMilepost: 50,
        endMilepost: 55,
        titleContains: 'Snoqualmie',
      },
    });
  });

  it('excludes a camera with no title rather than throwing', async () => {
    mockService.searchCameras.mockResolvedValue({
      cameras: [{ cameraId: 1, roadName: 'I-90' }, ...snoqualmieWindow],
    });
    const result = await runToolContract(searchCameras, { titleContains: 'I-90' });
    expect(result.isError).toBeFalsy();
    expect(idsOf(result)).toEqual([1099, 1100, 1102, 9428, 10070, 10296]);
  });

  it('answers a title matching nothing with an empty page, a filtered notice, and the echo', async () => {
    const result = await runToolContract(searchCameras, { titleContains: 'Stevens Pass' });
    expect(idsOf(result)).toEqual([]);
    const sc = result.structuredContent as { notice: string };
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      hasMore: false,
      nextOffset: null,
      appliedFilters: { titleContains: 'Stevens Pass' },
    });
    expect(sc.notice).toContain('No cameras matched the applied filters');
    expect(sc.notice).toContain('titleContains');
    const text = wireText(result);
    expect(text).toContain('No cameras found');
    expect(text).toContain('**Applied Filters:**\n- **Title contains:** Stevens Pass');
    expect(text).toContain(sc.notice);
  });

  it.each(['', '   '])(
    'a blank titleContains %j is treated as omitted — output identical to an unfiltered call',
    async (blank) => {
      const unfiltered = await runToolContract(searchCameras, {});
      const result = await runToolContract(searchCameras, { titleContains: blank });
      expect(result.structuredContent).toEqual(unfiltered.structuredContent);
      expect(wireText(result)).toBe(wireText(unfiltered));
    },
  );

  describe('paging walks the filtered set', () => {
    const cameras = Array.from({ length: 100 }, (_, i) => ({
      cameraId: 2000 + i,
      title: i % 5 === 0 ? `SR 18 at MP ${i}: Echo Lake` : `I-90 at MP ${i}: Hyak ${pad(i)}`,
      roadName: i % 5 === 0 ? 'SR 18' : 'I-90',
    }));
    const hyak = cameras.filter((c) => c.title.includes('Hyak')).map((c) => c.cameraId);

    beforeEach(() =>
      mockService.searchCameras.mockResolvedValue({ cameras: [...cameras].reverse() }),
    );

    it('reports the matching count on the default page and continues within it', async () => {
      const result = await runToolContract(searchCameras, { titleContains: 'hyak' });
      expect(idsOf(result)).toEqual(hyak.slice(0, 50));
      expect(result.structuredContent).toMatchObject({
        totalCount: 80,
        hasMore: true,
        nextOffset: 50,
      });
    });

    it('visits every matching camera exactly once', async () => {
      const seen: (number | undefined)[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const result: Awaited<ReturnType<typeof runToolContract>> = await runToolContract(
          searchCameras,
          { titleContains: 'hyak', offset, limit: 9 },
        );
        seen.push(...idsOf(result));
        offset = (result.structuredContent as { nextOffset: number | null }).nextOffset;
      }
      expect(seen).toEqual(hyak);
    });

    it('reports an offset past the end of the matching set', async () => {
      const result = await runToolContract(searchCameras, { titleContains: 'hyak', offset: 85 });
      expect(idsOf(result)).toEqual([]);
      expect((result.structuredContent as { notice: string }).notice).toContain(
        'Offset 85 is past the end of 80 matching cameras',
      );
    });

    it('renders exactly the filtered page in content[]', async () => {
      const result = await runToolContract(searchCameras, {
        titleContains: 'hyak',
        offset: 3,
        limit: 2,
      });
      const ids = idsOf(result);
      expect(ids).toEqual(hyak.slice(3, 5));
      const text = wireText(result);
      expect(text.match(/^### /gm)?.length).toBe(2);
      for (const id of ids) expect(text).toContain(`**ID:** ${id}`);
      expect(text).toContain('- **Title contains:** hyak');
    });
  });

  it('folds Unicode dashes in titleContains and camera titles while preserving original strings (#80)', async () => {
    mockService.searchCameras.mockResolvedValue({
      cameras: [
        {
          cameraId: 9840,
          title: 'Ed Carlson Memorial \u2013 S Lewis County Airport',
          roadName: 'Airports',
        },
        { cameraId: 1001, title: 'I-5 at MP 167: Mercer St', roadName: 'I-5' },
      ],
    });
    const lewis = await runToolContract(searchCameras, { titleContains: 'Memorial - S Lewis' });
    expect(idsOf(lewis)).toEqual([9840]);
    expect(lewis.structuredContent).toMatchObject({
      cameras: [{ title: 'Ed Carlson Memorial \u2013 S Lewis County Airport' }],
      appliedFilters: { titleContains: 'Memorial - S Lewis' },
    });

    const mercer = await runToolContract(searchCameras, { titleContains: 'I\u20115 Mercer' });
    expect(idsOf(mercer)).toEqual([1001]);
    expect(mercer.structuredContent).toMatchObject({
      appliedFilters: { titleContains: 'I\u20115 Mercer' },
    });
  });

  it('describes the title match and steers route filtering to stateRoute', () => {
    const description = searchCameras.input.shape.titleContains.description ?? '';
    expect(description).toContain('Snoqualmie');
    expect(description).toContain('stateRoute');
  });
});

describe('camera region descriptions name what the codes hold', () => {
  it('distinguishes the accepted OS code from current coverage and describes WA', () => {
    const description = searchCameras.input.shape.region.description ?? '';
    expect(description).not.toContain('Olympic South');
    expect(description).not.toContain('statewide');
    expect(description).toContain('OS is accepted and currently has no cameras in the feed.');
    expect(description).toMatch(/WA \([^)]*airport[^)]*ferr/i);
  });
});

describe('camera descriptions credit the listed owner and name both mileposts', () => {
  const camera = () => searchCameras.output.shape.cameras.element.shape;

  it('no description or notice text says every camera image is WSDOT copyright', () => {
    const texts = [
      searchCameras.description,
      searchCameras.output.shape.cameras.description,
      camera().imageUrl.description,
      camera().owner.description,
      camera().ownerUrl.description,
      searchCameras.enrichment?.notice.description,
    ];
    for (const text of texts) {
      expect(text).toBeDefined();
      expect(text).not.toMatch(/copyright WSDOT|WSDOT copyright|images are copyright/i);
    }
    expect(camera().imageUrl.description).not.toMatch(/WSDOT-hosted|JPEG/);
    expect(searchCameras.description).toContain('to WSDOT when none is listed');
  });

  it('the milepost fields and bounds say both values are matched and can differ', () => {
    const milePost = camera().milePost.description ?? '';
    const titleMilePost = camera().titleMilePost.description ?? '';
    const start = searchCameras.input.shape.startMilepost.description ?? '';
    const end = searchCameras.input.shape.endMilepost.description ?? '';
    expect(milePost).toContain('titleMilePost');
    expect(titleMilePost).toContain('milePost');
    for (const text of [milePost, titleMilePost, start, end]) expect(text).toMatch(/differ/);
    for (const text of [start, end]) {
      expect(text).toContain('milePost');
      expect(text).toContain('titleMilePost');
    }
    expect(milePost).toContain('Absent for airport cameras');
    expect(start).toContain('unless it is an airport camera');
    expect(end).toContain('Airport cameras are excluded');
  });
});
