/**
 * @fileoverview Tool to fetch named corridor travel times from the WSDOT Traffic API.
 * @module mcp-server/tools/definitions/get-travel-times.tool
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
import {
  designationsIn,
  findWrongTypeRoutes,
  foldCorridorText,
  formatRoute,
  formatWrongTypeNotice,
  type ParsedRoute,
  parsedRouteMatchesRoad,
  parseRouteFilter,
} from '@/services/traffic/route-match.js';
import { getTrafficApiService } from '@/services/traffic/traffic-service.js';
import type { TravelTime } from '@/services/traffic/types.js';
import { CALL_BUDGET_MS } from '@/services/wsdot-http.js';

const CorridorSchema = z
  .object({
    travelTimeId: z.number().optional().describe('Unique corridor identifier.'),
    name: z.string().optional().describe('Corridor name (e.g. "I-5: Northgate to Downtown").'),
    description: z.string().optional().describe('Additional corridor description.'),
    currentTimeInMinutes: z
      .number()
      .optional()
      .describe(
        'Current travel time in minutes. Absent when WSDOT reports no measurement for the corridor — a reversible express lane closed in this direction reports none.',
      ),
    averageTimeInMinutes: z
      .number()
      .optional()
      .describe(
        'Historical average travel time in minutes. Absent when WSDOT reports no measurement for the corridor.',
      ),
    delayInMinutes: z
      .number()
      .optional()
      .describe(
        'Delay above average in minutes. Positive means congestion. Absent when either travel time is unavailable.',
      ),
    timeUpdated: z
      .string()
      .optional()
      .describe('When the travel time data was last updated (ISO 8601).'),
    distanceInMiles: z.number().optional().describe('Corridor distance in miles.'),
    startPoint: z
      .object({
        description: z
          .string()
          .optional()
          .describe('Readable endpoint location (e.g. "I-405 @ SR 522 in Bothell").'),
        roadName: z.string().optional().describe('Road name at the start.'),
        direction: z
          .string()
          .optional()
          .describe('Travel direction code: N (north), S (south), E (east), W (west).'),
        milePost: z.number().optional().describe('Starting milepost.'),
        latitude: z
          .number()
          .optional()
          .describe('Starting latitude. Omitted when WSDOT reports placeholder (0, 0) coords.'),
        longitude: z
          .number()
          .optional()
          .describe('Starting longitude. Omitted when WSDOT reports placeholder (0, 0) coords.'),
      })
      .optional()
      .describe('Start of the measured corridor.'),
    endPoint: z
      .object({
        description: z
          .string()
          .optional()
          .describe('Readable endpoint location (e.g. "I-5 SB and 159th St in Vancouver").'),
        roadName: z.string().optional().describe('Road name at the end.'),
        direction: z
          .string()
          .optional()
          .describe('Travel direction code: N (north), S (south), E (east), W (west).'),
        milePost: z.number().optional().describe('Ending milepost.'),
        latitude: z
          .number()
          .optional()
          .describe('Ending latitude. Omitted when WSDOT reports placeholder (0, 0) coords.'),
        longitude: z
          .number()
          .optional()
          .describe('Ending longitude. Omitted when WSDOT reports placeholder (0, 0) coords.'),
      })
      .optional()
      .describe('End of the measured corridor.'),
  })
  .describe('Travel time data for one highway corridor.');

type Corridor = z.infer<typeof CorridorSchema>;

const LIMIT: PageLimitSpec = {
  tool: 'wsdot_get_travel_times',
  unit: 'corridors',
  defaultLimit: 50,
  maxLimit: 500,
};

export const getTravelTimes = tool('wsdot_get_travel_times', {
  title: 'Get Travel Times',
  description: `Returns current vs. average travel times and endpoint locations/descriptions for named WA highway corridors (I-5, I-405, I-90, SR 520, SR 167, and around Vancouver I-205 and SR 14). Use for "how congested is I-5?" or commute time estimates. A route designation filter ("I-5", "5", "SR 520", or multi-route filters separated by ",", ";", "/", "&", "and", or "or") returns every corridor that starts or ends on those routes or writes them in its name ("via 520"), never digits inside another number. Place names and other filter text match corridor names, descriptions, and start/end point descriptions ("Bothell", "Everett"), with Unicode dashes and spaces around hyphens folded. Route-bearing text that is not a corridor name substring also matches written routes and endpoints in both directions — "I-405 southbound" returns northbound I-405 corridors too, since the direction word is not applied. When current time exceeds average, the corridor is congested. Results are paged — pass offset/limit to page through the full set.`,
  annotations: { readOnlyHint: true },
  input: z.object({
    route: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .optional()
      .describe(
        'Optional filter. Accepts single or multi-route designations (separated by ",", ";", "/", "&", "and", or "or") with an optional route type (I, SR, US) or route word (Interstate, State Route, Highway, Hwy, Route), optional direction suffix ("I-90E", "I-405NB"), and any dash variant ("I-5", "5", "005", "SR 520", "I-5, SR 520"). Designations match every corridor whose start or end point is on that route or whose name writes it ("I-5", "SR14", "via 520"), never digits inside another number ("5" does not match I-405 or SR 522). Other text matches corridor names, descriptions, and endpoint descriptions case- and dash-insensitively ("Everett", "Bothell", "1A"). Route-bearing text that is not a corridor name substring also matches written routes and endpoints in both directions — "I-405 southbound" returns northbound I-405 corridors too, since the direction word is not applied. Omit to return all corridors.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based index of the first corridor to return, for paging. Defaults to 0.'),
    limit: pageLimitSchema(LIMIT),
  }),
  output: z.object({
    corridors: z.array(CorridorSchema).describe('Travel time corridors matching the filter.'),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe('Total corridors matching the filter across all pages (not just this page).'),
    nextOffset: z
      .number()
      .nullable()
      .describe('Offset to pass to retrieve the next page, or null when this is the last page.'),
    hasMore: z.boolean().describe('True when more corridors remain beyond the current page.'),
    routeFilter: z
      .string()
      .optional()
      .describe('The route name filter applied (lowercased), or absent if no filter was used.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Informational note about the page window, any unmatched route in a multi-route filter, or guidance when a route prefix differs from the posted route in the feed (e.g. "SR 205" → "I-205"), no corridors matched, or the offset ran past the end. Ends with the applied limit when a larger one was clamped.',
      ),
  },

  enrichmentTrailer: {
    notice: { render: (notice) => (notice ? `> ${escapeMarkdownInline(notice)}` : '') },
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
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: `The WSDOT Traffic API request did not finish within its ${CALL_BUDGET_MS / 1000}-second budget, retries included.`,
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
    const all = await getTrafficApiService().getTravelTimes(ctx);
    const trimmedRoute = input.route?.trim() || undefined;
    const routeFilter = trimmedRoute?.toLowerCase();
    const parsedRoute = trimmedRoute ? parseRouteFilter(trimmedRoute) : undefined;
    const isAllDesignations = parsedRoute?.allDesignations === true && !parsedRoute.hasBareASuffix;
    const foldedFilter = routeFilter !== undefined ? foldCorridorText(routeFilter) : undefined;
    const inCorridorName =
      !isAllDesignations &&
      foldedFilter !== undefined &&
      all.some((t) => t.name != null && foldedTextContains(foldCorridorText(t.name), foldedFilter));

    // Three reconciled match branches:
    // 1. All-designation filter (excluding bare a-suffixed labels "1A"–"6A"): match every
    //    extracted route on start/end roads and written designations in corridor names.
    // 2. Non-designation filter appearing inside a corridor name (e.g. pasted corridor name,
    //    "Everett", "1A"): preserves single-route endpoint fallback on corridor-name substrings
    //    without widening to every additional route written in the name (e.g.
    //    `020 SR14 ... to I-205 and I-84 JCT`).
    // 3. Other text (e.g. "Bothell", "I-90 MP 52", "I-5 & Mercer St"): match folded
    //    corridor/endpoint text + every extracted route on start/end roads and designationsIn(name).
    const filtered =
      parsedRoute && foldedFilter !== undefined
        ? isAllDesignations
          ? all.filter((t) => parsedRoute.routes.some((r) => corridorHasRoute(t, r, true)))
          : inCorridorName
            ? all.filter(
                (t) =>
                  corridorTextMatches(t, foldedFilter) ||
                  (parsedRoute.firstRoute != null &&
                    corridorHasRoute(t, parsedRoute.firstRoute, false)),
              )
            : all.filter(
                (t) =>
                  corridorTextMatches(t, foldedFilter) ||
                  parsedRoute.routes.some((r) => corridorHasRoute(t, r, true)),
              )
        : all;

    const wrongTypeRoutes =
      parsedRoute && !inCorridorName && parsedRoute.routes.length > 0
        ? findWrongTypeRoutes(parsedRoute.routes, all, corridorRoadNames)
        : [];
    const wrongTypeSet = new Set(wrongTypeRoutes.map((w) => w.requested));
    const wrongTypeNotices = wrongTypeRoutes.map((w) =>
      formatWrongTypeNotice(w, 'corridor', 'corridors'),
    );
    const unmatchedOther =
      parsedRoute && !inCorridorName && parsedRoute.routes.length > 1
        ? parsedRoute.routes
            .filter(
              (r) =>
                !wrongTypeSet.has(formatRoute(r)) &&
                !filtered.some((t) => corridorHasRoute(t, r, true)),
            )
            .map(formatRoute)
        : [];
    const perRouteParts = [
      ...wrongTypeNotices,
      ...(unmatchedOther.length > 0 ? [`No corridors matched ${unmatchedOther.join(', ')}.`] : []),
    ];

    // Page the full filtered set so structuredContent and content[] carry the identical
    // page (the service stays filter-only; paging is a tool-handler concern). totalCount
    // stays the full match count so the agent knows how much lies beyond this page.
    const totalCount = filtered.length;
    const offset = input.offset ?? 0;
    const page = clampPageLimit(LIMIT, input.limit, ctx);
    const { rows, hasMore, nextOffset } = slicePage(filtered, offset, page.limit);
    const corridors: Corridor[] = rows.map((t) => ({
      ...t,
      delayInMinutes:
        t.currentTimeInMinutes != null && t.averageTimeInMinutes != null
          ? t.currentTimeInMinutes - t.averageTimeInMinutes
          : undefined,
    }));

    ctx.log.info('Travel times fetched', {
      total: all.length,
      totalCount,
      offset,
      limit: page.limit,
      returned: corridors.length,
    });

    ctx.enrich({ totalCount, nextOffset, hasMore, ...(routeFilter && { routeFilter }) });

    if (totalCount === 0) {
      let notice: string;
      if (wrongTypeNotices.length > 0) {
        notice = perRouteParts.join(' ');
      } else if (unmatchedOther.length > 0) {
        notice = `No corridors matched ${unmatchedOther.join(', ')}. Omit the filter to list all corridors.`;
      } else if (isAllDesignations) {
        notice = `No corridor starts or ends on route "${routeFilter}" or names it. Omit the filter to list all corridors.`;
      } else if (routeFilter) {
        notice = `No corridors matched the route filter "${routeFilter}". Broaden the filter, or omit it to list all corridors.`;
      } else {
        notice =
          'No travel time data available. The WSDOT API may be temporarily unavailable — retry in 30 seconds.';
      }
      ctx.enrich.notice(withClampNotice(notice, page));
    } else if (corridors.length === 0) {
      ctx.enrich.notice(
        withClampNotice(
          `Offset ${offset} is past the end of ${totalCount} matching corridors. Use an offset between 0 and ${totalCount - 1}.`,
          page,
        ),
      );
    } else {
      const routeNote = perRouteParts.length > 0 ? ` ${perRouteParts.join(' ')}` : '';
      const shown = `Showing corridors ${offset + 1}–${offset + corridors.length} of ${totalCount}.${routeNote}`;
      ctx.enrich.notice(withClampNotice(withContinuation(shown, nextOffset), page));
    }

    return { corridors };
  },

  format: (result) => {
    if (result.corridors.length === 0) {
      return [{ type: 'text', text: 'No corridors matched.' }];
    }
    return [{ type: 'text', text: renderPage(result.corridors, renderCorridor) }];
  },
});

/** One corridor's `content[]` block, as `format()` renders it. */
function renderCorridor(c: Corridor): string {
  const lines = [`### ${escapeMarkdownInline(c.name ?? 'Corridor')}`];
  if (c.description) lines.push(escapeMarkdownInline(c.description));
  lines.push(
    c.currentTimeInMinutes != null
      ? `**Current:** ${c.currentTimeInMinutes} min`
      : '**Current:** Not available — WSDOT reports no measurement for this corridor',
  );
  if (c.averageTimeInMinutes != null) lines.push(`**Average:** ${c.averageTimeInMinutes} min`);
  if (c.delayInMinutes != null) {
    const sign = c.delayInMinutes > 0 ? '+' : '';
    lines.push(
      `**Delay:** ${sign}${c.delayInMinutes} min${c.delayInMinutes > 0 ? ' (congested)' : ''}`,
    );
  }
  if (c.distanceInMiles != null) lines.push(`**Distance:** ${c.distanceInMiles} mi`);
  if (c.startPoint) lines.push(...renderEndpoint('From', c.startPoint));
  if (c.endPoint) lines.push(...renderEndpoint('To', c.endPoint));
  if (c.timeUpdated) lines.push(`**Updated:** ${escapeMarkdownInline(c.timeUpdated)}`);
  if (c.travelTimeId != null) lines.push(`**ID:** ${c.travelTimeId}`);
  return lines.join('\n');
}

/** All road names and written designations a corridor carries, for wrong-type lookup. */
function corridorRoadNames(t: TravelTime): string[] {
  const roads: string[] = [];
  if (t.startPoint?.roadName != null) roads.push(t.startPoint.roadName);
  if (t.endPoint?.roadName != null) roads.push(t.endPoint.roadName);
  if (t.name != null) roads.push(...designationsIn(t.name));
  return roads;
}

/** Reports whether a corridor matches one parsed route on its endpoints or written name. */
function corridorHasRoute(t: TravelTime, route: ParsedRoute, includeWrittenName: boolean): boolean {
  if (t.startPoint?.roadName != null && parsedRouteMatchesRoad(route, t.startPoint.roadName)) {
    return true;
  }
  if (t.endPoint?.roadName != null && parsedRouteMatchesRoad(route, t.endPoint.roadName)) {
    return true;
  }
  return (
    includeWrittenName &&
    t.name != null &&
    designationsIn(t.name).some((written) => parsedRouteMatchesRoad(route, written))
  );
}

/**
 * Reports whether `foldedFilter` appears in `haystack`. When `foldedFilter` starts with an ASCII
 * digit, rejects mid-number substring matches (`haystack[idx - 1]` is an ASCII digit) so `"5th"`
 * does not match `"15th St NW"` and `"2nd Ave"` does not match `"192nd Ave"`.
 */
function foldedTextContains(haystack: string, foldedFilter: string): boolean {
  const firstCode = foldedFilter.charCodeAt(0);
  const startsWithDigit = firstCode >= 48 && firstCode <= 57;
  if (!startsWithDigit) return haystack.includes(foldedFilter);
  let idx = haystack.indexOf(foldedFilter);
  while (idx !== -1) {
    const prevCode = idx > 0 ? haystack.charCodeAt(idx - 1) : -1;
    if (prevCode < 48 || prevCode > 57) return true;
    idx = haystack.indexOf(foldedFilter, idx + 1);
  }
  return false;
}

/** Reports whether a folded filter appears in the corridor's name, description, or endpoints. */
function corridorTextMatches(t: TravelTime, foldedFilter: string): boolean {
  for (const field of [t.name, t.description, t.startPoint?.description, t.endPoint?.description]) {
    if (field != null && foldedTextContains(foldCorridorText(field), foldedFilter)) return true;
  }
  return false;
}

/** Renders one corridor endpoint and its coordinates for `content[]` parity. */
function renderEndpoint(
  label: 'From' | 'To',
  point: NonNullable<Corridor['startPoint']>,
): string[] {
  const out: string[] = [];
  const loc = [
    point.roadName,
    point.direction,
    point.milePost != null ? `MP ${point.milePost}` : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  const detail = [loc, point.description].filter(Boolean).join(' — ');
  if (detail) out.push(`**${label}:** ${escapeMarkdownInline(detail)}`);
  const coords = coordinatePair(point.latitude, point.longitude);
  if (coords) out.push(`**${label} Coords:** ${coords}`);
  return out;
}
