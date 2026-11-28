/**
 * @fileoverview Toll normalization and inference through the real Traffic API service and tool.
 * @module tests/tools/toll-wire.test
 */

import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTollRates } from '@/mcp-server/tools/definitions/get-toll-rates.tool.js';
import { initTrafficApiService } from '@/services/traffic/traffic-service.js';
import type { RawTollRate } from '@/services/traffic/types.js';
import { formattedText, wireError } from '../helpers/assertions.js';

vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({ accessCode: 'test-access-code' }),
}));

const TOLLS_URL = /\/TollRates\/TollRatesREST\.svc\/GetTollRatesAsJson\?/;
const BIDIRECTIONAL_NOTICE = 'On SR 99 and SR 520, toll rates apply in both directions.';
let http: ReturnType<typeof createFetchMock>;

beforeEach(() => {
  http = createFetchMock();
  http.install();
  initTrafficApiService({} as never, {} as never);
});

afterEach(() => http.restore());

function rawRate(
  trip: string,
  route: string,
  start: number,
  end: number,
  cents: number | null,
): RawTollRate {
  return {
    TripName: trip,
    StateRoute: route,
    StartMilepost: start,
    EndMilepost: end,
    CurrentToll: cents,
    TravelDirection: route === '520' ? 'E' : 'S',
  };
}

function serve(rates: RawTollRate[]) {
  http.route({ match: TOLLS_URL, respond: () => Response.json(rates) });
}

function wireText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return result.content.map((_, index) => formattedText(result.content, index)).join('\n');
}

describe('wsdot_get_toll_rates on the wire', () => {
  it('retains the raw route, direction, endpoints, amounts, and feed ordering across pages', async () => {
    serve([
      {
        ...rawRate('520-first', '520', 1.6, 4.2, 690),
        StartLocationName: 'EB 78th Ave',
        EndLocationName: 'WB 78th Ave',
      },
      rawRate('unrelated', '099', 3, 5, 210),
      rawRate('520-second', '520', 4.2, 1.6, 490),
    ]);
    const first = await runToolContract(getTollRates, { stateRoute: 'SR 520', limit: 1 });
    const second = await runToolContract(getTollRates, {
      stateRoute: 'SR 520',
      limit: 1,
      offset: 1,
    });
    expect(first.structuredContent).toMatchObject({
      rates: [
        {
          tripName: '520-first',
          stateRoute: '520',
          travelDirection: 'E',
          startLocationName: 'EB 78th Ave',
          endLocationName: 'WB 78th Ave',
          startMilepost: 1.6,
          endMilepost: 4.2,
          tollRateInDollars: 6.9,
        },
      ],
      totalCount: 2,
      nextOffset: 1,
      hasMore: true,
      appliedFilters: { stateRoute: 'SR 520' },
    });
    expect(second.structuredContent).toMatchObject({
      rates: [{ tripName: '520-second', tollRateInDollars: 4.9 }],
      totalCount: 2,
      nextOffset: null,
      hasMore: false,
    });
    expect(formattedText(first.content)).toContain('**Rate:** $6.90');
    expect(formattedText(second.content)).toContain('**Rate:** $4.90');
    expect(http.calls).toHaveLength(2);
  });

  it.each([
    ['099', 'SR 99'],
    ['520', 'SR 520'],
  ])('infers %s rates across reverse spans and a page split', async (route, stateRoute) => {
    serve([
      {
        ...rawRate('mail', route, 4.2, 1.6, 440),
        StartLocationName: 'First endpoint',
        EndLocationName: 'Second endpoint',
      },
      rawRate('pass', route, 1.6, 4.2, 240),
    ]);
    const first = await runToolContract(getTollRates, { stateRoute, limit: 1 });
    const second = await runToolContract(getTollRates, { stateRoute, limit: 1, offset: 1 });
    expect(first.structuredContent).toMatchObject({
      rates: [{ inferredPaymentMethod: 'Pay By Mail' }],
      totalCount: 2,
      nextOffset: 1,
      hasMore: true,
    });
    expect(second.structuredContent).toMatchObject({
      rates: [{ inferredPaymentMethod: 'Good To Go' }],
      totalCount: 2,
      nextOffset: null,
      hasMore: false,
    });
    for (const [result, label] of [
      [first, 'Pay By Mail'],
      [second, 'Good To Go'],
    ] as const) {
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(BIDIRECTIONAL_NOTICE),
      });
      expect(wireText(result)).toContain(BIDIRECTIONAL_NOTICE);
      expect(formattedText(result.content)).toContain(`**Inferred Payment Method:** ${label}`);
    }
    const text = formattedText(first.content);
    expect(text).toContain(`**Feed Direction Code:** ${route === '520' ? 'E' : 'S'}`);
    expect(text).toContain('**Feed Start:** First endpoint');
    expect(text).toContain('**Feed End:** Second endpoint');
    expect(http.calls).toHaveLength(2);
  });

  it('keeps SR 509 ordered spans separate even though the direction codes match', async () => {
    serve([
      rawRate('a', '509', 20.92, 20.5, 440),
      rawRate('b', '509', 20.5, 20.92, 180),
      rawRate('c', '509', 20.92, 20.5, 240),
      rawRate('d', '509', 20.5, 20.92, 380),
    ]);
    const result = await runToolContract(getTollRates, { stateRoute: 'SR 509' });
    expect(result.structuredContent).toMatchObject({
      rates: [
        { tripName: 'a', travelDirection: 'S', inferredPaymentMethod: 'Pay By Mail' },
        { tripName: 'b', travelDirection: 'S', inferredPaymentMethod: 'Good To Go' },
        { tripName: 'c', travelDirection: 'S', inferredPaymentMethod: 'Good To Go' },
        { tripName: 'd', travelDirection: 'S', inferredPaymentMethod: 'Pay By Mail' },
      ],
      totalCount: 4,
    });
    const text = formattedText(result.content);
    const hints = [...text.matchAll(/\*\*Inferred Payment Method:\*\* ([^\n]+)/g)];
    expect(hints.map((m) => m[1])).toEqual([
      'Pay By Mail',
      'Good To Go',
      'Good To Go',
      'Pay By Mail',
    ]);
    expect(text).toContain('**Feed Direction Code:** S');
    expect(wireText(result)).not.toContain(BIDIRECTIONAL_NOTICE);
    expect(http.calls).toHaveLength(1);
  });

  it('omits inference for sparse, ambiguous, unpaired, wrong-spread, and other facilities', async () => {
    const rates = [
      rawRate('ambiguous-mail', '099', 1, 2, 400),
      rawRate('ambiguous-pass', '099', 2, 1, 200),
      rawRate('missing-price', '099', 2, 1, null),
      { ...rawRate('missing-milepost', '099', 3, 4, 400), EndMilepost: null },
      rawRate('unpaired', '099', 4, 3, 200),
      rawRate('wrong-spread-high', '520', 3, 4, 399),
      rawRate('wrong-spread-low', '520', 4, 3, 200),
      rawRate('fractional-cents-high', '520', 5, 6, 400.5),
      rawRate('fractional-cents-low', '520', 6, 5, 200.5),
      rawRate('direction-a', '509', 7, 8, 440),
      rawRate('direction-b', '509', 8, 7, 240),
      rawRate('express-lane-high', '405', 9, 10, 400),
      rawRate('express-lane-low', '405', 9, 10, 200),
    ];
    serve(rates);
    const result = await runToolContract(getTollRates, {});
    expect(result.structuredContent).toMatchObject({
      rates: rates.map(({ TripName }) => ({ tripName: TripName })),
      totalCount: 13,
    });
    const output = (result.structuredContent as { rates: object[] }).rates;
    for (const rate of output) expect(rate).not.toHaveProperty('inferredPaymentMethod');
    expect(formattedText(result.content)).not.toContain('Inferred Payment Method');
  });

  it('keeps inference when its partner is beyond the 500-row clamp', async () => {
    vi.stubEnv('WSDOT_CLAMP_LIMITS', 'true');
    try {
      serve([
        rawRate('mail', '520', 4.2, 1.6, 440),
        ...Array.from({ length: 499 }, (_, i) => rawRate(`other-${i}`, '405', 5, 6, 350)),
        rawRate('pass', '520', 1.6, 4.2, 240),
      ]);
      const first = await runToolContract(getTollRates, { limit: 501 });
      expect(first.structuredContent).toMatchObject({
        totalCount: 501,
        nextOffset: 500,
        hasMore: true,
        notice: expect.stringContaining('using limit 500'),
      });
      const firstRows = (first.structuredContent as { rates: object[] }).rates;
      expect(firstRows).toHaveLength(500);
      expect(firstRows[0]).toMatchObject({
        tripName: 'mail',
        inferredPaymentMethod: 'Pay By Mail',
      });
      expect(wireText(first)).toContain('**Inferred Payment Method:** Pay By Mail');
      const last = await runToolContract(getTollRates, { offset: 500 });
      expect(last.structuredContent).toMatchObject({
        rates: [{ tripName: 'pass', inferredPaymentMethod: 'Good To Go' }],
        totalCount: 501,
        nextOffset: null,
        hasMore: false,
      });
      expect(wireText(last)).toContain('**Inferred Payment Method:** Good To Go');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('describes an empty feed and a past-end page without inferring a method', async () => {
    http.route({ match: TOLLS_URL, once: true, respond: Response.json([]) });
    const empty = await runToolContract(getTollRates, {});
    expect(empty.structuredContent).toMatchObject({
      rates: [],
      totalCount: 0,
      nextOffset: null,
      hasMore: false,
    });
    expect(wireText(empty)).toContain('No toll rate data available.');
    serve([rawRate('mail', '520', 4.2, 1.6, 440), rawRate('pass', '520', 1.6, 4.2, 240)]);
    const pastEnd = await runToolContract(getTollRates, { offset: 2 });
    expect(pastEnd.structuredContent).toMatchObject({
      rates: [],
      totalCount: 2,
      nextOffset: null,
      hasMore: false,
      notice: expect.stringContaining('Offset 2 is past the end of 2'),
    });
    expect(wireText(pastEnd)).toContain('Offset 2 is past the end of 2');
    expect(wireText(pastEnd)).not.toContain(BIDIRECTIONAL_NOTICE);
  });

  it('rejects an invalid offset before fetching', async () => {
    const result = await runToolContract(getTollRates, { offset: -1 });
    expect(wireError(result).data).toMatchObject({
      reason: 'invalid_arguments',
      recovery: { hint: expect.stringContaining('offset') },
    });
    expect(wireText(result)).toContain('(reason invalid_arguments)');
    expect(wireText(result)).toContain('offset: Too small');
    expect(http.calls).toHaveLength(0);
  });
});
