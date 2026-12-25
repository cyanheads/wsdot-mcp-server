/**
 * @fileoverview Toll normalization and inference through the real Traffic API service and tool.
 * @module tests/tools/toll-wire.test
 */

import { readFileSync } from 'node:fs';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTollRates } from '@/mcp-server/tools/definitions/get-toll-rates.tool.js';
import { initTrafficApiService } from '@/services/traffic/traffic-service.js';
import type { RawTollRate, RawTollTripRateVersion } from '@/services/traffic/types.js';
import { formattedText, wireError, wireText } from '../helpers/assertions.js';

vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({ accessCode: 'test-access-code' }),
}));

const TOLLS_URL = /\/TollRates\/TollRatesREST\.svc\/GetTollRatesAsJson\?/;
const TRIP_RATES_URL = /\/TollRates\/TollRatesREST\.svc\/GetTollTripRatesAsJson\?/;
const BIDIRECTIONAL_NOTICE = 'On SR 99 and SR 520, toll rates apply in both directions.';

const LIVE_TOLL_RATES: RawTollRate[] = JSON.parse(
  readFileSync(new URL('../fixtures/wsdot-tolls/get-toll-rates.json', import.meta.url), 'utf8'),
);
const LIVE_TRIP_RATES: unknown = JSON.parse(
  readFileSync(
    new URL('../fixtures/wsdot-tolls/get-toll-trip-rates.json', import.meta.url),
    'utf8',
  ),
);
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

function serve(rates: RawTollRate[], tripRates: RawTollTripRateVersion = { Trips: [] }) {
  http.route({ match: TOLLS_URL, respond: () => Response.json(rates) });
  http.route({ match: TRIP_RATES_URL, respond: () => Response.json(tripRates) });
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
    expect(http.calls).toHaveLength(4);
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
    expect(http.calls).toHaveLength(4);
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
    expect(http.calls).toHaveLength(2);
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
    http.route({ match: TRIP_RATES_URL, once: true, respond: Response.json({ Trips: [] }) });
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

  it('distinguishes FREE lanes, never-priced MinValue rows, and unposted zero/negative tolls on the live fixture (#77)', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({ match: TRIP_RATES_URL, respond: () => Response.json(LIVE_TRIP_RATES) });

    // Full corpus check over all 84 live rows: 71 active (8 positive + 63 FREE) + 13 MinValue omitted.
    const all = await runToolContract(getTollRates, { limit: 100 });
    const allRows = (
      all.structuredContent as {
        rates: Array<{
          tripName?: string;
          stateRoute?: string;
          tollRateInDollars?: number;
          inferredPaymentMethod?: string;
          message?: string;
        }>;
      }
    ).rates;
    expect(allRows).toHaveLength(84);
    const omitted = allRows.filter((r) => r.tollRateInDollars === undefined);
    const free = allRows.filter((r) => r.tollRateInDollars === 0);
    const positive = allRows.filter((r) => (r.tollRateInDollars ?? -1) > 0);
    expect(omitted).toHaveLength(13);
    expect(free).toHaveLength(63);
    expect(positive).toHaveLength(8);
    expect(omitted.every((r) => r.stateRoute === '167')).toBe(true);
    expect(free.every((r) => r.message === 'FREE')).toBe(true);
    // Positive SR 99, SR 509, and SR 520 pairs still get inferredPaymentMethod unchanged.
    expect(positive.every((r) => r.inferredPaymentMethod !== undefined)).toBe(true);

    const sr167 = await runToolContract(getTollRates, { stateRoute: 'SR 167', limit: 60 });
    const rows = (
      sr167.structuredContent as {
        rates: Array<{ tripName?: string; tollRateInDollars?: number; message?: string }>;
      }
    ).rates;
    expect(rows).toHaveLength(45);

    const minValueRow = rows.find((r) => r.tripName === '167tp01898');
    expect(minValueRow).toBeDefined();
    expect(minValueRow).not.toHaveProperty('tollRateInDollars');
    expect(minValueRow).not.toHaveProperty('message');

    const freeRow = rows.find((r) => r.tripName === '167tp01886');
    expect(freeRow).toMatchObject({ tollRateInDollars: 0, message: 'FREE' });

    const text = formattedText(sr167.content);
    expect(text).toContain('**Rate:** Not available');
    expect(text).toContain('**Rate:** $0.00');
    expect(text).toContain('**Message:** FREE');
  });

  it('applies Rules 1–3 on synthetic edge cases: negative tolls, non-FREE zero messages, and sparse rows without TimeUpdated (#77)', async () => {
    serve(
      [
        { ...rawRate('neg-toll', '167', 10, 12, -100), TimeUpdated: '/Date(1798186487144-0800)/' },
        {
          ...rawRate('min-val-positive', '167', 10, 12, 250),
          TimeUpdated: '/Date(-62135568000000-0800)/',
        },
        {
          ...rawRate('zero-blank-msg', '509', 20.5, 20.92, 0),
          TimeUpdated: '/Date(1798186487144-0800)/',
        },
        {
          ...rawRate('zero-closed-msg', '405', 13, 18, 0),
          TimeUpdated: '/Date(1798186487144-0800)/',
        },
        {
          ...rawRate('zero-free-lower', '405', 18, 22, 0),
          TimeUpdated: '/Date(1798186487144-0800)/',
        },
        // Sparse payload omitting TimeUpdated completely: NOT treated as MinValue!
        { TripName: 'sparse-positive', StateRoute: '520', CurrentToll: 335 },
      ],
      {
        Trips: [
          { TripName: 'neg-toll', Toll: -1, Message: 'CLOSED' },
          { TripName: 'zero-blank-msg', Toll: 0, Message: '' },
          { TripName: 'zero-closed-msg', Toll: 0, Message: 'HOV ONLY' },
          { TripName: 'zero-free-lower', Toll: 0, Message: ' free ' },
        ],
      },
    );

    const result = await runToolContract(getTollRates, {});
    const rows = (
      result.structuredContent as {
        rates: Array<{ tripName?: string; tollRateInDollars?: number; message?: string }>;
      }
    ).rates;
    const byTrip = new Map(rows.map((r) => [r.tripName, r]));

    expect(byTrip.get('neg-toll')).not.toHaveProperty('tollRateInDollars');
    expect(byTrip.get('neg-toll')?.message).toBe('CLOSED');
    expect(byTrip.get('min-val-positive')).not.toHaveProperty('tollRateInDollars');
    expect(byTrip.get('zero-blank-msg')).not.toHaveProperty('tollRateInDollars');
    expect(byTrip.get('zero-blank-msg')).not.toHaveProperty('message');
    expect(byTrip.get('zero-closed-msg')).not.toHaveProperty('tollRateInDollars');
    expect(byTrip.get('zero-closed-msg')?.message).toBe('HOV ONLY');
    expect(byTrip.get('zero-free-lower')).toMatchObject({ tollRateInDollars: 0, message: 'free' });
    expect(byTrip.get('sparse-positive')).toMatchObject({ tollRateInDollars: 3.35 });
  });

  it('degrades cleanly when GetTollTripRatesAsJson is unavailable, keeping $0.00 with a notice (#77)', async () => {
    http.route({
      match: TOLLS_URL,
      respond: () =>
        Response.json([
          {
            ...rawRate('167tp01886', '167', 18.86, 17.36, 0),
            TimeUpdated: '/Date(1798186487144-0800)/',
          },
          {
            ...rawRate('167tp01898', '167', 18.98, 12.2, 0),
            TimeUpdated: '/Date(-62135568000000-0800)/',
          },
        ]),
    });
    http.route({
      match: TRIP_RATES_URL,
      respond: () =>
        new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain' } }),
    });

    const result = await runToolContract(getTollRates, {});
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      rates: Array<{ tripName?: string; tollRateInDollars?: number }>;
      notice: string;
    };
    const activeZero = sc.rates.find((r) => r.tripName === '167tp01886');
    const minVal = sc.rates.find((r) => r.tripName === '167tp01898');
    // Rule 3: active 0 kept when trip-rate read fails; Rule 1 still drops MinValue.
    expect(activeZero?.tollRateInDollars).toBe(0);
    expect(minVal).not.toHaveProperty('tollRateInDollars');
    expect(sc.notice).toContain('Toll sign messages could not be read (WSDOT answered HTTP 400)');
    expect(sc.notice).toContain('$0.00');
    expect(wireText(result)).toContain('Toll sign messages could not be read');
  });

  it('propagates invalid_access_code from GetTollTripRatesAsJson instead of degrading (#77)', async () => {
    http.route({
      match: TOLLS_URL,
      respond: () => Response.json([rawRate('t', '520', 1, 2, 135)]),
    });
    http.route({
      match: TRIP_RATES_URL,
      respond: () => new Response('Unauthorized', { status: 401 }),
    });

    const result = await runToolContract(getTollRates, {});
    expect(wireError(result).data).toMatchObject({ reason: 'invalid_access_code' });
  });
});
