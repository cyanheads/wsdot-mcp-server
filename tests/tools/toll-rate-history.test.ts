/**
 * @fileoverview Wire and service tests for `wsdot_get_toll_rate_history` (#74):
 * Pacific date validation and conversion, 1-hour upstream window, cached metadata reuse,
 * ascending chronological ordering, dollar-unit & zero/negative omission, `nextFromDate`
 * continuation, 90-day retention and future-date notices, route/trip filters, degradation,
 * and `content[]` / `structuredContent` parity.
 * @module tests/tools/toll-rate-history.test
 */

import { readFileSync } from 'node:fs';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTollRateHistory } from '@/mcp-server/tools/definitions/get-toll-rate-history.tool.js';
import { initTrafficApiService } from '@/services/traffic/traffic-service.js';
import type { RawTollRate, RawTollTripRateVersion } from '@/services/traffic/types.js';
import { formattedText, markdownText, wireError, wireText } from '../helpers/assertions.js';

vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: () => ({ accessCode: 'test-access-code' }),
}));

const TOLLS_URL = /\/TollRates\/TollRatesREST\.svc\/GetTollRatesAsJson\?/;
const HISTORY_URL = /\/TollRates\/TollRatesREST\.svc\/GetTripRatesByDateAsJson\?/;

const LIVE_TOLL_RATES: RawTollRate[] = JSON.parse(
  readFileSync(new URL('../fixtures/wsdot-tolls/get-toll-rates.json', import.meta.url), 'utf8'),
);
const LIVE_HISTORY_15M: RawTollTripRateVersion[] = JSON.parse(
  readFileSync(
    new URL('../fixtures/wsdot-tolls/trip-rates-history-15m.json', import.meta.url),
    'utf8',
  ),
);

let http: ReturnType<typeof createFetchMock>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-25T08:15:00.000Z'));
  http = createFetchMock();
  http.install();
  initTrafficApiService({} as never, {} as never);
});

afterEach(() => {
  http.restore();
  vi.useRealTimers();
});

describe('wsdot_get_toll_rate_history on the wire', () => {
  it('fetches metadata concurrently on cold cache, returns ascending rows with dollar rates, and reuses cached metadata on the second call', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({ match: HISTORY_URL, respond: () => Response.json(LIVE_HISTORY_15M) });

    const first = await runToolContract(getTollRateHistory, {
      stateRoute: 'I-405',
      tripName: '405tp02898',
      fromDate: '2026-12-24T07:00',
    });

    expect(first.isError).toBeFalsy();
    // Cold cache: 1 GetTripRatesByDateAsJson + 1 GetTollRatesAsJson = 2 requests.
    expect(http.calls).toHaveLength(2);
    const historyCall = http.calls.find((c) => c.request.url.includes('GetTripRatesByDateAsJson'));
    expect(historyCall?.request.url).toContain('fromDate=12%2F24%2F2026%2007%3A00%3A00');
    expect(historyCall?.request.url).toContain('toDate=12%2F24%2F2026%2008%3A00%3A00');

    const sc = first.structuredContent as {
      rates: Array<{
        tripName?: string;
        stateRoute?: string;
        travelDirection?: string;
        startLocationName?: string;
        endLocationName?: string;
        tollRateInDollars?: number;
        message?: string;
        version?: number;
        setAt?: string;
        setAtLocal?: string;
      }>;
      totalCount: number;
      versionCount: number;
      nextFromDate: string | null;
      appliedFilters: { fromDate: string; stateRoute?: string; tripName?: string };
      notice: string;
    };

    expect(sc.totalCount).toBe(4);
    expect(sc.versionCount).toBe(4);
    // Ascending order: 500218 → 500219 → 500220 → 500221 (upstream was newest-first).
    expect(sc.rates.map((r) => r.version)).toEqual([500218, 500219, 500220, 500221]);
    expect(sc.rates[0]).toEqual({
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
    });
    // Latest LastUpdated in 15m fixture is 1798125279000 = 2026-12-24T07:14:39-08:00 → +1s = 07:14:40-08:00.
    expect(sc.nextFromDate).toBe('2026-12-24T07:14:40-08:00');
    expect(sc.appliedFilters).toEqual({
      fromDate: '2026-12-24T07:00',
      stateRoute: 'I-405',
      tripName: '405tp02898',
    });

    // Content parity check
    const text = wireText(first);
    expect(text).toContain('### SR 524 → NE 6th');
    expect(text).toContain('**Trip:** 405tp02898');
    expect(text).toContain('**Route:** I-405');
    expect(text).toContain('**Rate:** $1.00');
    expect(text).toContain('**Version:** 500218');
    expect(text).toContain('**Set At:** 2026-12-24T07:00:38.000-08:00 (2026-12-24T15:00:38.000Z)');
    expect(text).toContain('**Next Window:** 2026-12-24T07:14:40-08:00');
    expect(text).not.toContain('test-access-code');

    // Second call with nextFromDate verbatim: warm cache → ONLY 1 upstream request!
    const callsBefore = http.calls.length;
    const second = await runToolContract(getTollRateHistory, {
      stateRoute: 'I-405',
      tripName: '405TP02898', // case-insensitive match
      fromDate: sc.nextFromDate!,
    });
    expect(second.isError).toBeFalsy();
    expect(http.calls.length - callsBefore).toBe(1);
    const secondHistoryCall = http.calls.at(-1);
    expect(secondHistoryCall?.request.url).toContain('fromDate=12%2F24%2F2026%2007%3A14%3A40');
    expect(secondHistoryCall?.request.url).toContain('toDate=12%2F24%2F2026%2008%3A14%3A40');
  });

  it('converts UTC Z and non-Pacific offsets to Pacific wall-clock query parameters', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({ match: HISTORY_URL, respond: () => Response.json(LIVE_HISTORY_15M) });

    // 2026-12-24T15:00:00Z === 2026-12-24 07:00:00 PST
    await runToolContract(getTollRateHistory, {
      tripName: '405tp02898',
      fromDate: '2026-12-24T15:00:00Z',
    });
    const utcCall = http.calls.find((c) => c.request.url.includes('GetTripRatesByDateAsJson'));
    expect(utcCall?.request.url).toContain('fromDate=12%2F24%2F2026%2007%3A00%3A00');
    expect(utcCall?.request.url).toContain('toDate=12%2F24%2F2026%2008%3A00%3A00');

    // 2026-12-24T10:00:00-05:00 === 2026-12-24 07:00:00 PST
    await runToolContract(getTollRateHistory, {
      tripName: '405tp02898',
      fromDate: '2026-12-24T10:00:00-05:00',
    });
    const estCall = http.calls.at(-1);
    expect(estCall?.request.url).toContain('fromDate=12%2F24%2F2026%2007%3A00%3A00');
    expect(estCall?.request.url).toContain('toDate=12%2F24%2F2026%2008%3A00%3A00');
  });

  it('omits tollRateInDollars for active Toll: 0 with blank/non-FREE message and negative tolls on live fixture (#74 + #77)', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({ match: HISTORY_URL, respond: () => Response.json(LIVE_HISTORY_15M) });

    // Live fixture has 509tp02050 & 509tp02051 with Toll: 0.00, Message: "" across all 4 versions.
    const sr509 = await runToolContract(getTollRateHistory, {
      stateRoute: 'SR 509',
      fromDate: '2026-12-24T07:00',
    });
    const rows = (
      sr509.structuredContent as {
        rates: Array<{ tripName?: string; tollRateInDollars?: number; message?: string }>;
      }
    ).rates;
    expect(rows).toHaveLength(16); // 4 trips × 4 versions
    const blankZeroRows = rows.filter(
      (r) => r.tripName === '509tp02050' || r.tripName === '509tp02051',
    );
    expect(blankZeroRows).toHaveLength(8);
    for (const r of blankZeroRows) {
      expect(r).not.toHaveProperty('tollRateInDollars');
      expect(r).not.toHaveProperty('message');
    }
    const pricedRows = rows.filter(
      (r) => r.tripName === '509tp02092' || r.tripName === '509tp02093',
    );
    expect(pricedRows).toHaveLength(8);
    expect(pricedRows.every((r) => (r.tollRateInDollars ?? 0) > 0)).toBe(true);
    expect(formattedText(sr509.content)).toContain('**Rate:** Not available');
    expect(formattedText(sr509.content)).toContain('**Rate:** $1.80');
    expect(formattedText(sr509.content)).toContain('**Rate:** $3.80');
  });

  it('keeps Toll: 0 when Message is FREE and omits negative Toll while preserving non-blank message', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({
      match: HISTORY_URL,
      respond: () =>
        Response.json([
          {
            Version: 500300,
            LastUpdated: '/Date(1798124438000-0800)/',
            Trips: [
              { TripName: '167tp01886', Toll: 0, Message: 'FREE' },
              { TripName: '167tp01887', Toll: -1, Message: 'CLOSED' },
              { TripName: '405tp02898', Toll: 0, Message: 'HOV ONLY' },
            ],
          },
        ]),
    });

    const result = await runToolContract(getTollRateHistory, { fromDate: '2026-12-24T07:00' });
    const rows = (
      result.structuredContent as {
        rates: Array<{ tripName?: string; tollRateInDollars?: number; message?: string }>;
      }
    ).rates;
    const byTrip = new Map(rows.map((r) => [r.tripName, r]));
    expect(byTrip.get('167tp01886')).toMatchObject({ tollRateInDollars: 0, message: 'FREE' });
    expect(byTrip.get('167tp01887')).not.toHaveProperty('tollRateInDollars');
    expect(byTrip.get('167tp01887')?.message).toBe('CLOSED');
    expect(byTrip.get('405tp02898')).not.toHaveProperty('tollRateInDollars');
    expect(byTrip.get('405tp02898')?.message).toBe('HOV ONLY');
  });

  it('rejects malformed or impossible dates locally with invalid_date and makes 0 upstream requests', async () => {
    for (const bad of ['', '   ', 'not-a-date', '2026-02-30T07:00', '2026-12-24T25:00']) {
      const result = await runToolContract(getTollRateHistory, { fromDate: bad });
      expect(wireError(result).data).toMatchObject({
        reason: 'invalid_date',
        retryable: false,
      });
    }
    expect(http.calls).toHaveLength(0);
  });

  it('returns null nextFromDate once windowEnd >= now', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({ match: HISTORY_URL, respond: () => Response.json(LIVE_HISTORY_15M) });

    // System time is 2026-12-25T08:15:00Z = 2026-12-25T00:15:00-08:00; 30m earlier has windowEnd >= now.
    const nearNow = await runToolContract(getTollRateHistory, {
      tripName: '405tp02898',
      fromDate: '2026-12-24T23:45',
    });
    expect(nearNow.structuredContent).toMatchObject({
      nextFromDate: null,
      notice: expect.stringContaining('reached present'),
    });
    expect(wireText(nearNow)).toContain('**Next Window:** none');
  });

  it('emits distinct notices for >90-day retention, future dates, and empty in-retention windows', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({ match: HISTORY_URL, respond: () => Response.json([]) });

    // >90 days ago: 2026-09-01 vs now 2026-12-25
    const expired = await runToolContract(getTollRateHistory, { fromDate: '2026-09-01T07:00' });
    expect(expired.structuredContent).toMatchObject({
      rates: [],
      totalCount: 0,
      versionCount: 0,
      nextFromDate: null,
      notice: expect.stringContaining('90 days'),
    });

    // Future date
    const future = await runToolContract(getTollRateHistory, { fromDate: '2026-12-27T07:00' });
    expect(future.structuredContent).toMatchObject({
      rates: [],
      totalCount: 0,
      versionCount: 0,
      nextFromDate: null,
      notice: expect.stringContaining('in the future'),
    });

    // Empty inside retention → advances nextFromDate by +1h
    const emptyInWindow = await runToolContract(getTollRateHistory, {
      fromDate: '2026-12-24T03:00',
    });
    expect(emptyInWindow.structuredContent).toMatchObject({
      rates: [],
      totalCount: 0,
      versionCount: 0,
      nextFromDate: '2026-12-24T04:00:00-08:00',
      notice: expect.stringContaining('No toll rate versions were published'),
    });

    // Empty window straddling the 90-day cutoff (now = 2026-12-25T08:15Z → cutoff = 2026-09-26T08:15Z = 01:15-07:00):
    // fromMs (07:45Z) < cutoff <= windowEndMs (08:45Z) → advances nextFromDate into retention with continuation notice.
    const straddling = await runToolContract(getTollRateHistory, {
      fromDate: '2026-09-26T00:45:00-07:00',
    });
    const scStraddling = straddling.structuredContent as {
      nextFromDate: string | null;
      notice: string;
    };
    expect(scStraddling.nextFromDate).toBe('2026-09-26T01:45:00-07:00');
    expect(scStraddling.notice).toContain('No toll rate versions were published');
    expect(scStraddling.notice).toContain('Pass fromDate="2026-09-26T01:45:00-07:00"');
    expect(scStraddling.notice).not.toContain('90 days');

    // Empty window strictly before the 90-day cutoff (windowEndMs 08:00Z < cutoff 08:15Z) → null + retention notice.
    const justBeforeCutoff = await runToolContract(getTollRateHistory, {
      fromDate: '2026-09-26T00:00:00-07:00',
    });
    const scBefore = justBeforeCutoff.structuredContent as {
      nextFromDate: string | null;
      notice: string;
    };
    expect(scBefore.nextFromDate).toBeNull();
    expect(scBefore.notice).toContain('90 days');
    expect(scBefore.notice).not.toContain('Pass fromDate=');
  });

  it('stops continuation on non-tolled stateRoute filters while advancing when at least one requested route is tolled', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({ match: HISTORY_URL, respond: () => Response.json(LIVE_HISTORY_15M) });

    // Multi-route with one valid tolled route (SR 520) and one non-tolled route (I-5): advances nextFromDate.
    const partial = await runToolContract(getTollRateHistory, {
      stateRoute: 'I-5, SR 520',
      fromDate: '2026-12-24T07:00',
    });
    const scPartial = partial.structuredContent as {
      rates: Array<{ stateRoute?: string }>;
      nextFromDate: string | null;
      notice: string;
    };
    expect(scPartial.rates).toHaveLength(8); // 2 SR 520 trips × 4 versions
    expect(scPartial.nextFromDate).toBe('2026-12-24T07:14:40-08:00');
    expect(scPartial.notice).toContain('No tolled facility on I-5');
    expect(scPartial.notice).toContain('Pass fromDate="2026-12-24T07:14:40-08:00" to continue.');

    // Wrong-type / non-tolled single or multi-route: nextFromDate is null and no continuation hint.
    for (const nonTolled of ['SR 405', 'I-5', 'I-5, I-90']) {
      const result = await runToolContract(getTollRateHistory, {
        stateRoute: nonTolled,
        fromDate: '2026-12-24T07:00',
      });
      const sc = result.structuredContent as {
        rates: unknown[];
        totalCount: number;
        versionCount: number;
        nextFromDate: string | null;
        notice: string;
      };
      expect(sc.rates).toEqual([]);
      expect(sc.totalCount).toBe(0);
      expect(sc.versionCount).toBe(0);
      expect(sc.nextFromDate).toBeNull();
      expect(sc.notice).toContain(`No toll rate history matched stateRoute "${nonTolled}"`);
      expect(sc.notice).not.toContain('Pass fromDate=');
      expect(wireText(result)).toContain('**Next Window:** none');
    }

    // Valid tripName miss in a populated window still advances nextFromDate (trip might appear in a later hour).
    const badTrip = await runToolContract(getTollRateHistory, {
      tripName: '999tp99999',
      fromDate: '2026-12-24T07:00',
    });
    expect(badTrip.structuredContent).toMatchObject({
      rates: [],
      totalCount: 0,
      versionCount: 0,
      nextFromDate: '2026-12-24T07:14:40-08:00',
      notice: expect.stringContaining('No toll rate history matched tripName "999tp99999"'),
    });
  });

  it('stops continuation on a non-tolled stateRoute even when the upstream window has zero versions', async () => {
    http.route({ match: TOLLS_URL, respond: () => Response.json(LIVE_TOLL_RATES) });
    http.route({ match: HISTORY_URL, respond: () => Response.json([]) });

    const nonTolledEmpty = await runToolContract(getTollRateHistory, {
      stateRoute: 'I-5',
      fromDate: '2026-12-24T03:00',
    });
    const sc = nonTolledEmpty.structuredContent as {
      nextFromDate: string | null;
      notice: string;
    };
    expect(sc.nextFromDate).toBeNull();
    expect(sc.notice).toContain('No toll rate history matched stateRoute "I-5"');
    expect(sc.notice).not.toContain('Pass fromDate=');

    // Contrast: a valid tolled route on an empty in-retention window still advances by +1h.
    const tolledEmpty = await runToolContract(getTollRateHistory, {
      stateRoute: 'SR 520',
      fromDate: '2026-12-24T03:00',
    });
    expect(tolledEmpty.structuredContent).toMatchObject({
      nextFromDate: '2026-12-24T04:00:00-08:00',
      notice: expect.stringContaining('Pass fromDate="2026-12-24T04:00:00-08:00"'),
    });
  });

  it('degrades metadata cleanly when unfiltered, but fails when stateRoute requires metadata', async () => {
    http.route({
      match: TOLLS_URL,
      respond: () =>
        new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain' } }),
    });
    http.route({ match: HISTORY_URL, respond: () => Response.json(LIVE_HISTORY_15M) });

    // Unfiltered / tripName-only degrades cleanly with notice
    const degraded = await runToolContract(getTollRateHistory, {
      tripName: '405tp02898',
      fromDate: '2026-12-24T07:00',
    });
    expect(degraded.isError).toBeFalsy();
    expect(degraded.structuredContent).toMatchObject({
      totalCount: 4,
      notice: expect.stringContaining('Trip route and location metadata could not be read'),
    });

    // With stateRoute on a cold failed cache, fails with api_unavailable rather than returning a fake empty match
    const filtered = await runToolContract(getTollRateHistory, {
      stateRoute: 'I-405',
      fromDate: '2026-12-24T07:00',
    });
    expect(wireError(filtered).data).toMatchObject({ reason: 'api_unavailable' });
  });

  it('escapes upstream markdown metacharacters through CommonMark round-trip', () => {
    const value = 'A *closure* [detail](https://example.com) `bridge` <tag> | ~lane~';
    const blocks = getTollRateHistory.format!({
      rates: [
        {
          tripName: '405tp02898',
          stateRoute: '405',
          travelDirection: 'S',
          startLocationName: value,
          endLocationName: 'NE 6th',
          tollRateInDollars: 1.5,
          message: value,
          version: 500218,
          setAt: '2026-12-24T15:00:38.000Z',
          setAtLocal: '2026-12-24T07:00:38.000-08:00',
        },
      ],
    });
    const text = formattedText(blocks);
    expect(markdownText(text)).toContain(value);
    expect(markdownText(text)).toContain(
      '2026-12-24T07:00:38.000-08:00 (2026-12-24T15:00:38.000Z)',
    );
  });
});
