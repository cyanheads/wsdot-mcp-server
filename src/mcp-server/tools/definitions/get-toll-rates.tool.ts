/**
 * @fileoverview Tool to fetch current dynamic toll rates from the WSDOT Traffic API.
 * @module mcp-server/tools/definitions/get-toll-rates.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { coordinatePair } from '@/mcp-server/tools/coordinate-pair.js';
import {
  clampPageLimit,
  MAX_FILTER_LENGTH,
  type PageLimitSpec,
  pageLimitSchema,
  renderPage,
  slicePage,
  withClampNotice,
  withContinuation,
} from '@/mcp-server/tools/paging.js';
import { routeMatches } from '@/services/traffic/route-match.js';
import { getTrafficApiService } from '@/services/traffic/traffic-service.js';
import type { TollRate } from '@/services/traffic/types.js';

const LIMIT: PageLimitSpec = {
  tool: 'wsdot_get_toll_rates',
  unit: 'toll rates',
  defaultLimit: 50,
  maxLimit: 500,
};

/**
 * Washington's Interstate route numbers. The feed reports a bare, zero-padded route number with
 * no route type, so a blanket "SR" prefix mislabels I-405; every other number the feed carries
 * is a state route.
 */
const INTERSTATE_ROUTE_NUMBERS = new Set(['5', '82', '90', '182', '205', '405', '705']);

/** Turns an upstream route number ("099", "405") into its posted designation ("SR 99", "I-405"). */
function routeDesignation(stateRoute: string): string {
  const number = stateRoute.replace(/^0+(?=\d)/, '');
  return INTERSTATE_ROUTE_NUMBERS.has(number) ? `I-${number}` : `SR ${number}`;
}

const BIDIRECTIONAL_TOLL_ROUTES = new Set(['SR 99', 'SR 520']);
const BIDIRECTIONAL_NOTICE = 'On SR 99 and SR 520, toll rates apply in both directions.';
const MAIL_SURCHARGE_CENTS = 200;
const PAYMENT_METHODS = ['Good To Go', 'Pay By Mail'] as const;

/** Recover whole cents from the service's dollar value, with an exact round trip. */
function wholeCents(dollars: number | undefined): number | undefined {
  if (dollars == null || dollars < 0) return undefined;
  const cents = Math.round(dollars * 100);
  return Number.isSafeInteger(cents) && cents / 100 === dollars ? cents : undefined;
}

/**
 * Count every row with a known span, even one without a price, so a sparse third row
 * prevents a guess. Match SR 509 by ordered endpoints because its rates vary by direction.
 */
function inferPaymentMethods(rates: TollRate[]): z.infer<typeof TollRateSchema>[] {
  const groups = new Map<string, number[]>();
  for (const [index, rate] of rates.entries()) {
    const { stateRoute, startMilepost, endMilepost } = rate;
    if (!stateRoute || startMilepost == null || endMilepost == null) continue;
    const route = routeDesignation(stateRoute);
    const bidirectional = BIDIRECTIONAL_TOLL_ROUTES.has(route);
    if (!bidirectional && route !== 'SR 509') continue;
    const [start, end] =
      bidirectional && startMilepost > endMilepost
        ? [endMilepost, startMilepost]
        : [startMilepost, endMilepost];
    const key = `${route}:${start}:${end}`;
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  }
  const inferred: z.infer<typeof TollRateSchema>[] = [...rates];
  for (const group of groups.values()) {
    const [first, second, extra] = group;
    if (first == null || second == null || extra != null) continue;
    const a = wholeCents(rates[first]?.tollRateInDollars);
    const b = wholeCents(rates[second]?.tollRateInDollars);
    if (a == null || b == null || Math.abs(a - b) !== MAIL_SURCHARGE_CENTS) continue;
    const [pass, mail] = a < b ? [first, second] : [second, first];
    inferred[pass] = { ...rates[pass], inferredPaymentMethod: PAYMENT_METHODS[0] };
    inferred[mail] = { ...rates[mail], inferredPaymentMethod: PAYMENT_METHODS[1] };
  }
  return inferred;
}

const TollRateSchema = z
  .object({
    tripName: z.string().optional().describe('Name of the tolled trip or lane segment.'),
    stateRoute: z
      .string()
      .optional()
      .describe(
        'Route number as the feed reports it: bare and zero-padded, with no route type ("099", "405"). The rendered text shows the posted designation (SR 99, I-405).',
      ),
    travelDirection: z
      .string()
      .optional()
      .describe(
        'Raw direction code the feed assigns the toll trip: N, S, E, or W. SR 99, SR 509, and SR 520 each carry one fixed code (S, S, and E). SR 99 and SR 520 rates apply in both directions. On SR 509 the ordered mileposts distinguish the directions.',
      ),
    startMilepost: z.number().optional().describe('Starting milepost as reported by the feed.'),
    endMilepost: z.number().optional().describe('Ending milepost as reported by the feed.'),
    tollRateInDollars: z.number().optional().describe('Current toll rate in US dollars.'),
    inferredPaymentMethod: z
      .enum(PAYMENT_METHODS)
      .optional()
      .describe(
        'Payment method inferred for SR 99, SR 509, or SR 520 when two rates for the same span differ by exactly $2. Good To Go is the lower rate and Pay By Mail is the higher rate. Omitted when no unambiguous pair exists.',
      ),
    message: z.string().optional().describe('Dynamic message associated with this toll.'),
    startLocationName: z.string().optional().describe('Feed label for the starting endpoint.'),
    endLocationName: z.string().optional().describe('Feed label for the ending endpoint.'),
    startLatitude: z.number().optional().describe('Latitude of the segment start point.'),
    startLongitude: z.number().optional().describe('Longitude of the segment start point.'),
    endLatitude: z.number().optional().describe('Latitude of the segment end point.'),
    endLongitude: z.number().optional().describe('Longitude of the segment end point.'),
    timeUpdated: z.string().optional().describe('When this toll rate was last updated (ISO 8601).'),
  })
  .describe('Current toll rate for one segment or trip.');

export const getTollRates = tool('wsdot_get_toll_rates', {
  title: 'Get Toll Rates',
  description: `Returns current toll rates for SR 99, SR 167, I-405, SR 509, and SR 520. Filter to one facility with stateRoute ("SR 520", "520", "I-405", or "405") and use offset/limit to page through matches. Each row keeps the feed's bare route number ("099", "405"). On SR 99, SR 509, and SR 520, an unambiguous pair $2 apart gets inferred Good To Go and Pay By Mail labels. SR 99 and SR 520 prices apply in both directions, while SR 509 prices can differ by direction.`,
  annotations: { readOnlyHint: true },
  input: z.object({
    stateRoute: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .optional()
      .describe(
        'Tolled route to filter by. Accepts natural forms — "SR 520", "520", "0520", "I-405", "405" — matched case- and space-insensitively against each row\'s posted designation, so a route-type prefix must agree: "SR 405" matches nothing because the I-405 Express Lanes are an Interstate. A route with no tolled facility returns an empty page whose notice names the tolled routes. Omit to include every facility.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based index of the first toll rate to return, for paging. Defaults to 0.'),
    limit: pageLimitSchema(LIMIT),
  }),
  output: z.object({
    rates: z
      .array(TollRateSchema)
      .describe('Current toll rates for the matching tolled facilities.'),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Total toll rate entries matching the filter across all pages (not just this page).',
      ),
    nextOffset: z
      .number()
      .nullable()
      .describe('Offset to pass to retrieve the next page, or null when this is the last page.'),
    hasMore: z.boolean().describe('True when more toll rates remain beyond the current page.'),
    appliedFilters: z
      .object({
        stateRoute: z.string().optional().describe('State route filter applied.'),
      })
      .optional()
      .describe('Active filters applied to the toll rates. Absent when no filter was applied.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Page window and any bidirectional pricing note, or guidance when no data is available, the route has no tolled facility, or the offset ran past the end. Ends with the applied limit when a larger one was clamped.',
      ),
  },

  enrichmentTrailer: {
    notice: { render: (notice) => (notice ? `> ${escapeMarkdownInline(notice)}` : '') },
    appliedFilters: {
      render: (filters) =>
        filters?.stateRoute
          ? `**Applied Filters:**\n- **Route:** ${escapeMarkdownInline(filters.stateRoute)}`
          : '**Applied Filters:** none',
    },
  },

  errors: [
    {
      reason: 'api_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'WSDOT Traffic API is unreachable or returns a non-2xx response after retries.',
      retryable: true,
      recovery:
        'Retry in 30 seconds. If the issue persists, check wsdot.wa.gov for service status.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_access_code',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'WSDOT rejected the request because WSDOT_ACCESS_CODE is missing, invalid, or not registered.',
      retryable: false,
      recovery:
        'Register an access code at https://wsdot.wa.gov/traffic/api/, set WSDOT_ACCESS_CODE on the server, and restart it.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const stateRoute = input.stateRoute?.trim() || undefined;
    const allRates = await getTrafficApiService().getTollRates(ctx);
    // The feed value carries no route type, so it is matched as its posted designation — a bare
    // "405" would otherwise let "SR 405" return the I-405 Express Lanes.
    const matched = stateRoute
      ? allRates.filter(
          (r) => r.stateRoute != null && routeMatches(stateRoute, routeDesignation(r.stateRoute)),
        )
      : allRates;

    // Page the matching set so structuredContent and content[] carry the identical page (the
    // service stays fetch-only; filtering and paging are tool-handler concerns). totalCount
    // stays the full match count so the agent knows how much lies beyond this page.
    const totalCount = matched.length;
    const offset = input.offset ?? 0;
    const page = clampPageLimit(LIMIT, input.limit, ctx);
    const labeledRates = inferPaymentMethods(matched);
    const { rows: rates, hasMore, nextOffset } = slicePage(labeledRates, offset, page.limit);

    ctx.log.info('Toll rates fetched', {
      totalCount,
      offset,
      limit: page.limit,
      returned: rates.length,
    });

    ctx.enrich({
      totalCount,
      nextOffset,
      hasMore,
      ...(stateRoute && { appliedFilters: { stateRoute } }),
    });

    if (allRates.length === 0) {
      ctx.enrich.notice(
        withClampNotice(
          'No toll rate data available. The WSDOT API may be temporarily unavailable — retry in 30 seconds.',
          page,
        ),
      );
    } else if (totalCount === 0) {
      // Dedupe the designations, not the raw values — "099" and "99" are one facility.
      const tolled = [
        ...new Set(
          allRates
            .flatMap((r) => (r.stateRoute ? [r.stateRoute] : []))
            .toSorted((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
            .map(routeDesignation),
        ),
      ];
      ctx.enrich.notice(
        withClampNotice(
          `No tolled facility on ${stateRoute}. The feed carries tolls on ${tolled.join(', ')} — pass one of those, or omit stateRoute for every facility.`,
          page,
        ),
      );
    } else if (rates.length === 0) {
      ctx.enrich.notice(
        withClampNotice(
          `Offset ${offset} is past the end of ${totalCount} toll rate entries. Use an offset between 0 and ${totalCount - 1}.`,
          page,
        ),
      );
    } else {
      const bidirectional = rates.some(
        (rate) =>
          rate.stateRoute && BIDIRECTIONAL_TOLL_ROUTES.has(routeDesignation(rate.stateRoute)),
      );
      const shown = `Showing toll rates ${offset + 1}–${offset + rates.length} of ${totalCount}.${bidirectional ? ` ${BIDIRECTIONAL_NOTICE}` : ''}`;
      ctx.enrich.notice(withClampNotice(withContinuation(shown, nextOffset), page));
    }

    return { rates };
  },

  format: (result) => {
    if (result.rates.length === 0) {
      return [{ type: 'text', text: 'No toll rate data available.' }];
    }
    return [{ type: 'text', text: renderPage(result.rates, renderTollRate) }];
  },
});

/** One toll rate's `content[]` block, as `format()` renders it. */
function renderTollRate(r: z.infer<typeof TollRateSchema>): string {
  // tripName is an opaque upstream key ("099tp03268"); the endpoint names read as a segment,
  // so they lead. A segment whose ends carry the same name collapses to one.
  const ends = [r.startLocationName, r.endLocationName].filter(Boolean);
  const route = r.stateRoute ? routeDesignation(r.stateRoute) : undefined;
  const bidirectional = route != null && BIDIRECTIONAL_TOLL_ROUTES.has(route);
  const fixedDirectionCode = bidirectional || route === 'SR 509';
  const segment = [...new Set(ends)].join(bidirectional ? ' ↔ ' : ' → ');
  const lines = [`### ${escapeMarkdownInline(segment || r.tripName || 'Toll segment')}`];
  if (r.tripName) lines.push(`**Trip:** ${escapeMarkdownInline(r.tripName)}`);
  if (route) lines.push(`**Route:** ${escapeMarkdownInline(route)}`);
  if (r.travelDirection)
    lines.push(
      `**${fixedDirectionCode ? 'Feed Direction Code' : 'Direction'}:** ${escapeMarkdownInline(r.travelDirection)}`,
    );
  if (r.startLocationName)
    lines.push(
      `**${fixedDirectionCode ? 'Feed Start' : 'From'}:** ${escapeMarkdownInline(r.startLocationName)}`,
    );
  if (r.endLocationName)
    lines.push(
      `**${fixedDirectionCode ? 'Feed End' : 'To'}:** ${escapeMarkdownInline(r.endLocationName)}`,
    );
  if (r.startMilepost != null) lines.push(`**Start MP:** ${r.startMilepost}`);
  if (r.endMilepost != null) lines.push(`**End MP:** ${r.endMilepost}`);
  if (r.tollRateInDollars != null) lines.push(`**Rate:** $${r.tollRateInDollars.toFixed(2)}`);
  if (r.inferredPaymentMethod)
    lines.push(`**Inferred Payment Method:** ${r.inferredPaymentMethod}`);
  if (r.message) lines.push(`**Message:** ${escapeMarkdownInline(r.message)}`);
  const startCoords = coordinatePair(r.startLatitude, r.startLongitude);
  if (startCoords) lines.push(`**Start Coords:** ${startCoords}`);
  const endCoords = coordinatePair(r.endLatitude, r.endLongitude);
  if (endCoords) lines.push(`**End Coords:** ${endCoords}`);
  if (r.timeUpdated) lines.push(`**Updated:** ${escapeMarkdownInline(r.timeUpdated)}`);
  return lines.join('\n');
}
