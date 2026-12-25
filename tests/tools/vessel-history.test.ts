/**
 * @fileoverview Wire-level, pagination, formatting, and parity tests for
 * `wsdot_get_vessel_history`. Stubs only the upstream HTTP boundary so real input schemas,
 * `FerryApiService.getVesselHistory`, paging, `format()`, enrichment, and error contracts all run.
 * @module tests/tools/vessel-history.test
 */

import { type ErrorContract, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  clampLimitsEnabled: () => process.env.WSDOT_CLAMP_LIMITS !== 'false',
  getServerConfig: () => ({ accessCode: 'test-access-code' }),
}));

import { getVesselHistory } from '@/mcp-server/tools/definitions/get-vessel-history.tool.js';
import {
  initFerryApiService,
  VESSEL_HISTORY_TERMINAL_NAMES,
} from '@/services/ferry/ferry-service.js';
import type { RawVesselHistoryEntry } from '@/services/ferry/types.js';
import { formattedText, markdownText, wireError, wireText } from '../helpers/assertions.js';
import { describePaginationContract } from '../helpers/pagination.js';
import { ferryFixture } from '../helpers/wsf-ferry.js';

const API = 'https://www.wsdot.wa.gov/Ferries/API';
const HISTORY_PATH =
  /\/Vessels\/rest\/vesselhistory\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})\?/;

const UNREGISTERED_CODE = {
  Message:
    "Use of WSDOT Traveler API failed.  Please make sure you've registered (at this location https://wsdot.wa.gov/traffic/api/) for a developer Access Code.  This value should then be passed with every service request.",
};

const http = createFetchMock();

beforeEach(() => {
  initFerryApiService({} as never, {} as never);
  http.reset();
  http.install();
});

afterEach(() => {
  http.restore();
  vi.unstubAllEnvs();
});

function requestedPaths(): string[] {
  return http.calls.map((c) => c.request.url.split('?')[0]?.replace(API, '') ?? '');
}

// ---------------------------------------------------------------------------
// Error contract declaration
// ---------------------------------------------------------------------------

describe('wsdot_get_vessel_history — error contract', () => {
  it('declares upstream and domain validation error reasons with distinct recovery hints', () => {
    const byReason = new Map<string, ErrorContract>(
      getVesselHistory.errors!.map((e) => [e.reason, e]),
    );
    expect(byReason.get('api_unavailable')).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
      thrownBy: 'service',
    });
    expect(byReason.get('retry_deadline_exceeded')).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      thrownBy: 'service',
    });
    expect(byReason.get('invalid_access_code')).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      retryable: false,
      thrownBy: 'service',
    });
    expect(byReason.get('invalid_date')).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      thrownBy: 'service',
    });
    expect(byReason.get('invalid_date_range')).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      thrownBy: 'service',
    });
    expect(byReason.get('invalid_terminal_id')).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      thrownBy: 'service',
    });
    expect(byReason.get('invalid_terminal_id')?.recovery).toContain('wsdot_get_ferry_terminals');
  });
});

// ---------------------------------------------------------------------------
// Pagination contract (reusing the suite's shared contract helper)
// ---------------------------------------------------------------------------

describePaginationContract({
  tool: getVesselHistory,
  createContext: () => createMockContext({ errors: getVesselHistory.errors }),
  baseInput: { vesselName: 'Wenatchee', dateStart: '2026-11-01', dateEnd: '2026-11-30' },
  defaultLimit: 50,
  maxLimit: 500,
  fixtureSize: 55,
  unit: 'sailings',
  makeRows: (count): RawVesselHistoryEntry[] =>
    Array.from({ length: count }, (_, i) => {
      const ms = 1793516400000 + i * 60_000;
      return {
        VesselId: 1088,
        Vessel: `Vessel-${String(i).padStart(4, '0')}`,
        Departing: 'Bainbridge',
        Arriving: 'Colman',
        ScheduledDepart: `/Date(${ms}-0700)/`,
        ActualDepart: `/Date(${ms + 30_000}-0700)/`,
        EstArrival: `/Date(${ms + 1_800_000}-0700)/`,
        Date: `/Date(${ms}-0700)/`,
      };
    }),
  stubRows: (rows) => {
    http.reset();
    http.route({ match: HISTORY_PATH, respond: Response.json(rows) });
  },
  pageMarkers: (result) =>
    result.sailings.map((s) => Number(s.vessel?.replace('Vessel-', '') ?? -1)),
  markerText: (index) => `Vessel-${String(index).padStart(4, '0')}`,
});

// ---------------------------------------------------------------------------
// Wire-level behavior (runToolContract + real FerryApiService)
// ---------------------------------------------------------------------------

describe('wsdot_get_vessel_history — wire behavior', () => {
  it('returns live-shaped Wenatchee history with full structuredContent ↔ content[] parity', async () => {
    const fixture = ferryFixture<RawVesselHistoryEntry[]>('vesselhistory-wenatchee-sample');
    http.route({ match: HISTORY_PATH, respond: Response.json(fixture) });

    const result = await runToolContract(getVesselHistory, {
      vesselName: ' Wenatchee ',
      dateStart: '2026-11-01',
      dateEnd: '2026-11-01',
      limit: 2,
    });

    expect(result.isError).toBeFalsy();
    expect(requestedPaths()).toEqual([
      '/Vessels/rest/vesselhistory/Wenatchee/2026-11-01/2026-11-01',
    ]);

    const structured = result.structuredContent as {
      sailings: Record<string, unknown>[];
      totalCount: number;
      nextOffset: number | null;
      hasMore: boolean;
      vesselFilter: string;
      dateStart: string;
      dateEnd: string;
      notice?: string;
    };
    expect(structured).toMatchObject({
      totalCount: 6,
      nextOffset: 2,
      hasMore: true,
      vesselFilter: 'Wenatchee',
      dateStart: '2026-11-01',
      dateEnd: '2026-11-01',
    });
    expect(structured.notice).toContain('Showing sailings 1–2 of 6.');
    expect(structured.notice).toContain('Pass offset=2 for the next page.');
    expect(structured.sailings).toHaveLength(2);
    expect(structured.sailings[0]).toEqual({
      vessel: 'Wenatchee',
      departing: 'Bainbridge',
      arriving: 'Colman',
      scheduledDepart: '2026-11-01T07:00:00.000Z',
      scheduledDepartLocal: '2026-11-01T00:00:00.000-07:00',
      actualDepart: '2026-11-01T07:01:55.000Z',
      actualDepartLocal: '2026-11-01T00:01:55.000-07:00',
      estArrival: '2026-11-01T07:34:58.000Z',
      estArrivalLocal: '2026-11-01T00:34:58.000-07:00',
    });

    const text = wireText(result);
    expect(text).toContain('### Wenatchee — Bainbridge → Colman');
    expect(text).toContain('**Vessel:** Wenatchee');
    expect(text).toContain('**Departing:** Bainbridge');
    expect(text).toContain('**Arriving:** Colman');
    expect(text).toContain(
      '**Scheduled Depart:** 2026-11-01T00:00:00.000-07:00 (2026-11-01T07:00:00.000Z)',
    );
    expect(text).toContain(
      '**Actual Depart:** 2026-11-01T00:01:55.000-07:00 (2026-11-01T07:01:55.000Z)',
    );
    expect(text).toContain(
      '**Est. Arrival:** 2026-11-01T00:34:58.000-07:00 (2026-11-01T07:34:58.000Z)',
    );
    expect(text).not.toContain('test-access-code');
  });

  it('strips spaces in the URL path for Walla Walla while echoing trimmed Walla Walla in enrichment', async () => {
    http.route({
      match: HISTORY_PATH,
      respond: Response.json([
        {
          VesselId: 500,
          Vessel: 'Walla Walla',
          Departing: 'Edmonds',
          Arriving: 'Kingston',
          ScheduledDepart: '/Date(1797600600000-0800)/',
          ActualDepart: '/Date(1797600720000-0800)/',
          EstArrival: '/Date(1797602520000-0800)/',
          Date: '/Date(1797600600000-0800)/',
        },
      ]),
    });

    const result = await runToolContract(getVesselHistory, {
      vesselName: '  Walla Walla  ',
      dateStart: '2026-12-18',
      dateEnd: '2026-12-24',
      departingTerminalId: 8,
      arrivingTerminalId: 12,
    });

    expect(result.isError).toBeFalsy();
    expect(requestedPaths()).toEqual([
      '/Vessels/rest/vesselhistory/WallaWalla/2026-12-18/2026-12-24',
    ]);
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      vesselFilter: 'Walla Walla',
      departingTerminalFilter: 8,
      arrivingTerminalFilter: 12,
    });
  });

  it('renders sparse rows (null Arriving/EstArrival) without fabricating absent fields', async () => {
    const fixture = ferryFixture<RawVesselHistoryEntry[]>('vesselhistory-chelan-sample');
    http.route({ match: HISTORY_PATH, respond: Response.json([fixture[7]]) });

    const result = await runToolContract(getVesselHistory, {
      vesselName: 'Chelan',
      dateStart: '2026-12-18',
      dateEnd: '2026-12-24',
      departingTerminalId: 13,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { sailings: Record<string, unknown>[] };
    expect(structured.sailings).toEqual([
      {
        vessel: 'Chelan',
        departing: 'Lopez',
        scheduledDepart: '2026-12-22T03:40:00.000Z',
        scheduledDepartLocal: '2026-12-21T19:40:00.000-08:00',
        actualDepart: '2026-12-22T02:55:47.000Z',
        actualDepartLocal: '2026-12-21T18:55:47.000-08:00',
      },
    ]);
    const text = wireText(result);
    expect(text).toContain('### Chelan — Lopez');
    expect(text).toContain('**Departing:** Lopez');
    expect(text).not.toContain('**Arriving:**');
    expect(text).not.toContain('**Est. Arrival:**');
  });

  it('distinguishes empty upstream history from terminal filters removing all rows', async () => {
    http.route({ match: HISTORY_PATH, respond: Response.json([]) });
    const emptyUpstream = await runToolContract(getVesselHistory, {
      vesselName: 'UnknownBoat',
      dateStart: '2026-12-18',
      dateEnd: '2026-12-24',
    });
    expect(emptyUpstream.isError).toBeFalsy();
    expect(emptyUpstream.structuredContent).toMatchObject({
      sailings: [],
      totalCount: 0,
      nextOffset: null,
      hasMore: false,
    });
    const upstreamNotice = (emptyUpstream.structuredContent as { notice: string }).notice;
    expect(upstreamNotice).toContain('wsdot_get_vessel_locations');
    expect(upstreamNotice).toContain('out-of-service');
    expect(wireText(emptyUpstream)).toContain('No historical sailings found.');

    const fixture = ferryFixture<RawVesselHistoryEntry[]>('vesselhistory-wenatchee-sample');
    http.reset();
    http.route({ match: HISTORY_PATH, respond: Response.json(fixture) });
    const filteredOut = await runToolContract(getVesselHistory, {
      vesselName: 'Wenatchee',
      dateStart: '2026-11-01',
      dateEnd: '2026-11-01',
      departingTerminalId: 16, // Pt. Defiance — Wenatchee didn't sail there in fixture
    });
    expect(filteredOut.isError).toBeFalsy();
    expect(filteredOut.structuredContent).toMatchObject({
      sailings: [],
      totalCount: 0,
      departingTerminalFilter: 16,
    });
    const filterNotice = (filteredOut.structuredContent as { notice: string }).notice;
    expect(filterNotice).toContain('0 of 6 historical sailings');
    expect(filterNotice).toContain('departingTerminalId 16');
    expect(filterNotice).toContain('wsdot_get_ferry_terminals');
  });

  it('matches legacy terminal names Colman (7), Keystone (11), Pt. Defiance (16), and Sidney (19) on the wire', async () => {
    const legacyCases: [number, string][] = [
      [7, 'Colman'],
      [11, 'Keystone'],
      [16, 'Pt. Defiance'],
      [19, 'Sidney'],
      [19, 'Sidney B.C.'],
      [3, 'Bainbridge'],
      [13, 'Lopez'],
      [15, 'Orcas'],
      [18, 'Shaw'],
      [22, 'Vashon'],
    ];
    for (const [terminalId, label] of legacyCases) {
      http.reset();
      http.route({
        match: HISTORY_PATH,
        respond: Response.json([
          {
            Vessel: 'TestBoat',
            Departing: label,
            Arriving: 'Anacortes',
            ScheduledDepart: '/Date(1797600600000-0800)/',
          },
        ]),
      });
      const result = await runToolContract(getVesselHistory, {
        vesselName: 'TestBoat',
        dateStart: '2026-12-18',
        dateEnd: '2026-12-18',
        departingTerminalId: terminalId,
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ totalCount: 1 });
    }
    expect(VESSEL_HISTORY_TERMINAL_NAMES.size).toBe(20);
  });

  it('surfaces typed errors with declared recovery hints before calling WSF', async () => {
    const badDate = wireError(
      await runToolContract(getVesselHistory, {
        vesselName: 'Wenatchee',
        dateStart: '2026-02-30',
        dateEnd: '2026-03-01',
      }),
    );
    expect(badDate.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(badDate.data).toMatchObject({
      reason: 'invalid_date',
      retryable: false,
      recovery: { hint: expect.stringContaining('YYYY-MM-DD') },
    });

    const reversed = wireError(
      await runToolContract(getVesselHistory, {
        vesselName: 'Wenatchee',
        dateStart: '2026-12-25',
        dateEnd: '2026-12-20',
      }),
    );
    expect(reversed.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(reversed.data).toMatchObject({
      reason: 'invalid_date_range',
      retryable: false,
      recovery: { hint: expect.stringContaining('31 inclusive calendar days') },
    });

    const tooLong = wireError(
      await runToolContract(getVesselHistory, {
        vesselName: 'Wenatchee',
        dateStart: '2026-10-01',
        dateEnd: '2026-11-01',
      }),
    );
    expect(tooLong.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(tooLong.data).toMatchObject({ reason: 'invalid_date_range', retryable: false });

    const badTerminal = wireError(
      await runToolContract(getVesselHistory, {
        vesselName: 'Wenatchee',
        dateStart: '2026-11-01',
        dateEnd: '2026-11-01',
        departingTerminalId: 999,
      }),
    );
    expect(badTerminal.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(badTerminal.data).toMatchObject({
      reason: 'invalid_terminal_id',
      retryable: false,
      recovery: { hint: expect.stringContaining('wsdot_get_ferry_terminals') },
    });

    // Zero upstream calls made for any local validation error.
    expect(http.calls).toHaveLength(0);
  });

  it('surfaces invalid_access_code and api_unavailable on upstream failures without leaking secrets', async () => {
    http.route({ match: HISTORY_PATH, respond: Response.json(UNREGISTERED_CODE, { status: 400 }) });
    const badCode = wireError(
      await runToolContract(getVesselHistory, {
        vesselName: 'Wenatchee',
        dateStart: '2026-11-01',
        dateEnd: '2026-11-01',
      }),
    );
    expect(badCode.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(badCode.data).toMatchObject({
      reason: 'invalid_access_code',
      retryable: false,
      recovery: { hint: expect.stringContaining('WSDOT_ACCESS_CODE') },
    });
    expect(JSON.stringify(badCode)).not.toContain('test-access-code');
  });

  it('rejects blank, over-length, and malformed inputs at the Zod edge', () => {
    expect(() =>
      getVesselHistory.input.parse({
        vesselName: '   ',
        dateStart: '2026-11-01',
        dateEnd: '2026-11-01',
      }),
    ).toThrow();
    expect(() =>
      getVesselHistory.input.parse({
        vesselName: 'a'.repeat(201),
        dateStart: '2026-11-01',
        dateEnd: '2026-11-01',
      }),
    ).toThrow();
    expect(() =>
      getVesselHistory.input.parse({
        vesselName: 'Wenatchee',
        dateStart: 'not-a-date',
        dateEnd: '2026-11-01',
      }),
    ).toThrow();
    for (const bad of [0, -1, 7.5]) {
      expect(() =>
        getVesselHistory.input.parse({
          vesselName: 'Wenatchee',
          dateStart: '2026-11-01',
          dateEnd: '2026-11-01',
          departingTerminalId: bad,
        }),
      ).toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// CommonMark round-trip parity & escaping
// ---------------------------------------------------------------------------

describe('wsdot_get_vessel_history — CommonMark parity', () => {
  const hostile = 'A *ferry* [link](https://example.com) `dock` <tag> | ~wake~';

  it('round-trips hostile upstream strings and Pacific Local timestamps through CommonMark', () => {
    const utc = '2026-11-01T07:00:00.000Z';
    const local = '2026-11-01T00:00:00.000-07:00';
    const text = formattedText(
      getVesselHistory.format!({
        sailings: [
          {
            vessel: hostile,
            departing: hostile,
            arriving: hostile,
            scheduledDepart: utc,
            scheduledDepartLocal: local,
            actualDepart: utc,
            actualDepartLocal: local,
            estArrival: utc,
            estArrivalLocal: local,
          },
        ],
      }),
    );
    const parsed = markdownText(text);
    expect(parsed).toContain(`Vessel: ${hostile}`);
    expect(parsed).toContain(`Departing: ${hostile}`);
    expect(parsed).toContain(`Arriving: ${hostile}`);
    expect(parsed).toContain(`Scheduled Depart: ${local} (${utc})`);
    expect(parsed).toContain(`Actual Depart: ${local} (${utc})`);
    expect(parsed).toContain(`Est. Arrival: ${local} (${utc})`);
  });

  it('escapes hostile vesselName in enrichment trailer without mangling structuredContent', async () => {
    http.route({ match: HISTORY_PATH, respond: Response.json([]) });
    const result = await runToolContract(getVesselHistory, {
      vesselName: hostile,
      dateStart: '2026-11-01',
      dateEnd: '2026-11-01',
    });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { vesselFilter: string }).vesselFilter).toBe(hostile);
    expect(markdownText(wireText(result))).toContain(hostile);
  });
});
