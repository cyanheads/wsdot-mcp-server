/**
 * @fileoverview Tests for WSF ferry tools: terminals, routes, schedule, vessel locations,
 * terminal space, and ferry alerts.
 * @module tests/tools/ferry-tools.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  type ErrorContract,
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// --- Mocks (hoisted so vi.mock factory runs before imports) ---

const mockService = {
  getTerminals: vi.fn(),
  getRoutes: vi.fn(),
  getSchedule: vi.fn(),
  getVesselLocations: vi.fn(),
  getTerminalSailingSpace: vi.fn(),
  getAlerts: vi.fn(),
  hasRoutes: vi.fn(),
};

const mockToFerryDate = vi.fn((isoDate: string) => isoDate.trim().slice(0, 10));

vi.mock('@/services/ferry/ferry-service.js', () => ({
  getFerryApiService: () => mockService,
  FerryApiService: {
    toFerryDate: (isoDate: string) => mockToFerryDate(isoDate),
    todayFerryDate: () => '2026-05-23',
  },
}));

// --- Import tools after mocks are set up ---

import { getFerryAlerts } from '@/mcp-server/tools/definitions/get-ferry-alerts.tool.js';
import { getFerryRoutes } from '@/mcp-server/tools/definitions/get-ferry-routes.tool.js';
import { getFerrySchedule } from '@/mcp-server/tools/definitions/get-ferry-schedule.tool.js';
import { getFerryTerminals } from '@/mcp-server/tools/definitions/get-ferry-terminals.tool.js';
import { getTerminalSpace } from '@/mcp-server/tools/definitions/get-terminal-space.tool.js';
import { getVesselLocations } from '@/mcp-server/tools/definitions/get-vessel-locations.tool.js';
import { formattedText, markdownText, nth, rejection, wireError } from '../helpers/assertions.js';
import { describePaginationContract } from '../helpers/pagination.js';

beforeEach(() => {
  vi.clearAllMocks();
  // Restore default (valid) implementation before each test
  mockToFerryDate.mockImplementation((isoDate: string) => isoDate.trim().slice(0, 10));
  // A date with routes unless a test says otherwise — the schedule tool asks only when WSF
  // rejects a pair, to tell a bad pair from a date with no sailings loaded.
  mockService.hasRoutes.mockResolvedValue(true);
});

// ---------------------------------------------------------------------------
// Upstream failure contract — shared by every ferry tool
// ---------------------------------------------------------------------------

describe('ferry tools — upstream failure contract', () => {
  const ferryTools = [
    getFerryAlerts,
    getFerryRoutes,
    getFerrySchedule,
    getFerryTerminals,
    getTerminalSpace,
    getVesselLocations,
  ];

  for (const t of ferryTools) {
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

  it('surfaces retry_deadline_exceeded with its recovery hint on single-request ferry tools', async () => {
    mockService.getTerminals.mockImplementation(() => {
      throw timeout('WSF Ferry API request exceeded its 50000ms retry deadline after 3 attempts.', {
        reason: 'retry_deadline_exceeded',
        deadlineMs: 50_000,
      });
    });
    const error = wireError(await runToolContract(getFerryTerminals, {}));
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({
      reason: 'retry_deadline_exceeded',
      retryable: true,
      recovery: { hint: expect.stringContaining('Retry in 30 seconds') },
    });
  });

  it('surfaces api_unavailable with its recovery hint when the service reports an outage', async () => {
    // Mirrors what FerryApiService.fetchJson throws for a non-2xx: the reason only. The hint
    // comes from the tool's errors[] entry on the way out.
    mockService.getTerminals.mockImplementation(() => {
      throw serviceUnavailable('WSF Ferry API returned HTTP 503.', {
        status: 503,
        reason: 'api_unavailable',
      });
    });
    const error = wireError(await runToolContract(getFerryTerminals, {}));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      reason: 'api_unavailable',
      recovery: { hint: expect.stringContaining('Retry in 30 seconds') },
    });
  });

  it('surfaces invalid_access_code with a configuration-repair recovery hint', async () => {
    mockService.getTerminals.mockImplementation(() => {
      throw configurationError(
        'WSF Ferry API rejected the request with HTTP 400 — WSDOT_ACCESS_CODE is missing, invalid, or not registered.',
        { status: 400, reason: 'invalid_access_code' },
      );
    });
    const error = wireError(await runToolContract(getFerryTerminals, {}));
    expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(error.data).toMatchObject({
      reason: 'invalid_access_code',
      recovery: { hint: expect.stringContaining('WSDOT_ACCESS_CODE') },
    });
  });
});

// ---------------------------------------------------------------------------
// getFerryTerminals
// ---------------------------------------------------------------------------

describe('getFerryTerminals', () => {
  const terminalFixture = {
    terminalId: 3,
    terminalName: 'Bainbridge Island',
    terminalAbbrev: 'BI',
    latitude: 47.6237,
    longitude: -122.5112,
  };

  it('returns terminals from the service', async () => {
    mockService.getTerminals.mockResolvedValue([terminalFixture]);
    const ctx = createMockContext({ errors: getFerryTerminals.errors });
    const input = getFerryTerminals.input.parse({});
    const result = await getFerryTerminals.handler(input, ctx);
    expect(result.terminals).toHaveLength(1);
    expect(nth(result.terminals).terminalId).toBe(3);
    expect(nth(result.terminals).terminalName).toBe('Bainbridge Island');
  });

  it('enriches with totalCount', async () => {
    mockService.getTerminals.mockResolvedValue([terminalFixture]);
    const ctx = createMockContext({ errors: getFerryTerminals.errors });
    const input = getFerryTerminals.input.parse({});
    await getFerryTerminals.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.notice).toBeUndefined();
  });

  it('enriches notice when no terminals returned', async () => {
    mockService.getTerminals.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getFerryTerminals.errors });
    const input = getFerryTerminals.input.parse({});
    await getFerryTerminals.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('returns empty terminals list', async () => {
    mockService.getTerminals.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getFerryTerminals.errors });
    const input = getFerryTerminals.input.parse({});
    const result = await getFerryTerminals.handler(input, ctx);
    expect(result.terminals).toHaveLength(0);
  });

  it('formats terminals with ID and name', () => {
    const output = { terminals: [terminalFixture] };
    const blocks = getFerryTerminals.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Bainbridge Island');
    expect(text).toContain('BI');
    expect(text).toContain('3'); // terminalId
    expect(text).toContain('47.6237');
    expect(text).toContain('-122.5112');
  });

  it('handles sparse terminal (no optional fields)', () => {
    const sparse = { terminalId: 7, terminalName: 'Seattle' };
    const output = { terminals: [sparse] };
    const blocks = getFerryTerminals.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Seattle');
    expect(text).toContain('7');
  });
});

// ---------------------------------------------------------------------------
// getFerryRoutes
// ---------------------------------------------------------------------------

describe('getFerryRoutes', () => {
  const routeFixture = {
    routeId: 1,
    routeAbbrev: 'SEA-BI',
    description: 'Seattle/Bainbridge Island',
  };

  it('returns routes for today when no date provided', async () => {
    mockService.getRoutes.mockResolvedValue([routeFixture]);
    const ctx = createMockContext({ errors: getFerryRoutes.errors });
    const input = getFerryRoutes.input.parse({});
    const result = await getFerryRoutes.handler(input, ctx);
    expect(result.routes).toHaveLength(1);
    expect(nth(result.routes).description).toBe('Seattle/Bainbridge Island');
  });

  it('enriches with totalCount and tripDate', async () => {
    mockService.getRoutes.mockResolvedValue([routeFixture]);
    const ctx = createMockContext({ errors: getFerryRoutes.errors });
    const input = getFerryRoutes.input.parse({ tripDate: '2026-05-23' });
    await getFerryRoutes.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.tripDate).toBe('2026-05-23');
    expect(enrichment.notice).toBeUndefined();
  });

  it('enriches notice when no routes returned', async () => {
    mockService.getRoutes.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getFerryRoutes.errors });
    const input = getFerryRoutes.input.parse({ tripDate: '2026-05-23' });
    await getFerryRoutes.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('returns routes for a specific date', async () => {
    mockService.getRoutes.mockResolvedValue([routeFixture]);
    const ctx = createMockContext({ errors: getFerryRoutes.errors });
    const input = getFerryRoutes.input.parse({ tripDate: '2026-05-23' });
    const result = await getFerryRoutes.handler(input, ctx);
    expect(result.routes).toHaveLength(1);
    expect(mockService.getRoutes).toHaveBeenCalledWith('2026-05-23', ctx, expect.any(Number));
  });

  it('returns empty routes list', async () => {
    mockService.getRoutes.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getFerryRoutes.errors });
    const input = getFerryRoutes.input.parse({});
    const result = await getFerryRoutes.handler(input, ctx);
    expect(result.routes).toHaveLength(0);
  });

  it('formats routes with key fields including crossingTimeInMinutes and takesReservations', () => {
    const output = {
      routes: [
        { ...routeFixture, crossingTimeInMinutes: 35, takesReservations: true },
        {
          routeId: 5,
          routeAbbrev: 'sea-bi',
          description: 'Seattle / Bainbridge',
          takesReservations: false,
        },
      ],
    };
    const text = formattedText(getFerryRoutes.format!(output));
    expect(text).toContain('Seattle/Bainbridge Island');
    expect(text).toContain('SEA-BI');
    expect(text).toContain('**Crossing time:** 35 min');
    expect(text).toContain('**Vehicle reservations:** Yes');
    expect(text).toContain('**Vehicle reservations:** No');
  });

  it('omits crossingTimeInMinutes and takesReservations in format() when absent, and documents sea-bi and arrivalTime', () => {
    const text = formattedText(getFerryRoutes.format!({ routes: [routeFixture] }));
    expect(text).not.toContain('Crossing time');
    expect(text).not.toContain('Vehicle reservations');

    const routeShape = getFerryRoutes.output.shape.routes.element.shape;
    expect(routeShape.routeAbbrev.description).toContain('"sea-bi"');
    expect(routeShape.routeAbbrev.description).not.toContain('SEA-BBI');
    expect(routeShape.crossingTimeInMinutes.description).toContain('arrivalTime');
    expect(routeShape.crossingTimeInMinutes.description).toContain('wsdot_get_ferry_schedule');
  });

  it('renders every terminal pair with both IDs and names', () => {
    const text = formattedText(
      getFerryRoutes.format!({
        routes: [
          {
            ...routeFixture,
            terminalPairs: [
              {
                departingTerminalId: 7,
                departingTerminalName: 'Seattle',
                arrivingTerminalId: 3,
                arrivingTerminalName: 'Bainbridge Island',
              },
              {
                departingTerminalId: 3,
                departingTerminalName: 'Bainbridge Island',
                arrivingTerminalId: 7,
                arrivingTerminalName: 'Seattle',
              },
            ],
          },
        ],
      }),
    );
    expect(text).toContain('**Terminal pairs** (departing → arriving):');
    expect(text).toContain('- Seattle (7) → Bainbridge Island (3)');
    expect(text).toContain('- Bainbridge Island (3) → Seattle (7)');
  });

  it('states an empty terminalPairs rather than omitting it', () => {
    const text = formattedText(
      getFerryRoutes.format!({ routes: [{ ...routeFixture, terminalPairs: [] }] }),
    );
    expect(text).toContain('**Terminal pairs:** none served on this date');
  });

  it('keeps a pair’s IDs when upstream omits its terminal names', () => {
    const text = formattedText(
      getFerryRoutes.format!({
        routes: [
          { ...routeFixture, terminalPairs: [{ departingTerminalId: 15, arrivingTerminalId: 18 }] },
        ],
      }),
    );
    expect(text).toContain('- terminal 15 → terminal 18');
    expect(text).not.toContain('undefined');
  });

  it('says nothing about pairs for a route that carries none (no route ID to look up)', () => {
    const text = formattedText(
      getFerryRoutes.format!({ routes: [{ routeAbbrev: 'anon', description: 'No ID' }] }),
    );
    expect(text).not.toContain('Terminal pairs');
  });

  it('surfaces invalid_date reason via ctx.fail when tripDate is invalid', async () => {
    mockToFerryDate.mockImplementation(() => {
      throw new McpError(JsonRpcErrorCode.ValidationError, 'Not a real calendar date');
    });
    const error = wireError(await runToolContract(getFerryRoutes, { tripDate: '2026-02-30' }));
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'invalid_date',
      recovery: { hint: expect.stringContaining('YYYY-MM-DD') },
    });
  });
});

// ---------------------------------------------------------------------------
// getFerrySchedule
// ---------------------------------------------------------------------------

describe('getFerrySchedule', () => {
  const scheduleFixture = {
    departingTerminalName: 'Seattle',
    arrivingTerminalName: 'Bainbridge Island',
    tripDate: '2026-05-23',
    remainingOnly: false,
    sailings: [
      {
        departureTime: '6:00 AM',
        arrivalTime: '6:35 AM',
        serviceDate: '2026-05-23',
        vesselName: 'Yakima',
      },
      {
        departureTime: '7:00 AM',
        arrivalTime: '7:35 AM',
        serviceDate: '2026-05-23',
        vesselName: 'Walla Walla',
      },
    ],
  };

  it('returns schedule for given terminal pair', async () => {
    mockService.getSchedule.mockResolvedValue(scheduleFixture);
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
    });
    const result = await getFerrySchedule.handler(input, ctx);
    expect(result.sailings).toHaveLength(2);
    expect(result.departingTerminalName).toBe('Seattle');
    expect(result.arrivingTerminalName).toBe('Bainbridge Island');
  });

  it('enriches with tripDate, remainingOnly, and totalSailings', async () => {
    mockService.getSchedule.mockResolvedValue(scheduleFixture);
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
    });
    await getFerrySchedule.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalSailings).toBe(2);
    expect(enrichment.remainingOnly).toBe(false);
    expect(enrichment.tripDate).toBeDefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('enriches notice when no sailings returned', async () => {
    mockService.getSchedule.mockResolvedValue({
      ...scheduleFixture,
      sailings: [],
    });
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
    });
    await getFerrySchedule.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalSailings).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('defaults remainingOnly to false', async () => {
    mockService.getSchedule.mockResolvedValue(scheduleFixture);
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
    });
    await getFerrySchedule.handler(input, ctx);
    expect(mockService.getSchedule).toHaveBeenCalledWith(
      7,
      3,
      expect.any(String),
      false,
      ctx,
      expect.any(Number),
    );
  });

  it('passes remainingOnly when set to true', async () => {
    mockService.getSchedule.mockResolvedValue(scheduleFixture);
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
      remainingOnly: true,
    });
    await getFerrySchedule.handler(input, ctx);
    expect(mockService.getSchedule).toHaveBeenCalledWith(
      7,
      3,
      expect.any(String),
      true,
      ctx,
      expect.any(Number),
    );
  });

  it('uses provided tripDate', async () => {
    mockService.getSchedule.mockResolvedValue(scheduleFixture);
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
      tripDate: '2026-05-23',
    });
    await getFerrySchedule.handler(input, ctx);
    expect(mockService.getSchedule).toHaveBeenCalledWith(
      7,
      3,
      '2026-05-23',
      false,
      ctx,
      expect.any(Number),
    );
  });

  it('formats schedule with sailings', () => {
    const output = {
      departingTerminalName: 'Seattle',
      arrivingTerminalName: 'Bainbridge Island',
      sailings: [
        {
          departureTime: '6:00 AM',
          arrivalTime: '6:35 AM',
          serviceDate: '2026-05-23',
          vesselName: 'Yakima',
        },
        { departureTime: '7:00 AM', serviceDate: '2026-05-23' },
      ],
    };
    const blocks = getFerrySchedule.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Seattle → Bainbridge Island');
    expect(text).toContain('6:00 AM');
    expect(text).toContain('6:35 AM');
    expect(text).toContain('Yakima');
    expect(text).toContain('7:00 AM');
  });

  it('preserves sailings without isCancelled (#32) and renders cancelledSailings and routeIds with parity (#76, #84)', () => {
    // sailings[] entries never carry an isCancelled field (#32); cancellations live in cancelledSailings[].
    expect(Object.keys(getFerrySchedule.output.shape.sailings.element.shape)).not.toContain(
      'isCancelled',
    );
    // When cancelledSailings is omitted, format() renders no cancellation text.
    const omittedText = formattedText(
      getFerrySchedule.format!({
        departingTerminalName: 'Seattle',
        arrivingTerminalName: 'Bainbridge Island',
        sailings: [
          {
            departureTime: '6:00 AM',
            arrivalTime: '6:35 AM',
            serviceDate: '2026-05-23',
            vesselName: 'Yakima',
          },
        ],
      }),
    );
    expect(omittedText).not.toMatch(/cancell?ed/i);
    expect(omittedText).not.toContain('Route IDs');
    // The description routes to wsdot_get_ferry_alerts and documents routeIds + cancelledSailings.
    expect(getFerrySchedule.description).toContain('wsdot_get_ferry_alerts');
    expect(getFerrySchedule.description).toContain('cancelledSailings');
    expect(getFerrySchedule.description).toContain('routeIds');
    expect(getFerrySchedule.description).not.toContain('Cancellations are not carried here');

    // Empty cancelledSailings and empty routeIds are stated explicitly.
    const emptyText = formattedText(
      getFerrySchedule.format!({
        departingTerminalName: 'Seattle',
        arrivingTerminalName: 'Bainbridge Island',
        routeIds: [],
        sailings: [],
        cancelledSailings: [],
      }),
    );
    expect(emptyText).toContain('**Route IDs:** none listed');
    expect(emptyText).toContain('**Cancelled sailings:** none');

    // Populated routeIds and cancelledSailings render every field (tidal true/false included).
    const populatedText = formattedText(
      getFerrySchedule.format!({
        departingTerminalName: 'Point Defiance',
        arrivingTerminalName: 'Tahlequah',
        routeIds: [1],
        sailings: [],
        cancelledSailings: [
          {
            departureTime: '2026-12-25T13:05:00.000Z',
            departureTimeLocal: '2026-12-25T05:05:00.000-08:00',
            serviceDate: '2026-12-25',
            vesselName: 'Chetzemoka',
            vesselId: 65,
            tidal: false,
          },
          {
            departureTime: '2026-12-25T14:00:00.000Z',
            departureTimeLocal: '2026-12-25T06:00:00.000-08:00',
            serviceDate: '2026-12-25',
            tidal: true,
          },
        ],
      }),
    );
    expect(populatedText).toContain('**Route IDs:** 1');
    expect(populatedText).toContain('### Cancelled Sailings');
    expect(populatedText).toContain(
      '- 2026-12-25T05:05:00.000-08:00 (2026-12-25T13:05:00.000Z) | serviceDate 2026-12-25 | Chetzemoka (vesselId 65) | tidal: false',
    );
    expect(populatedText).toContain(
      '- 2026-12-25T06:00:00.000-08:00 (2026-12-25T14:00:00.000Z) | serviceDate 2026-12-25 | tidal: true',
    );
    expect(populatedText).toContain('see cancelled sailings below');
  });

  it('reports all sailings cancelled (without advising terminalPairs) when sailings is empty and cancelledSailings is non-empty', async () => {
    const cancelled = [
      {
        departureTime: '2026-12-25T13:05:00.000Z',
        departureTimeLocal: '2026-12-25T05:05:00.000-08:00',
        serviceDate: '2026-12-25',
        vesselName: 'Chetzemoka',
        vesselId: 65,
        tidal: false,
      },
    ];
    mockService.getSchedule.mockResolvedValue({
      ...scheduleFixture,
      tripDate: '2026-12-25',
      remainingOnly: false,
      routeIds: [1],
      sailings: [],
      cancelledSailings: cancelled,
    });
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const result = await getFerrySchedule.handler(
      getFerrySchedule.input.parse({
        departingTerminalId: 16,
        arrivingTerminalId: 21,
        tripDate: '2026-12-25',
      }),
      ctx,
    );
    expect(result.routeIds).toEqual([1]);
    expect(result.cancelledSailings).toEqual(cancelled);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('have been cancelled');
    expect(notice).toContain('wsdot_get_ferry_alerts');
    expect(notice).not.toContain('terminalPairs');
  });

  it('emits a degradation notice and omits cancelledSailings when cancellationsUnread is set', async () => {
    mockService.getSchedule.mockResolvedValue({
      ...scheduleFixture,
      routeIds: [5],
      cancellationsUnread: { detail: 'WSF answered HTTP 503' },
    });
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const result = await getFerrySchedule.handler(
      getFerrySchedule.input.parse({ departingTerminalId: 7, arrivingTerminalId: 3 }),
      ctx,
    );
    expect('cancelledSailings' in result).toBe(false);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('Scheduled cancellations could not be checked');
    expect(notice).toContain('WSF answered HTTP 503');
    expect(notice).toContain('wsdot_get_ferry_alerts');
  });

  it('formats empty sailings list', () => {
    const output = {
      sailings: [],
    };
    const blocks = getFerrySchedule.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No sailings found');
  });

  it('surfaces invalid_date reason via ctx.fail when tripDate is invalid', async () => {
    mockToFerryDate.mockImplementation(() => {
      throw new McpError(JsonRpcErrorCode.ValidationError, 'Not a real calendar date');
    });
    const error = wireError(
      await runToolContract(getFerrySchedule, {
        departingTerminalId: 7,
        arrivingTerminalId: 3,
        tripDate: '2026-02-30',
      }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'invalid_date',
      recovery: { hint: expect.stringContaining('YYYY-MM-DD') },
    });
  });

  it('surfaces invalid_terminal_pair reason via ctx.fail when API returns WSF error', async () => {
    mockService.getSchedule.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ValidationError, 'WSF Ferry API error: Invalid terminal pair'),
    );
    const error = wireError(
      await runToolContract(getFerrySchedule, {
        departingTerminalId: 9999,
        arrivingTerminalId: 9998,
      }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'invalid_terminal_pair',
      recovery: {
        hint: expect.stringMatching(
          /wsdot_get_ferry_routes for the same tripDate.*terminalPairs.*wsdot_get_ferry_terminals/,
        ),
      },
    });
  });

  it('maps an HTTP 4xx from getSchedule to invalid_terminal_pair', async () => {
    mockService.getSchedule.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'WSF Ferry API returned HTTP 400.', {
        reason: 'api_unavailable',
        status: 400,
        retryable: false,
      }),
    );
    const error = wireError(
      await runToolContract(getFerrySchedule, {
        departingTerminalId: 999,
        arrivingTerminalId: 3,
      }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'invalid_terminal_pair',
      recovery: {
        hint: expect.stringMatching(
          /wsdot_get_ferry_routes for the same tripDate.*terminalPairs.*wsdot_get_ferry_terminals/,
        ),
      },
    });
  });

  it('keeps an access-code rejection as invalid_access_code, not invalid_terminal_pair', async () => {
    // WSF answers an unregistered access code with a 400 too — the same status a bad terminal
    // pair produces. The reason, not the status, decides which failure the caller is told about.
    mockService.getSchedule.mockRejectedValue(
      new McpError(
        JsonRpcErrorCode.ConfigurationError,
        'WSF Ferry API rejected the request with HTTP 400 — WSDOT_ACCESS_CODE is missing, invalid, or not registered.',
        { reason: 'invalid_access_code', status: 400 },
      ),
    );
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
    });
    const err = await rejection(() => getFerrySchedule.handler(input, ctx));
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect((err as McpError).data).toMatchObject({ reason: 'invalid_access_code' });
  });

  it('passes an invalid_date from getSchedule through unchanged, without asking for routes', async () => {
    // The service classifies WSF's own TripDate rejection; the tool must not relabel it as a
    // terminal-pair fault, whatever its status.
    const dateRejection = new McpError(
      JsonRpcErrorCode.ValidationError,
      "WSF has no schedule for trip date 2099-01-01: The TripDate 1/1/2099 is not valid. The valid range begins with today's date (9/24/2026) and extends to the end of the most recently posted schedule (3/20/2027).",
      { reason: 'invalid_date', status: 400, retryable: false },
    );
    mockService.getSchedule.mockRejectedValue(dateRejection);
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
      tripDate: '2099-01-01',
    });
    const err = await rejection(() => getFerrySchedule.handler(input, ctx));
    expect(err).toBe(dateRejection);
    expect(mockService.hasRoutes).not.toHaveBeenCalled();
  });

  it('maps a pair rejection on a date with no routes to invalid_date', async () => {
    mockService.getSchedule.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'WSF Ferry API returned HTTP 400.', {
        reason: 'api_unavailable',
        status: 400,
        retryable: false,
      }),
    );
    mockService.hasRoutes.mockResolvedValue(false);
    const error = wireError(
      await runToolContract(getFerrySchedule, {
        departingTerminalId: 7,
        arrivingTerminalId: 3,
        tripDate: '2027-01-15',
      }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toContain('2027-01-15');
    expect(error.data).toMatchObject({
      reason: 'invalid_date',
      retryable: false,
      recovery: { hint: expect.stringContaining('on which wsdot_get_ferry_routes lists routes') },
    });
    // The routes check runs under the deadline the schedule read was given.
    const deadlineAt = nth(mockService.getSchedule.mock.calls)[5];
    expect(deadlineAt).toEqual(expect.any(Number));
    expect(mockService.hasRoutes).toHaveBeenCalledWith('2027-01-15', expect.anything(), deadlineAt);
  });

  it('gives the schedule read and the routes check one deadline, 50 s from the call', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-12T08:53:00Z'));
    try {
      mockService.getSchedule.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'WSF Ferry API returned HTTP 400.', {
          reason: 'api_unavailable',
          status: 400,
          retryable: false,
        }),
      );
      await runToolContract(getFerrySchedule, { departingTerminalId: 7, arrivingTerminalId: 1 });
      const deadlineAt = Date.parse('2026-11-12T08:53:50Z');
      expect(nth(mockService.getSchedule.mock.calls)[5]).toBe(deadlineAt);
      expect(mockService.hasRoutes).toHaveBeenCalledWith(
        '2026-05-23',
        expect.anything(),
        deadlineAt,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells the caller when the previous service day could not be checked, after the empty-result notice', async () => {
    const unread = { serviceDate: '2026-05-22', detail: 'WSF answered HTTP 503' };
    const disclosure =
      "The previous service day's (2026-05-22) late sailings could not be checked: WSF's schedule for that day could not be read (WSF answered HTTP 503), so any of them still to depart are missing from this list. Call again to include them.";
    const input = { departingTerminalId: 7, arrivingTerminalId: 3, remainingOnly: true };

    mockService.getSchedule.mockResolvedValue({
      ...scheduleFixture,
      remainingOnly: true,
      previousServiceDayUnread: unread,
    });
    const withSailings = await runToolContract(getFerrySchedule, input);
    expect(withSailings.structuredContent).toMatchObject({ totalSailings: 2, notice: disclosure });
    expect(withSailings.structuredContent).not.toHaveProperty('previousServiceDayUnread');
    const text = withSailings.content
      .map((block) => ('text' in block && typeof block.text === 'string' ? block.text : ''))
      .join('\n');
    expect(markdownText(text)).toContain(disclosure);

    mockService.getSchedule.mockResolvedValue({
      ...scheduleFixture,
      remainingOnly: true,
      sailings: [],
      previousServiceDayUnread: unread,
    });
    const empty = await runToolContract(getFerrySchedule, input);
    expect((empty.structuredContent as { notice?: string }).notice).toBe(
      `No remaining sailings today for this terminal pair (2026-05-23). The last sailing may have departed — check wsdot_get_ferry_schedule without remainingOnly for the full day's schedule. ${disclosure}`,
    );
  });

  it('keeps a schedule outage as api_unavailable without asking for routes', async () => {
    const outage = new McpError(
      JsonRpcErrorCode.ServiceUnavailable,
      'WSF Ferry API returned HTTP 503.',
      { reason: 'api_unavailable', status: 503 },
    );
    mockService.getSchedule.mockRejectedValue(outage);
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
      tripDate: '2026-12-28',
    });
    expect(await rejection(() => getFerrySchedule.handler(input, ctx))).toBe(outage);
    expect(mockService.hasRoutes).not.toHaveBeenCalled();
  });

  it('surfaces an outage on the routes check as api_unavailable, not as invalid_date', async () => {
    mockService.getSchedule.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'WSF Ferry API returned HTTP 400.', {
        reason: 'api_unavailable',
        status: 400,
        retryable: false,
      }),
    );
    const probeOutage = new McpError(
      JsonRpcErrorCode.ServiceUnavailable,
      'WSF Ferry API returned HTTP 503.',
      { reason: 'api_unavailable', status: 503 },
    );
    mockService.hasRoutes.mockRejectedValue(probeOutage);
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
      tripDate: '2026-12-28',
    });
    expect(await rejection(() => getFerrySchedule.handler(input, ctx))).toBe(probeOutage);
  });

  it('reports the effective remainingOnly the service returns, not the requested one', async () => {
    mockService.getSchedule.mockResolvedValue({ ...scheduleFixture, sailings: [] });
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
      tripDate: '2026-06-01',
      remainingOnly: true,
    });
    await getFerrySchedule.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.remainingOnly).toBe(false);
    expect(enrichment.notice).toContain('2026-06-01');
    expect(enrichment.notice).not.toContain('remaining sailings today');
  });

  it('re-throws non-WSF errors from getSchedule without wrapping', async () => {
    mockService.getSchedule.mockRejectedValue(new Error('Network timeout'));
    const ctx = createMockContext({ errors: getFerrySchedule.errors });
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 3,
    });
    const err = await rejection(() => getFerrySchedule.handler(input, ctx));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Network timeout');
  });

  describe('the rejection mapping it shares with wsdot_get_ferry_fares keeps its schedule wording', () => {
    const pairRejection = new McpError(
      JsonRpcErrorCode.ServiceUnavailable,
      'WSF Ferry API returned HTTP 400.',
      { reason: 'api_unavailable', status: 400, retryable: false },
    );
    const input = getFerrySchedule.input.parse({
      departingTerminalId: 7,
      arrivingTerminalId: 1,
      tripDate: '2026-11-13',
    });

    it('words a pair rejection on a date with routes as no schedule for the pair, keeping the cause', async () => {
      mockService.getSchedule.mockRejectedValue(pairRejection);
      const ctx = createMockContext({ errors: getFerrySchedule.errors });
      const err = (await rejection(() => getFerrySchedule.handler(input, ctx))) as McpError;
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.message).toBe(
        'No ferry schedule for terminal 7 → 1 on 2026-11-13. These terminals may not have direct service, or a terminal ID may be invalid.',
      );
      expect(err.data).toEqual({ reason: 'invalid_terminal_pair' });
      expect(err.cause).toBe(pairRejection);
    });

    it('words a pair rejection on a date with no routes as no schedule that day, keeping the cause', async () => {
      mockService.getSchedule.mockRejectedValue(pairRejection);
      mockService.hasRoutes.mockResolvedValue(false);
      const ctx = createMockContext({ errors: getFerrySchedule.errors });
      const err = (await rejection(() => getFerrySchedule.handler(input, ctx))) as McpError;
      expect(err.message).toBe(
        'WSF lists no routes on 2026-11-13, so no terminal pair has a schedule that day. The date is inside the window WSF accepts, but no sailings are loaded for it yet.',
      );
      expect(err.data).toEqual({ retryable: false, reason: 'invalid_date' });
      expect(err.cause).toBe(pairRejection);
    });
  });
});

// ---------------------------------------------------------------------------
// getVesselLocations
// ---------------------------------------------------------------------------

describe('getVesselLocations', () => {
  const vesselFixture = {
    vesselId: 20,
    vesselName: 'Yakima',
    inService: true,
    atDock: false,
    departingTerminalId: 7,
    departingTerminalName: 'Seattle',
    arrivingTerminalId: 3,
    arrivingTerminalName: 'Bainbridge Island',
    latitude: 47.5938,
    longitude: -122.4699,
    speed: 12.5,
    heading: 270,
    leftDock: '08:00 AM',
    eta: '08:35 AM',
    scheduledDeparture: '08:00 AM',
    opRouteAbbrev: ['SEA-BI'],
    timestamp: '/Date(1700000000000-0800)/',
  };

  it('returns vessel locations from the service', async () => {
    mockService.getVesselLocations.mockResolvedValue([vesselFixture]);
    const ctx = createMockContext({ errors: getVesselLocations.errors });
    const input = getVesselLocations.input.parse({});
    const result = await getVesselLocations.handler(input, ctx);
    expect(result.vessels).toHaveLength(1);
    expect(nth(result.vessels).vesselName).toBe('Yakima');
    expect(nth(result.vessels).speed).toBe(12.5);
    expect(nth(result.vessels).opRouteAbbrev).toEqual(['SEA-BI']);
  });

  it('enriches with totalCount', async () => {
    mockService.getVesselLocations.mockResolvedValue([vesselFixture]);
    const ctx = createMockContext({ errors: getVesselLocations.errors });
    const input = getVesselLocations.input.parse({});
    await getVesselLocations.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.notice).toBeUndefined();
  });

  it('enriches notice when no vessels returned', async () => {
    mockService.getVesselLocations.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getVesselLocations.errors });
    const input = getVesselLocations.input.parse({});
    await getVesselLocations.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('returns empty vessels list', async () => {
    mockService.getVesselLocations.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getVesselLocations.errors });
    const input = getVesselLocations.input.parse({});
    const result = await getVesselLocations.handler(input, ctx);
    expect(result.vessels).toHaveLength(0);
  });

  it('formats vessels with key fields', () => {
    const output = { vessels: [vesselFixture] };
    const blocks = getVesselLocations.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Yakima');
    expect(text).toContain('In Service:** Yes');
    expect(text).toContain('At Dock:** No');
    expect(text).toContain('Seattle');
    expect(text).toContain('Bainbridge Island');
    expect(text).toContain('12.5 knots');
    expect(text).toContain('270°');
    expect(text).toContain('SEA-BI');
    expect(text).toContain('20'); // vesselId
  });

  it('renders full-precision coordinates in content[] — parity with structuredContent, no rounding', () => {
    // structuredContent keeps upstream AIS precision; content[] must match it byte-for-byte.
    const preciseVessel = { ...vesselFixture, latitude: 48.542482, longitude: -122.989813 };
    const blocks = getVesselLocations.format!({ vessels: [preciseVessel] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Position:** 48.542482, -122.989813');
    // The pre-fix bug rounded to 5 decimals — assert the rounded position never appears.
    expect(text).not.toContain('48.54248, -122.98981');
  });

  it('formats empty vessels list', () => {
    const blocks = getVesselLocations.format!({ vessels: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No vessel location data');
  });

  it('handles sparse vessel (minimal fields, empty opRouteAbbrev)', () => {
    const sparse = { vesselId: 5, vesselName: 'Wenatchee', opRouteAbbrev: [] };
    const output = { vessels: [sparse] };
    const blocks = getVesselLocations.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Wenatchee');
    expect(text).toContain('**Vessel ID:** 5');
    expect(text).toContain('**Routes:** none reported');
    // Absent fields stay absent — the sparse case must not invent a position or a status.
    expect(text).not.toContain('**Position:**');
    expect(text).not.toContain('**In Service:**');
  });

  it('describes returning all WSF vessels including out-of-service vessels and warns about opRouteAbbrev code differences', () => {
    expect(getVesselLocations.description).not.toContain('all active WSF vessels');
    expect(getVesselLocations.description).toContain('out of service');
    const opRouteDesc =
      getVesselLocations.output.shape.vessels.element.shape.opRouteAbbrev.description ?? '';
    expect(opRouteDesc).toContain('pt-cou');
    expect(opRouteDesc).toContain('pt-key');
    expect(opRouteDesc).toContain('f-v-s');
    expect(opRouteDesc).toContain('departingTerminalId');
  });
});

// ---------------------------------------------------------------------------
// getTerminalSpace
// ---------------------------------------------------------------------------

describe('getTerminalSpace', () => {
  const terminalSpaceFixture = {
    terminalId: 7,
    terminalName: 'Seattle',
    departingSpaces: [
      {
        departure: '10:00 AM',
        isCancelled: false,
        vesselName: 'Yakima',
        arrivingTerminalIds: [3],
        itineraryLabel: 'Bainbridge Island',
        displayDriveUpSpace: true,
        displayReservableSpace: true,
        driveUpSpaceCount: 50,
        reservableSpaceCount: 100,
        maxSpaceCount: 202,
        driveUpSpaceHexColor: '#00FF00',
      },
    ],
  };

  it('returns all terminals when no filter provided', async () => {
    mockService.getTerminalSailingSpace.mockResolvedValue([terminalSpaceFixture]);
    const ctx = createMockContext({ errors: getTerminalSpace.errors });
    const input = getTerminalSpace.input.parse({});
    const result = await getTerminalSpace.handler(input, ctx);
    expect(result.terminals).toHaveLength(1);
  });

  it('enriches with totalCount and no terminalFilter when no filter', async () => {
    mockService.getTerminalSailingSpace.mockResolvedValue([terminalSpaceFixture]);
    const ctx = createMockContext({ errors: getTerminalSpace.errors });
    const input = getTerminalSpace.input.parse({});
    await getTerminalSpace.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.terminalFilter).toBeUndefined();
    expect(enrichment.hasMore).toBe(false);
    expect(enrichment.nextOffset).toBeNull();
  });

  it('enriches terminalFilter when filter provided', async () => {
    mockService.getTerminalSailingSpace.mockResolvedValue([terminalSpaceFixture]);
    const ctx = createMockContext({ errors: getTerminalSpace.errors });
    const input = getTerminalSpace.input.parse({ departingTerminalId: 7 });
    await getTerminalSpace.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.terminalFilter).toBe(7);
  });

  describe('an empty page says why, without calling it an outage or a bad ID', () => {
    const EMPTY_FEED =
      'WSF is publishing no sailing-space data right now, so vehicle space cannot be confirmed for any terminal. wsdot_get_ferry_schedule and wsdot_get_ferry_alerts still show the sailings and any disruptions.';
    /** The terminals WSF's populated feed reported, as normalized. */
    const covered = [
      { terminalId: 1, terminalName: 'Anacortes', departingSpaces: [] },
      { terminalId: 7, terminalName: 'Seattle', departingSpaces: [] },
      { terminalId: 11, terminalName: 'Coupeville', departingSpaces: [] },
      // Sparse rows still name what they carry.
      { terminalId: 30, departingSpaces: [] },
      { terminalName: 'Unnumbered', departingSpaces: [] },
      { departingSpaces: [] },
    ];
    const notCovered = (id: number) =>
      `No sailing-space data for terminal ID ${id}. WSF publishes space only for select terminals; its feed currently reports Anacortes (ID 1), Seattle (ID 7), Coupeville (ID 11), (ID 30), Unnumbered. wsdot_get_ferry_terminals lists every terminal ID to check this one against; for a terminal the feed does not report, space cannot be confirmed, and wsdot_get_ferry_schedule and wsdot_get_ferry_alerts still show its sailings.`;

    it.each([
      [{}, undefined],
      [{ departingTerminalId: 7 }, 7],
      [{ departingTerminalId: 9999 }, 9999],
    ])(
      'answers an empty feed (%j) with an empty page and the empty-feed notice',
      async (args, filter) => {
        mockService.getTerminalSailingSpace.mockResolvedValue([]);
        const result = await runToolContract(getTerminalSpace, args);
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          terminals: [],
          totalCount: 0,
          hasMore: false,
          nextOffset: null,
          ...(filter !== undefined && { terminalFilter: filter }),
          notice: EMPTY_FEED,
        });
        const text = result.content
          .map((block) => ('text' in block && typeof block.text === 'string' ? block.text : ''))
          .join('\n');
        expect(markdownText(text)).toContain(EMPTY_FEED);
        expect(text).not.toMatch(/retry in 30 seconds|verify valid terminal IDs/i);
      },
    );

    it.each([9, 22, 9999])(
      'answers terminal %i, absent from a populated feed, with the terminals the feed reports',
      async (id) => {
        mockService.getTerminalSailingSpace.mockResolvedValue(covered);
        const result = await runToolContract(getTerminalSpace, { departingTerminalId: id });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          terminals: [],
          totalCount: 0,
          hasMore: false,
          nextOffset: null,
          terminalFilter: id,
          notice: notCovered(id),
        });
        expect(notCovered(id)).not.toMatch(/invalid|verify valid|retry/i);
      },
    );

    it('keeps the clamp sentence beside the empty-feed notice', async () => {
      mockService.getTerminalSailingSpace.mockResolvedValue([]);
      const result = await runToolContract(getTerminalSpace, { limit: 50 });
      expect((result.structuredContent as { notice?: string }).notice).toBe(
        `${EMPTY_FEED} limit 50 exceeds the maximum of 20; using limit 20.`,
      );
    });
  });

  it('filters to a specific terminal by ID', async () => {
    const otherTerminal = {
      ...terminalSpaceFixture,
      terminalId: 3,
      terminalName: 'Bainbridge Island',
      departingSpaces: [],
    };
    mockService.getTerminalSailingSpace.mockResolvedValue([terminalSpaceFixture, otherTerminal]);
    const ctx = createMockContext({ errors: getTerminalSpace.errors });
    const input = getTerminalSpace.input.parse({ departingTerminalId: 7 });
    const result = await getTerminalSpace.handler(input, ctx);
    expect(result.terminals).toHaveLength(1);
    expect(nth(result.terminals).terminalId).toBe(7);
  });

  it('formats terminal space with key fields', () => {
    const output = { terminals: [terminalSpaceFixture] };
    const blocks = getTerminalSpace.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Seattle');
    expect(text).toContain('7'); // terminalId
    expect(text).toContain('10:00 AM');
    expect(text).toContain('Yakima');
    expect(text).toContain('Bainbridge Island'); // itineraryLabel
    expect(text).toContain('arrivingTerminalIds: 3');
    expect(text).toContain('Drive-up: 50/202 spaces');
    expect(text).toContain('Reservable: 100 spaces');
  });

  it('renders every destination of a multi-stop sailing', () => {
    // Two sailings can share an itinerary label while serving different terminals — the IDs are
    // what tells them apart, and what chains into wsdot_get_ferry_schedule.
    const label = 'Anacortes -> Orcas Island -> Shaw Island -> Anacortes';
    const output = {
      terminals: [
        {
          terminalId: 1,
          terminalName: 'Anacortes',
          departingSpaces: [
            {
              departure: '11:00 AM',
              itineraryLabel: label,
              arrivingTerminalIds: [15, 18, 13],
              driveUpSpaceCount: 20,
            },
            {
              departure: '12:45 PM',
              itineraryLabel: label,
              arrivingTerminalIds: [15, 18],
              driveUpSpaceCount: 12,
            },
          ],
        },
      ],
    };
    const blocks = getTerminalSpace.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('arrivingTerminalIds: 15, 18, 13');
    expect(text).toContain('arrivingTerminalIds: 15, 18\n');
  });

  it('shows FULL when driveUpSpaceCount is 0', () => {
    const fullTerminal = {
      ...terminalSpaceFixture,
      departingSpaces: [{ ...terminalSpaceFixture.departingSpaces[0], driveUpSpaceCount: 0 }],
    };
    const output = { terminals: [fullTerminal] };
    const blocks = getTerminalSpace.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Drive-up: 0/202 spaces (FULL)');
  });

  it('shows FULL, never a usable count, for a negative driveUpSpaceCount', () => {
    // The service floors negatives, but format() is also reachable directly — a negative here
    // must still read as full rather than as available space.
    const oversubscribed = {
      ...terminalSpaceFixture,
      departingSpaces: [{ ...terminalSpaceFixture.departingSpaces[0], driveUpSpaceCount: -14 }],
    };
    const blocks = getTerminalSpace.format!({ terminals: [oversubscribed] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('(FULL)');
    expect(text).toContain('Drive-up: -14/202 spaces (FULL)');
  });

  it('shows FULL when reservableSpaceCount is 0', () => {
    const noReservations = {
      ...terminalSpaceFixture,
      departingSpaces: [{ ...terminalSpaceFixture.departingSpaces[0], reservableSpaceCount: 0 }],
    };
    const blocks = getTerminalSpace.format!({ terminals: [noReservations] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Reservable: 0 spaces (FULL)');
  });

  it('distinguishes an unreported count from an empty one', () => {
    const notOffered = {
      ...terminalSpaceFixture,
      departingSpaces: [
        {
          departure: '10:00 AM',
          itineraryLabel: 'Bainbridge Island',
          arrivingTerminalIds: [3],
          displayDriveUpSpace: false,
          displayReservableSpace: false,
        },
      ],
    };
    const blocks = getTerminalSpace.format!({ terminals: [notOffered] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Drive-up: not reported for this sailing (displayDriveUpSpace: false)');
    expect(text).toContain(
      'Reservable: no reservations on this sailing (displayReservableSpace: false)',
    );
    expect(text).not.toContain('FULL');
    expect(text).not.toContain('spaces');
  });

  it('keeps the cancellation status this feed does populate', () => {
    // The schedule feed publishes no cancellation flag, but this one does — it stays advertised
    // and rendered.
    expect(
      Object.keys(
        getTerminalSpace.output.shape.terminals.element.shape.departingSpaces.element.shape,
      ),
    ).toContain('isCancelled');
    const cancelled = {
      ...terminalSpaceFixture,
      departingSpaces: [{ ...terminalSpaceFixture.departingSpaces[0], isCancelled: true }],
    };
    const blocks = getTerminalSpace.format!({ terminals: [cancelled] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('[CANCELLED]');
  });

  it('formats empty terminals list', () => {
    const blocks = getTerminalSpace.format!({ terminals: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No terminal space data');
  });
});

/**
 * Terminal-space pages at the terminal level: a page is N whole terminals, each carrying every
 * sailing it reports, so `totalCount` counts terminals rather than the rows the flat-list tools
 * count. The fixture gives each terminal several sailings so a page split can never fall inside
 * one terminal's departures unnoticed.
 */
describePaginationContract({
  tool: getTerminalSpace,
  createContext: () => createMockContext({ errors: getTerminalSpace.errors }),
  stubRows: (rows) => mockService.getTerminalSailingSpace.mockResolvedValue(rows),
  makeRows: (count) =>
    Array.from({ length: count }, (_, i) => ({
      terminalId: i,
      terminalName: `Terminal ${String(i).padStart(3, '0')}`,
      departingSpaces: Array.from({ length: 4 }, (_, s) => ({
        departure: `2026-05-23T0${s}:00:00.000Z`,
        vesselName: `Vessel ${i}-${s}`,
        arrivingTerminalIds: [i + 100],
        driveUpSpaceCount: 10 * s,
        maxSpaceCount: 200,
      })),
    })),
  pageMarkers: (result) => result.terminals.map((t) => t.terminalId as number),
  markerText: (i) => `Terminal ${String(i).padStart(3, '0')}`,
  fixtureSize: 13,
  defaultLimit: 5,
  maxLimit: 20,
  unit: 'terminals',
});

describe('getTerminalSpace — a paged terminal keeps all of its sailings', () => {
  it('returns every departure of each terminal on the page', async () => {
    const terminals = Array.from({ length: 8 }, (_, i) => ({
      terminalId: i,
      terminalName: `Terminal ${i}`,
      departingSpaces: Array.from({ length: 35 }, (_, s) => ({
        departure: `sailing-${i}-${s}`,
        driveUpSpaceCount: s,
      })),
    }));
    mockService.getTerminalSailingSpace.mockResolvedValue(terminals);
    const ctx = createMockContext({ errors: getTerminalSpace.errors });
    const result = await getTerminalSpace.handler(
      getTerminalSpace.input.parse({ offset: 2, limit: 2 }),
      ctx,
    );
    expect(result.terminals.map((t) => t.terminalId)).toEqual([2, 3]);
    for (const t of result.terminals) expect(t.departingSpaces).toHaveLength(35);
    // The unit is terminals, not sailings — 8 matching terminals, not 280 departures.
    expect(getEnrichment(ctx).totalCount).toBe(8);
  });

  it('pages the filtered set, so a terminal filter yields a single-page result', async () => {
    const terminals = Array.from({ length: 8 }, (_, i) => ({
      terminalId: i,
      terminalName: `Terminal ${i}`,
      departingSpaces: [],
    }));
    mockService.getTerminalSailingSpace.mockResolvedValue(terminals);
    const ctx = createMockContext({ errors: getTerminalSpace.errors });
    const result = await getTerminalSpace.handler(
      getTerminalSpace.input.parse({ departingTerminalId: 6 }),
      ctx,
    );
    expect(result.terminals.map((t) => t.terminalId)).toEqual([6]);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.hasMore).toBe(false);
    expect(enrichment.nextOffset).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// getFerryAlerts
// ---------------------------------------------------------------------------

describe('getFerryAlerts', () => {
  const alertFixture = {
    alertId: 201,
    alertTitle: 'Sea/BI - Vessel Wenatchee out of service',
    alertDescription: 'Vessel Wenatchee out of service due to mechanical issues.',
    bulletinText:
      'The Wenatchee is out of service for repairs.\nThe Tacoma will cover the route. Check the online schedule (https://wsdot.wa.gov/ferries/sailing-schedules/schedule-route).',
    alertType: 'All Alerts',
    affectsAllRoutes: false,
    impactedRouteIds: [1, 2],
    publishDate: '2023-11-14T22:13:20.000Z',
  };

  it('returns alerts from the service', async () => {
    mockService.getAlerts.mockResolvedValue([alertFixture]);
    const ctx = createMockContext({ errors: getFerryAlerts.errors });
    const input = getFerryAlerts.input.parse({});
    const result = await getFerryAlerts.handler(input, ctx);
    expect(result.alerts).toHaveLength(1);
    expect(nth(result.alerts).alertId).toBe(201);
    expect(nth(result.alerts).impactedRouteIds).toEqual([1, 2]);
  });

  it('enriches with totalCount', async () => {
    mockService.getAlerts.mockResolvedValue([alertFixture]);
    const ctx = createMockContext({ errors: getFerryAlerts.errors });
    const input = getFerryAlerts.input.parse({});
    await getFerryAlerts.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.notice).toBeUndefined();
  });

  it('enriches notice when no alerts', async () => {
    mockService.getAlerts.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getFerryAlerts.errors });
    const input = getFerryAlerts.input.parse({});
    await getFerryAlerts.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('No active');
  });

  it('returns empty alerts list', async () => {
    mockService.getAlerts.mockResolvedValue([]);
    const ctx = createMockContext({ errors: getFerryAlerts.errors });
    const input = getFerryAlerts.input.parse({});
    const result = await getFerryAlerts.handler(input, ctx);
    expect(result.alerts).toHaveLength(0);
  });

  it('returns the title, body, type, and all-routes flag from the service', async () => {
    mockService.getAlerts.mockResolvedValue([alertFixture]);
    const ctx = createMockContext({ errors: getFerryAlerts.errors });
    const result = await getFerryAlerts.handler(getFerryAlerts.input.parse({}), ctx);
    const a = nth(result.alerts);
    expect(a.alertTitle).toBe('Sea/BI - Vessel Wenatchee out of service');
    expect(a.bulletinText).toContain('The Tacoma will cover the route');
    expect(a.alertType).toBe('All Alerts');
    expect(a.affectsAllRoutes).toBe(false);
  });

  it('formats alerts with key fields', () => {
    const output = { alerts: [alertFixture] };
    const blocks = getFerryAlerts.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('201'); // alertId
    expect(text).toContain('Sea/BI - Vessel Wenatchee out of service'); // alertTitle
    expect(text).toContain('Wenatchee out of service due to mechanical issues'); // alertDescription
    expect(text).toContain('The Tacoma will cover the route'); // bulletinText
    expect(text).toContain('All Alerts'); // alertType
    expect(text).toContain('1, 2'); // impactedRouteIds
    expect(text).toContain('wsdot_get_ferry_routes');
  });

  it('renders the bulletin body so content[] carries the detail structuredContent has', () => {
    // The replacement sailing appears only in the bulletin body — a client reading content[]
    // must not see less than one reading structuredContent.
    const output = { alerts: [alertFixture] };
    const text = (getFerryAlerts.format!(output)[0] as { text: string }).text;
    expect(text).toContain(
      'Check the online schedule (https://wsdot.wa.gov/ferries/sailing-schedules/schedule-route)',
    );
  });

  it('formats empty alerts list', () => {
    const blocks = getFerryAlerts.format!({ alerts: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No active ferry alerts');
  });

  it('states an empty impactedRouteIds rather than omitting the field', () => {
    // impactedRouteIds is required, so an empty array is a value structuredContent carries —
    // rendering nothing left a content[] reader unable to tell it apart from a missing field.
    const alertNoRoutes = {
      alertId: 202,
      alertDescription: 'Maintenance notice.',
      impactedRouteIds: [],
    };
    const output = { alerts: [alertNoRoutes] };
    const blocks = getFerryAlerts.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Maintenance notice');
    expect(text).toContain('**Impacted Route IDs:** none listed');
  });

  it('distinguishes a fleet-wide alert from one that names no routes', () => {
    const fleetWide = {
      alertId: 203,
      alertTitle: 'System-wide service change',
      affectsAllRoutes: true,
      impactedRouteIds: [],
    };
    const local = {
      alertId: 204,
      alertTitle: 'Local notice',
      affectsAllRoutes: false,
      impactedRouteIds: [],
    };

    const fleetText = (getFerryAlerts.format!({ alerts: [fleetWide] })[0] as { text: string }).text;
    expect(fleetText).toContain('all routes');
    expect(fleetText).not.toContain('names no specific route');

    const localText = (getFerryAlerts.format!({ alerts: [local] })[0] as { text: string }).text;
    expect(localText).toContain('names no specific route');
    expect(localText).not.toContain('all routes');
  });

  it('says nothing about all-routes coverage when upstream does not state it', () => {
    const unstated = { alertId: 205, alertDescription: 'Notice.', impactedRouteIds: [7] };
    const text = (getFerryAlerts.format!({ alerts: [unstated] })[0] as { text: string }).text;
    expect(text).toContain('**Impacted Route IDs:** 7');
    expect(text).not.toContain('Impacted Routes:');
  });

  describe('routeId filtering (#84)', () => {
    const route5 = {
      alertId: 301,
      alertTitle: 'Sea/BI delay',
      affectsAllRoutes: false,
      impactedRouteIds: [5],
    };
    const route6 = {
      alertId: 302,
      alertTitle: 'Edm/King delay',
      affectsAllRoutes: false,
      impactedRouteIds: [6],
    };
    const fleetWide = {
      alertId: 303,
      alertTitle: 'Fleet-wide bulletin',
      affectsAllRoutes: true,
      impactedRouteIds: [1, 3],
    };
    const unscoped = {
      alertId: 304,
      alertTitle: 'Unscoped bulletin',
      affectsAllRoutes: false,
      impactedRouteIds: [],
    };

    it('keeps direct route matches, fleet-wide alerts, and unscoped alerts, echoing routeFilter', async () => {
      mockService.getAlerts.mockResolvedValue([route5, route6, fleetWide, unscoped]);
      const ctx = createMockContext({ errors: getFerryAlerts.errors });
      const result = await getFerryAlerts.handler(getFerryAlerts.input.parse({ routeId: 5 }), ctx);
      expect(result.alerts.map((a) => a.alertId)).toEqual([301, 303, 304]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(3);
      expect(enrichment.routeFilter).toBe(5);
      expect(enrichment.notice).toBe(
        '3 of 4 active alerts apply to route 5. Omit routeId for all of them.',
      );
    });

    it('explicitly notes when no alert specifically names routeId and only fleet-wide/unscoped alerts matched', async () => {
      mockService.getAlerts.mockResolvedValue([route5, fleetWide, unscoped]);
      const ctx = createMockContext({ errors: getFerryAlerts.errors });
      const result = await getFerryAlerts.handler(
        getFerryAlerts.input.parse({ routeId: 9999 }),
        ctx,
      );
      expect(result.alerts.map((a) => a.alertId)).toEqual([303, 304]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(2);
      expect(enrichment.routeFilter).toBe(9999);
      expect(enrichment.notice).toBe(
        'No active alert specifically names route 9999; returning 2 of 3 active alerts that are fleet-wide or unscoped. Omit routeId for all of them.',
      );
    });

    it('reports 0 of N when active alerts exist and none match routeId', async () => {
      mockService.getAlerts.mockResolvedValue([route5, route6]);
      const ctx = createMockContext({ errors: getFerryAlerts.errors });
      const result = await getFerryAlerts.handler(
        getFerryAlerts.input.parse({ routeId: 272 }),
        ctx,
      );
      expect(result.alerts).toEqual([]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(0);
      expect(enrichment.routeFilter).toBe(272);
      expect(enrichment.notice).toBe(
        '0 of 2 active alerts apply to route 272. Omit routeId for all of them.',
      );
    });

    it('keeps the standard no-active-alerts notice when 0 alerts are active even with routeId set', async () => {
      mockService.getAlerts.mockResolvedValue([]);
      const ctx = createMockContext({ errors: getFerryAlerts.errors });
      const result = await getFerryAlerts.handler(getFerryAlerts.input.parse({ routeId: 5 }), ctx);
      expect(result.alerts).toEqual([]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(0);
      expect(enrichment.routeFilter).toBe(5);
      expect(enrichment.notice).toBe('No active ferry service alerts at this time.');
    });

    it.each([0, -5, 1.5])(
      'rejects non-positive or non-integer routeId %s before handler runs',
      async (bad) => {
        const error = wireError(await runToolContract(getFerryAlerts, { routeId: bad }));
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(mockService.getAlerts).not.toHaveBeenCalled();
      },
    );
  });
});

// ---------------------------------------------------------------------------
// format() parity — sparse, false, and empty shapes
//
// A field carried by structuredContent needs a representation in content[] whatever its value.
// The cases below are the ones a populated fixture never reaches: a boolean that is false, an
// array that is empty, and one half of an independently-optional pair.
// ---------------------------------------------------------------------------

describe('ferry format() parity — false, empty, and one-sided values', () => {
  const render = formattedText;

  describe('getTerminalSpace', () => {
    const sailing = (overrides: Record<string, unknown>) => ({
      terminals: [{ terminalId: 7, terminalName: 'Seattle', departingSpaces: [overrides] }],
    });

    it('states a false isCancelled instead of rendering nothing', () => {
      const text = render(
        getTerminalSpace.format!(sailing({ departure: '10:00 AM', isCancelled: false })),
      );
      expect(text).toContain('[not cancelled]');
      expect(text).not.toContain('[CANCELLED]');
    });

    it('still marks a true isCancelled', () => {
      const text = render(
        getTerminalSpace.format!(sailing({ departure: '10:00 AM', isCancelled: true })),
      );
      expect(text).toContain('[CANCELLED]');
      expect(text).not.toContain('[not cancelled]');
    });

    it('says nothing about cancellation when upstream omits the flag', () => {
      const text = render(getTerminalSpace.format!(sailing({ departure: '10:00 AM' })));
      expect(text).toContain('10:00 AM');
      expect(text).not.toMatch(/cancelled/i);
    });

    it('renders a drive-up count that its display flag disclaims', () => {
      // The flag and the count are independently optional upstream. Nothing guarantees a
      // cleared flag arrives with a null count, and the count is in structuredContent either way.
      const text = render(
        getTerminalSpace.format!(
          sailing({ departure: '10:00 AM', displayDriveUpSpace: false, driveUpSpaceCount: 42 }),
        ),
      );
      expect(text).toContain(
        'Drive-up: not reported for this sailing (displayDriveUpSpace: false)',
      );
      expect(text).toContain('Drive-up: 42 spaces');
    });

    it('states a set drive-up flag that arrives with no count', () => {
      // A set flag normally rides the count line; with no count nothing else carries it.
      const text = render(
        getTerminalSpace.format!(sailing({ departure: '10:00 AM', displayDriveUpSpace: true })),
      );
      expect(text).toContain(
        'Drive-up: reported for this sailing, count absent (displayDriveUpSpace: true)',
      );
    });

    it('states a set reservable flag that arrives with no count', () => {
      // Live: six of forty-eight sailings report displayReservableSpace true and no count.
      const text = render(
        getTerminalSpace.format!(sailing({ departure: '10:00 AM', displayReservableSpace: true })),
      );
      expect(text).toContain(
        'Reservable: reservations taken on this sailing, count absent (displayReservableSpace: true)',
      );
    });

    it('leaves a set flag to its count line when the count arrives', () => {
      const text = render(
        getTerminalSpace.format!(
          sailing({
            departure: '10:00 AM',
            displayDriveUpSpace: true,
            driveUpSpaceCount: 42,
            displayReservableSpace: true,
            reservableSpaceCount: 17,
          }),
        ),
      );
      expect(text).toContain('Drive-up: 42 spaces');
      expect(text).toContain('Reservable: 17 spaces');
      expect(text).not.toContain('count absent');
    });

    it('says nothing about a display flag upstream omits', () => {
      const text = render(getTerminalSpace.format!(sailing({ departure: '10:00 AM' })));
      expect(text).not.toContain('displayDriveUpSpace');
      expect(text).not.toContain('displayReservableSpace');
    });

    it('renders a reservable count that its display flag disclaims', () => {
      const text = render(
        getTerminalSpace.format!(
          sailing({
            departure: '10:00 AM',
            displayReservableSpace: false,
            reservableSpaceCount: 17,
          }),
        ),
      );
      expect(text).toContain(
        'Reservable: no reservations on this sailing (displayReservableSpace: false)',
      );
      expect(text).toContain('Reservable: 17 spaces');
    });

    it('renders maxSpaceCount on a sailing that reports no drive-up count', () => {
      // An empty SpaceForArrivalTerminals yields capacity with no drive-up count; capacity
      // otherwise only ever rides the drive-up line.
      const text = render(
        getTerminalSpace.format!(sailing({ departure: '10:00 AM', maxSpaceCount: 202 })),
      );
      expect(text).toContain('Capacity: 202 spaces');
    });

    it('keeps maxSpaceCount on the drive-up line when both counts are present', () => {
      const text = render(
        getTerminalSpace.format!(
          sailing({ departure: '10:00 AM', driveUpSpaceCount: 50, maxSpaceCount: 202 }),
        ),
      );
      expect(text).toContain('Drive-up: 50/202 spaces');
      expect(text).not.toContain('Capacity:');
    });

    it('states an empty arrivingTerminalIds rather than omitting it', () => {
      const text = render(
        getTerminalSpace.format!(sailing({ departure: '10:00 AM', arrivingTerminalIds: [] })),
      );
      expect(text).toContain('arrivingTerminalIds: none listed');
    });
  });

  describe('getVesselLocations', () => {
    it('states an empty opRouteAbbrev rather than omitting the field', () => {
      // Three of the fleet's vessels report no route assignment at a time; a content[] reader
      // saw no Routes line at all while structuredContent carried the empty array.
      const text = render(
        getVesselLocations.format!({
          vessels: [{ vesselId: 5, vesselName: 'Sealth', opRouteAbbrev: [] }],
        }),
      );
      expect(text).toContain('**Routes:** none reported');
    });

    it('keeps a populated latitude when the longitude is absent', () => {
      const text = render(
        getVesselLocations.format!({
          vessels: [{ vesselName: 'Yakima', latitude: 47.5938, opRouteAbbrev: ['SEA-BI'] }],
        }),
      );
      expect(text).toContain('**Position:** 47.5938, longitude not reported');
    });

    it('keeps a populated longitude when the latitude is absent', () => {
      const text = render(
        getVesselLocations.format!({
          vessels: [{ vesselName: 'Yakima', longitude: -122.4699, opRouteAbbrev: ['SEA-BI'] }],
        }),
      );
      expect(text).toContain('**Position:** latitude not reported, -122.4699');
    });
  });

  describe('getFerryAlerts', () => {
    it('states affectsAllRoutes: false alongside the routes it does name', () => {
      // Every live alert carries affectsAllRoutes: false with a populated route list — the
      // combination the earlier empty-list-only branch never rendered.
      const text = render(
        getFerryAlerts.format!({
          alerts: [{ alertId: 206, affectsAllRoutes: false, impactedRouteIds: [9, 20] }],
        }),
      );
      expect(text).toContain('**Impacted Route IDs:** 9, 20');
      expect(text).toContain('**Impacted Routes:** not fleet-wide');
    });
  });

  describe('getFerryTerminals', () => {
    it('keeps a populated latitude when the longitude is absent', () => {
      const text = render(
        getFerryTerminals.format!({
          terminals: [{ terminalId: 3, terminalName: 'Bainbridge Island', latitude: 47.6237 }],
        }),
      );
      expect(text).toContain('47.6237, longitude not reported');
    });

    it('renders a terminal with no ID or name under a generic label, keeping its other fields', () => {
      const text = render(
        getFerryTerminals.format!({
          terminals: [{ terminalAbbrev: 'COU', latitude: 48.1597, longitude: -122.6725 }],
        }),
      );
      expect(text).toBe('- **Terminal** (COU) — 48.1597, -122.6725');
    });

    it('keeps the ID on a terminal that has no name', () => {
      const text = render(getFerryTerminals.format!({ terminals: [{ terminalId: 11 }] }));
      expect(text).toBe('- **Terminal** — ID: 11');
    });

    it('renders a named terminal with no ID and no coordinates as the name alone', () => {
      const text = render(
        getFerryTerminals.format!({ terminals: [{ terminalName: 'Coupeville' }] }),
      );
      expect(text).toBe('- **Coupeville**');
    });
  });

  describe('getFerrySchedule', () => {
    const pair = {
      departingTerminalName: 'Orcas Island',
      arrivingTerminalName: 'Shaw Island',
    };

    it('renders loadingRule, vesselId, and accessibility on every sailing, a rule-1 sailing included', () => {
      const text = render(
        getFerrySchedule.format!({
          ...pair,
          annotations: ['No interisland vehicles. Foot passenger and bikes okay.'],
          sailings: [
            {
              departureTime: 'T1',
              serviceDate: '2026-09-25',
              vesselName: 'Chelan',
              vesselId: 2,
              loadingRule: 3,
              vesselHandicapAccessible: true,
              annotationIndexes: [],
            },
            {
              departureTime: 'T2',
              serviceDate: '2026-09-25',
              vesselName: 'Yakima',
              vesselId: 38,
              loadingRule: 1,
              vesselHandicapAccessible: false,
              annotationIndexes: [0],
            },
          ],
        }),
      );
      expect(text).toContain(
        '- T1 | serviceDate 2026-09-25 | Chelan (vesselId 2) | loadingRule 3 | vesselHandicapAccessible: true\n- T2',
      );
      expect(text).toContain(
        '- T2 | serviceDate 2026-09-25 | Yakima (vesselId 38) | loadingRule 1 | vesselHandicapAccessible: false\n' +
          '  - [0] No interisland vehicles. Foot passenger and bikes okay.',
      );
      expect(text).toContain(
        '**Annotations** (sailings below cite them by index):\n- [0] No interisland vehicles.',
      );
    });

    it('states an empty annotations list, and renders no note line for an empty annotationIndexes', () => {
      const text = render(
        getFerrySchedule.format!({
          ...pair,
          annotations: [],
          sailings: [
            {
              departureTime: 'T1',
              serviceDate: '2026-09-25',
              vesselName: 'Chelan',
              annotationIndexes: [],
            },
          ],
        }),
      );
      expect(text).toContain('**Annotations:** none');
      expect(text).toContain('- T1 | serviceDate 2026-09-25 | Chelan');
      expect(text).not.toContain('- [');
    });

    it('says nothing about annotations when upstream sent none', () => {
      const text = render(
        getFerrySchedule.format!({
          ...pair,
          sailings: [{ departureTime: 'T1', serviceDate: '2026-09-25' }],
        }),
      );
      expect(text).not.toContain('Annotations');
      expect(text).toContain('- T1');
    });

    it('renders each sailing’s serviceDate after its times, a carried-over sailing’s earlier day included', () => {
      const text = render(
        getFerrySchedule.format!({
          ...pair,
          sailings: [
            {
              departureTime: '2026-11-05T09:35:00.000Z',
              departureTimeLocal: '2026-11-05T01:35:00.000-08:00',
              serviceDate: '2026-11-04',
              vesselName: 'Puyallup',
            },
            {
              departureTime: '2026-11-05T13:30:00.000Z',
              departureTimeLocal: '2026-11-05T05:30:00.000-08:00',
              serviceDate: '2026-11-05',
              vesselName: 'Puyallup',
            },
          ],
        }),
      );
      expect(text).toContain(
        '- 2026-11-05T01:35:00.000-08:00 (2026-11-05T09:35:00.000Z) | serviceDate 2026-11-04 | Puyallup\n' +
          '- 2026-11-05T05:30:00.000-08:00 (2026-11-05T13:30:00.000Z) | serviceDate 2026-11-05 | Puyallup',
      );
    });

    it('declares serviceDate as a required field naming the previous-day carryover', () => {
      const field = getFerrySchedule.output.shape.sailings.element.shape.serviceDate;
      expect(field.safeParse(undefined).success).toBe(false);
      expect(field.description).toContain('YYYY-MM-DD');
      expect(field.description).toContain('remainingOnly');
      expect(getFerrySchedule.input.shape.remainingOnly.description).toContain(
        "previous service day's sailings still to depart",
      );
      expect(getFerrySchedule.description).toContain(
        "a query after midnight also includes the previous service day's sailings still to depart",
      );
    });

    it('renders the pair-wide sailing note', () => {
      const text = render(
        getFerrySchedule.format!({
          ...pair,
          sailingNotes: 'Boarding pass required for vehicles (https://tinyurl.com/mptshczh).',
          sailings: [],
        }),
      );
      expect(text).toContain(
        '**Sailing notes:** Boarding pass required for vehicles (https://tinyurl.com/mptshczh).',
      );
    });

    it('keeps a vessel ID whose name is absent, and a multi-line note under its sailing', () => {
      const text = render(
        getFerrySchedule.format!({
          ...pair,
          annotations: ['Line one.\nLine two.'],
          sailings: [
            {
              departureTime: 'T1',
              serviceDate: '2026-09-25',
              vesselId: 25,
              annotationIndexes: [0, 4],
            },
          ],
        }),
      );
      expect(text).toContain(
        '- T1 | serviceDate 2026-09-25 | (vesselId 25)\n  - [0] Line one.\\\n    Line two.',
      );
      // An index format() is handed directly that points past the list is named, not dropped.
      expect(text).toContain('  - [4] not listed in annotations');
    });

    it('documents sailing timestamps as UTC on both time fields', () => {
      // tripDate is the Pacific service day while the sailing times are UTC, so an evening
      // sailing carries the next calendar date and the schemas must say so.
      const sailingShape = getFerrySchedule.output.shape.sailings.element.shape;
      expect(sailingShape.departureTime.description).toContain('UTC');
      expect(sailingShape.departureTime.description).toContain('tripDate');
      expect(sailingShape.arrivalTime.description).toContain('UTC');
    });
  });
});

// ---------------------------------------------------------------------------
// Pacific local time beside each UTC ferry time — schemas and format() wiring. The conversion
// itself is tabled in tests/services/wcf-date.test.ts.
// ---------------------------------------------------------------------------

describe('ferry times — a Pacific sibling beside each UTC value', () => {
  const render = formattedText;
  const depUtc = '2026-11-05T13:30:00.000Z';
  const depLocal = '2026-11-05T05:30:00.000-08:00';
  const arrUtc = '2026-11-05T14:05:00.000Z';
  const arrLocal = '2026-11-05T06:05:00.000-08:00';

  const timeFields = [
    [
      getFerrySchedule,
      getFerrySchedule.output.shape.sailings.element.shape,
      ['departureTime', 'arrivalTime'],
    ],
    [
      getVesselLocations,
      getVesselLocations.output.shape.vessels.element.shape,
      ['leftDock', 'eta', 'scheduledDeparture', 'timestamp'],
    ],
    [
      getTerminalSpace,
      getTerminalSpace.output.shape.terminals.element.shape.departingSpaces.element.shape,
      ['departure'],
    ],
    [getFerryAlerts, getFerryAlerts.output.shape.alerts.element.shape, ['publishDate']],
  ] as const;

  it.each(timeFields)(
    '$name declares a Pacific sibling for every UTC time',
    (_tool, shape, fields) => {
      const described = shape as Record<string, { description?: string } | undefined>;
      for (const field of fields) {
        expect(described[field]?.description).toContain('UTC');
        expect(described[`${field}Local`]?.description).toContain('America/Los_Angeles');
      }
    },
  );

  it.each(timeFields)('$name no longer asks the caller to convert a time', (tool) => {
    const surface = `${tool.description}\n${JSON.stringify(z.toJSONSchema(tool.output))}`;
    expect(surface).not.toMatch(/convert to America\/Los_Angeles/i);
  });

  it('wsdot_get_ferry_schedule renders each sailing time Pacific-first, and one without a sibling alone', () => {
    const text = render(
      getFerrySchedule.format!({
        sailings: [
          {
            departureTime: depUtc,
            departureTimeLocal: depLocal,
            arrivalTime: arrUtc,
            arrivalTimeLocal: arrLocal,
            serviceDate: '2026-11-05',
            vesselName: 'Wenatchee',
          },
          { departureTime: '6:00 AM', arrivalTime: '6:35 AM', serviceDate: '2026-11-05' },
        ],
      }),
    );
    expect(text).toContain(
      `- ${depLocal} (${depUtc}) → ${arrLocal} (${arrUtc}) | serviceDate 2026-11-05 | Wenatchee\n- 6:00 AM → 6:35 AM | serviceDate 2026-11-05`,
    );
  });

  it('wsdot_get_vessel_locations renders all four times Pacific-first, and ones without a sibling alone', () => {
    const text = render(
      getVesselLocations.format!({
        vessels: [
          {
            vesselName: 'Yakima',
            leftDock: depUtc,
            leftDockLocal: depLocal,
            eta: arrUtc,
            etaLocal: arrLocal,
            scheduledDeparture: '2026-11-05T13:25:00.000Z',
            scheduledDepartureLocal: '2026-11-05T05:25:00.000-08:00',
            opRouteAbbrev: [],
            timestamp: '2026-11-05T13:31:07.000Z',
            timestampLocal: '2026-11-05T05:31:07.000-08:00',
          },
          {
            vesselName: 'Tacoma',
            leftDock: '08:00 AM',
            eta: '08:35 AM',
            scheduledDeparture: '07:55 AM',
            opRouteAbbrev: [],
            timestamp: '08:01 AM',
          },
        ],
      }),
    );
    expect(text).toContain(`**Left Dock:** ${depLocal} (${depUtc})\n`);
    expect(text).toContain(`**ETA:** ${arrLocal} (${arrUtc})\n`);
    expect(text).toContain(
      '**Scheduled Departure:** 2026-11-05T05:25:00.000-08:00 (2026-11-05T13:25:00.000Z)\n',
    );
    expect(text).toContain(
      '**Position Timestamp:** 2026-11-05T05:31:07.000-08:00 (2026-11-05T13:31:07.000Z)\n',
    );
    expect(text).toContain(
      '**Left Dock:** 08:00 AM\n**ETA:** 08:35 AM\n**Scheduled Departure:** 07:55 AM\n**Routes:** none reported\n**Position Timestamp:** 08:01 AM\n',
    );
  });

  it('wsdot_get_terminal_space renders a departure Pacific-first, and one without a sibling alone', () => {
    const text = render(
      getTerminalSpace.format!({
        terminals: [
          {
            terminalId: 7,
            departingSpaces: [
              { departure: depUtc, departureLocal: depLocal, vesselName: 'Wenatchee' },
              { departure: '10:00 AM', vesselName: 'Tacoma' },
            ],
          },
        ],
      }),
    );
    expect(text).toContain(`**${depLocal} (${depUtc})** | Wenatchee\n**10:00 AM** | Tacoma`);
  });

  it('wsdot_get_ferry_alerts renders publishDate Pacific-first, and one without a sibling alone', () => {
    const text = render(
      getFerryAlerts.format!({
        alerts: [
          {
            alertId: 1,
            impactedRouteIds: [],
            publishDate: '2026-11-12T11:03:41.917Z',
            publishDateLocal: '2026-11-12T03:03:41.917-08:00',
          },
          { alertId: 2, impactedRouteIds: [], publishDate: 'yesterday' },
        ],
      }),
    );
    expect(text).toContain(
      '**Published:** 2026-11-12T03:03:41.917-08:00 (2026-11-12T11:03:41.917Z)\n',
    );
    expect(text).toContain('**Published:** yesterday\n');
  });
});

// ---------------------------------------------------------------------------
// Terminal IDs — what reaches the handler, checked on the wire through runToolContract
// ---------------------------------------------------------------------------

describe('terminal ID inputs', () => {
  const seattle = {
    terminalId: 7,
    terminalName: 'Seattle',
    departingSpaces: [{ departure: '2026-09-24T22:00:00.000Z', arrivingTerminalIds: [3] }],
  };

  it('wsdot_get_terminal_space accepts terminal 7 and filters to it', async () => {
    mockService.getTerminalSailingSpace.mockResolvedValue([seattle]);
    const result = await runToolContract(getTerminalSpace, { departingTerminalId: 7 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ terminalFilter: 7, totalCount: 1 });
  });

  it('wsdot_get_terminal_space answers an unknown positive ID with an empty page and a notice', async () => {
    mockService.getTerminalSailingSpace.mockResolvedValue([seattle]);
    const result = await runToolContract(getTerminalSpace, { departingTerminalId: 999 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ terminalFilter: 999, totalCount: 0 });
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'wsdot_get_ferry_terminals',
    );
  });

  it('wsdot_get_ferry_schedule accepts terminals 7 → 3 and forwards them', async () => {
    mockService.getSchedule.mockResolvedValue({
      departingTerminalName: 'Seattle',
      arrivingTerminalName: 'Bainbridge Island',
      tripDate: '2026-05-23',
      remainingOnly: false,
      sailings: [
        {
          departureTime: '2026-09-24T22:00:00.000Z',
          serviceDate: '2026-05-23',
          vesselName: 'Wenatchee',
        },
      ],
    });
    const result = await runToolContract(getFerrySchedule, {
      departingTerminalId: 7,
      arrivingTerminalId: 3,
    });
    expect(result.isError).toBeFalsy();
    expect(mockService.getSchedule).toHaveBeenCalledWith(
      7,
      3,
      '2026-05-23',
      false,
      expect.anything(),
      expect.any(Number),
    );
  });
});

describe('terminal IDs that are not positive integers are rejected before the handler runs', () => {
  it.each([0, -3, 7.5])('wsdot_get_terminal_space rejects departingTerminalId %j', async (id) => {
    mockService.getTerminalSailingSpace.mockResolvedValue([]);
    const error = wireError(await runToolContract(getTerminalSpace, { departingTerminalId: id }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.message).toContain('departingTerminalId');
    expect(mockService.getTerminalSailingSpace).not.toHaveBeenCalled();
  });

  it.each([
    { departingTerminalId: 7.5, arrivingTerminalId: 3, field: 'departingTerminalId' },
    { departingTerminalId: 0, arrivingTerminalId: 3, field: 'departingTerminalId' },
    { departingTerminalId: 7, arrivingTerminalId: -1, field: 'arrivingTerminalId' },
    { departingTerminalId: 7, arrivingTerminalId: 3.25, field: 'arrivingTerminalId' },
  ])(
    'wsdot_get_ferry_schedule rejects $departingTerminalId → $arrivingTerminalId as invalid_arguments, not invalid_terminal_pair',
    async ({ field, ...ids }) => {
      const error = wireError(await runToolContract(getFerrySchedule, ids));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toContain(field);
      expect(mockService.getSchedule).not.toHaveBeenCalled();
    },
  );
});
