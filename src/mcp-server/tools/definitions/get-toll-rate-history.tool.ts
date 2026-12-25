/**
 * @fileoverview Tool to fetch historical dynamic toll rate versions from the WSDOT Traffic API.
 * @module mcp-server/tools/definitions/get-toll-rate-history.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  BIDIRECTIONAL_TOLL_ROUTES,
  tollRouteDesignation,
} from '@/mcp-server/tools/definitions/get-toll-rates.tool.js';
import { localThenUtc } from '@/mcp-server/tools/local-time.js';
import { MAX_FILTER_LENGTH, renderPage } from '@/mcp-server/tools/paging.js';
import {
  formatRoute,
  parsedRouteMatchesRoad,
  parseRouteFilter,
  routeFilterMatchesRoad,
} from '@/services/traffic/route-match.js';
import { getTrafficApiService } from '@/services/traffic/traffic-service.js';
import { formatPacificIso, parsePacificDateTime } from '@/services/wcf-date.js';
import { CALL_BUDGET_MS } from '@/services/wsdot-http.js';

/** WSDOT retains approximately 90 days of toll rate history. */
const RETENTION_WINDOW_MS = 90 * 24 * 60 * 60 * 1_000;

const TollRateHistoryRowSchema = z
  .object({
    tripName: z.string().optional().describe('Name of the tolled trip or lane segment.'),
    stateRoute: z
      .string()
      .optional()
      .describe(
        'Route number as the feed reports it: bare and zero-padded, with no route type ("099", "405"). Joined from cached toll metadata; rendered text shows the posted designation (SR 99, I-405).',
      ),
    travelDirection: z
      .string()
      .optional()
      .describe(
        'Raw direction code the feed assigns the toll trip: N, S, E, or W. Joined from cached toll metadata.',
      ),
    startLocationName: z
      .string()
      .optional()
      .describe('Feed label for the starting endpoint, joined from cached toll metadata.'),
    endLocationName: z
      .string()
      .optional()
      .describe('Feed label for the ending endpoint, joined from cached toll metadata.'),
    tollRateInDollars: z
      .number()
      .optional()
      .describe(
        'Toll rate in US dollars for this version. Omitted when no rate was posted (Toll <= 0 unless sign message reads "FREE").',
      ),
    message: z
      .string()
      .optional()
      .describe(
        'Dynamic sign message for this version (e.g. "$1.00", "FREE"). Omitted when blank.',
      ),
    version: z
      .number()
      .optional()
      .describe("WSDOT's monotonic toll rate version number for this snapshot."),
    setAt: z.string().optional().describe('When this toll rate version was set (ISO 8601 UTC).'),
    setAtLocal: z
      .string()
      .optional()
      .describe(
        'When this toll rate version was set in America/Los_Angeles local time with UTC offset.',
      ),
  })
  .describe('One historical toll rate observation for a trip at a version snapshot.');

export const getTollRateHistory = tool('wsdot_get_toll_rate_history', {
  title: 'Get Toll Rate History',
  description:
    'Returns historical toll rate versions for a 1-hour window starting at fromDate across SR 99 (WSDOT Tunnel), SR 167 HOT Lanes, I-405 Express Lanes, SR 509, and SR 520 Bridge. Results are sorted chronologically ascending with both UTC (setAt) and Pacific (setAtLocal) timestamps, and enriched with nextFromDate to walk forward hour by hour without gaps or repeats (null once the window reaches the present). WSDOT retains approximately 90 days of history. Filter with stateRoute ("I-405", "SR 520", "405"; multiple routes supported) and/or tripName (case-insensitive exact match, e.g. "405tp02898" from wsdot_get_toll_rates) to keep responses focused — an unfiltered 1-hour window returns roughly 1,000 rows.',
  annotations: { readOnlyHint: true },
  input: z.object({
    fromDate: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .describe(
        'Start of the 1-hour history window in ISO 8601 format (e.g. "2026-12-24T07:00", "2026-12-24T07:00:00-08:00", "2026-12-24T15:00:00Z", or "2026-12-24"). Zoneless values are interpreted in America/Los_Angeles; explicit offsets and Z are converted to Pacific time. Pass nextFromDate from the previous response to continue.',
      ),
    stateRoute: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .optional()
      .describe(
        'Tolled route to filter by. Accepts natural forms ("SR 520", "520", "I-405", "405") or multiple routes separated by ",", ";", "/", "&", "and", or "or", matched against posted designations.',
      ),
    tripName: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .optional()
      .describe(
        'Exact trip key to filter by, case-insensitive (e.g. "405tp02898"). Call wsdot_get_toll_rates to discover valid tripName values.',
      ),
  }),
  output: z.object({
    rates: z
      .array(TollRateHistoryRowSchema)
      .describe('Historical toll rate observations in chronological ascending order.'),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe('Total historical toll rate observations returned in this 1-hour window.'),
    versionCount: z
      .number()
      .describe('Number of distinct toll rate versions represented in the returned observations.'),
    nextFromDate: z
      .string()
      .nullable()
      .describe(
        'ISO 8601 Pacific timestamp to pass as fromDate to continue to the next window without overlap, or null when the window reached the present, lies outside the 90-day retention window with no data, or stateRoute matches no tolled route.',
      ),
    appliedFilters: z
      .object({
        fromDate: z.string().describe('Start timestamp applied for this 1-hour window.'),
        stateRoute: z.string().optional().describe('State route filter applied.'),
        tripName: z.string().optional().describe('Trip name filter applied.'),
      })
      .describe('Filters applied to this toll rate history query.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Window summary and continuation guidance, or context when the result is empty (past 90-day retention, future timestamp, or unmatched filter) or when cached metadata could not be read.',
      ),
  },

  enrichmentTrailer: {
    notice: { render: (notice) => (notice ? `> ${escapeMarkdownInline(notice)}` : '') },
    nextFromDate: {
      render: (next) =>
        next ? `**Next Window:** ${escapeMarkdownInline(next)}` : '**Next Window:** none',
    },
    appliedFilters: {
      render: (filters) => {
        const parts = [`- **From:** ${escapeMarkdownInline(filters.fromDate)}`];
        if (filters.stateRoute)
          parts.push(`- **Route:** ${escapeMarkdownInline(filters.stateRoute)}`);
        if (filters.tripName) parts.push(`- **Trip:** ${escapeMarkdownInline(filters.tripName)}`);
        return `**Applied Filters:**\n${parts.join('\n')}`;
      },
    },
  },

  errors: [
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'fromDate is empty, malformed, or not a real calendar date/time.',
      retryable: false,
      recovery:
        'Pass an ISO 8601 date-time such as "2026-12-24T07:00" (Pacific), "2026-12-24T07:00:00-08:00", or "2026-12-24T15:00:00Z" within the last 90 days.',
    },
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
    const rawFromDate = input.fromDate.trim();
    const fromMs = parsePacificDateTime(rawFromDate);
    if (fromMs === undefined) {
      throw ctx.fail(
        'invalid_date',
        `Invalid fromDate "${rawFromDate}". Expected a valid ISO 8601 date or date-time (e.g. "2026-12-24T07:00" or "2026-12-24T15:00:00Z").`,
      );
    }

    const stateRoute = input.stateRoute?.trim() || undefined;
    const tripName = input.tripName?.trim() || undefined;
    const now = Date.now();
    const history = await getTrafficApiService().getTollRateHistory(
      fromMs,
      { requireMetadata: stateRoute !== undefined },
      ctx,
    );

    const parsedRoute = stateRoute ? parseRouteFilter(stateRoute) : undefined;
    const routeMatched = parsedRoute
      ? history.entries.filter(
          (e) =>
            e.stateRoute != null &&
            routeFilterMatchesRoad(parsedRoute, tollRouteDesignation(e.stateRoute)),
        )
      : history.entries;

    const tripKey = tripName?.toLowerCase();
    const rates =
      tripKey !== undefined
        ? routeMatched.filter((e) => e.tripName?.toLowerCase() === tripKey)
        : routeMatched;

    const tolledRoutes = [
      ...new Set(
        history.knownRoutes
          .toSorted((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
          .map(tollRouteDesignation),
      ),
    ];

    const unmatchedRoutes =
      parsedRoute && parsedRoute.routes.length > 1
        ? parsedRoute.routes
            .filter(
              (route) =>
                !routeMatched.some(
                  (e) =>
                    e.stateRoute != null &&
                    parsedRouteMatchesRoad(route, tollRouteDesignation(e.stateRoute)),
                ),
            )
            .map(formatRoute)
        : [];

    const distinctVersions = new Set(
      rates.map((r, index) =>
        r.version != null ? `v:${r.version}` : r.setAt != null ? `t:${r.setAt}` : `i:${index}`,
      ),
    );
    const versionCount = distinctVersions.size;
    const totalCount = rates.length;

    const noRequestedRouteTolled =
      parsedRoute !== undefined &&
      tolledRoutes.length > 0 &&
      !tolledRoutes.some((known) => routeFilterMatchesRoad(parsedRoute, known));

    const retentionCutoffMs = now - RETENTION_WINDOW_MS;
    let nextFromDate: string | null;
    if (noRequestedRouteTolled || history.windowEndMs >= now) {
      nextFromDate = null;
    } else if (history.latestSetAtMs !== undefined) {
      const nextMs = Math.max(history.latestSetAtMs + 1_000, history.fromMs + 1_000);
      nextFromDate = nextMs >= now ? null : formatPacificIso(nextMs);
    } else if (history.windowEndMs < retentionCutoffMs) {
      nextFromDate = null;
    } else {
      nextFromDate = formatPacificIso(history.windowEndMs);
    }

    const fromLocal = formatPacificIso(history.fromMs);
    const windowEndLocal = formatPacificIso(history.windowEndMs);

    ctx.log.info('Toll rate history fetched', {
      fromDate: fromLocal,
      upstreamVersions: history.upstreamVersionCount,
      versionCount,
      totalCount,
      nextFromDate,
      metadata: history.metadata.kind,
    });

    ctx.enrich({
      totalCount,
      versionCount,
      nextFromDate,
      appliedFilters: {
        fromDate: rawFromDate,
        ...(stateRoute && { stateRoute }),
        ...(tripName && { tripName }),
      },
    });

    const tolledRouteList =
      tolledRoutes.length > 0 ? tolledRoutes.join(', ') : 'SR 99, SR 167, I-405, SR 509, SR 520';

    const noticeParts: string[] = [];
    if (history.upstreamVersionCount === 0) {
      if (history.fromMs > now) {
        noticeParts.push(
          `fromDate (${fromLocal}) is in the future; no historical toll rate versions exist yet.`,
        );
      } else if (history.windowEndMs < retentionCutoffMs) {
        noticeParts.push(
          `No toll rate history returned for ${fromLocal} to ${windowEndLocal}. WSDOT retains approximately 90 days of toll rate history, so an empty result for dates older than 90 days does not mean rates were unchanged.`,
        );
      } else if (noRequestedRouteTolled && stateRoute) {
        noticeParts.push(
          `No toll rate history matched stateRoute "${stateRoute}" in ${fromLocal} to ${windowEndLocal}. The feed carries tolls on ${tolledRouteList}.`,
        );
      } else {
        noticeParts.push(
          `No toll rate versions were published between ${fromLocal} and ${windowEndLocal}.`,
        );
        if (nextFromDate !== null) {
          noticeParts.push(`Pass fromDate="${nextFromDate}" for the next hour.`);
        }
      }
    } else if (totalCount === 0) {
      if (stateRoute && routeMatched.length === 0) {
        noticeParts.push(
          `No toll rate history matched stateRoute "${stateRoute}" in ${fromLocal} to ${windowEndLocal}. The feed carries tolls on ${tolledRouteList}.`,
        );
      } else if (tripName) {
        noticeParts.push(
          `No toll rate history matched tripName "${tripName}" in ${fromLocal} to ${windowEndLocal}. Call wsdot_get_toll_rates to see valid tripName values.`,
        );
      } else {
        noticeParts.push(
          `No toll rate observations were returned between ${fromLocal} and ${windowEndLocal}.`,
        );
      }
      if (nextFromDate !== null) {
        noticeParts.push(`Pass fromDate="${nextFromDate}" to continue.`);
      }
    } else {
      noticeParts.push(
        `Showing ${totalCount} toll rate ${totalCount === 1 ? 'observation' : 'observations'} across ${versionCount} ${versionCount === 1 ? 'version' : 'versions'} from ${fromLocal} to ${windowEndLocal}.`,
      );
      if (unmatchedRoutes.length > 0) {
        noticeParts.push(
          `No tolled facility on ${unmatchedRoutes.join(', ')}. The feed carries tolls on ${tolledRouteList}.`,
        );
      }
      if (history.metadata.kind === 'unavailable') {
        noticeParts.push(
          `Trip route and location metadata could not be read (${history.metadata.detail}); rows are returned without route or location labels.`,
        );
      }
      if (nextFromDate !== null) {
        noticeParts.push(`Pass fromDate="${nextFromDate}" to continue.`);
      } else {
        noticeParts.push('Window reached present; no further windows.');
      }
    }

    if (noticeParts.length > 0) {
      ctx.enrich.notice(noticeParts.join(' '));
    }

    return { rates };
  },

  format: (result) => {
    if (result.rates.length === 0) {
      return [{ type: 'text', text: 'No toll rate history entries in this window.' }];
    }
    return [{ type: 'text', text: renderPage(result.rates, renderHistoryRow) }];
  },
});

/** One historical toll rate observation's `content[]` block, as `format()` renders it. */
function renderHistoryRow(r: z.infer<typeof TollRateHistoryRowSchema>): string {
  const ends = [r.startLocationName, r.endLocationName].filter(Boolean);
  const route = r.stateRoute ? tollRouteDesignation(r.stateRoute) : undefined;
  const bidirectional = route != null && BIDIRECTIONAL_TOLL_ROUTES.has(route);
  const fixedDirectionCode = bidirectional || route === 'SR 509';
  const segment = [...new Set(ends)].join(bidirectional ? ' ↔ ' : ' → ');
  const lines = [`### ${escapeMarkdownInline(segment || r.tripName || 'Toll segment')}`];
  if (r.tripName) lines.push(`**Trip:** ${escapeMarkdownInline(r.tripName)}`);
  if (route) lines.push(`**Route:** ${escapeMarkdownInline(route)}`);
  if (r.travelDirection) {
    lines.push(
      `**${fixedDirectionCode ? 'Feed Direction Code' : 'Direction'}:** ${escapeMarkdownInline(r.travelDirection)}`,
    );
  }
  if (r.startLocationName) {
    lines.push(
      `**${fixedDirectionCode ? 'Feed Start' : 'From'}:** ${escapeMarkdownInline(r.startLocationName)}`,
    );
  }
  if (r.endLocationName) {
    lines.push(
      `**${fixedDirectionCode ? 'Feed End' : 'To'}:** ${escapeMarkdownInline(r.endLocationName)}`,
    );
  }
  lines.push(
    r.tollRateInDollars != null
      ? `**Rate:** $${r.tollRateInDollars.toFixed(2)}`
      : '**Rate:** Not available',
  );
  if (r.message) lines.push(`**Message:** ${escapeMarkdownInline(r.message)}`);
  if (r.version != null) lines.push(`**Version:** ${r.version}`);
  if (r.setAt) {
    lines.push(`**Set At:** ${escapeMarkdownInline(localThenUtc(r.setAt, r.setAtLocal))}`);
  } else if (r.setAtLocal) {
    lines.push(`**Set At:** ${escapeMarkdownInline(r.setAtLocal)}`);
  }
  return lines.join('\n');
}
