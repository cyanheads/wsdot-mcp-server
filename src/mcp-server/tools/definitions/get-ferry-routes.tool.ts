/**
 * @fileoverview Tool to list all WSF ferry routes operating on a given date.
 * @module mcp-server/tools/definitions/get-ferry-routes.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { resolveTripDate, tripDateInput } from '@/mcp-server/tools/ferry-trip-rejection.js';
import { getFerryApiService } from '@/services/ferry/ferry-service.js';
import { CALL_BUDGET_MS } from '@/services/wsdot-http.js';

export const getFerryRoutes = tool('wsdot_get_ferry_routes', {
  title: 'Get Ferry Routes',
  description:
    'Returns the main WSF ferry routes operating on a given date, each with its typical crossing time, whether it takes vehicle reservations, and the directed terminal pairs it serves that day (terminalPairs) — departing and arriving terminal IDs and names, which are exactly the pairs wsdot_get_ferry_schedule accepts for that date. Route IDs correspond to impactedRouteIds in ferry alerts from wsdot_get_ferry_alerts, though some alert route IDs (seasonal, San Juan interisland, or Sidney B.C.) may not appear in this list. For the full terminal list with coordinates, use wsdot_get_ferry_terminals.',
  annotations: { readOnlyHint: true },
  input: z.object({
    tripDate: tripDateInput,
  }),
  output: z.object({
    routes: z
      .array(
        z
          .object({
            routeId: z
              .number()
              .optional()
              .describe(
                'Numeric route identifier. Corresponds to impactedRouteIds in ferry alerts.',
              ),
            routeAbbrev: z
              .string()
              .optional()
              .describe('Short route abbreviation (e.g. "sea-bi").'),
            description: z
              .string()
              .optional()
              .describe('Full route description (e.g. "Seattle/Bainbridge Island").'),
            crossingTimeInMinutes: z
              .number()
              .int()
              .optional()
              .describe(
                "Typical crossing duration in minutes. Absent on multi-stop San Juan Islands (Route 9), where crossing time varies by island pair — use wsdot_get_ferry_schedule's arrivalTime for those pairs.",
              ),
            takesReservations: z
              .boolean()
              .optional()
              .describe(
                'Whether WSF accepts vehicle reservations on this route (true on Port Townsend/Coupeville and Anacortes/San Juan Islands).',
              ),
            terminalPairs: z
              .array(
                z
                  .object({
                    departingTerminalId: z
                      .number()
                      .describe(
                        'Departing terminal ID — the departingTerminalId to pass to wsdot_get_ferry_schedule.',
                      ),
                    departingTerminalName: z
                      .string()
                      .optional()
                      .describe('Departing terminal name. Absent when upstream omits it.'),
                    arrivingTerminalId: z
                      .number()
                      .describe(
                        'Arriving terminal ID — the arrivingTerminalId to pass to wsdot_get_ferry_schedule.',
                      ),
                    arrivingTerminalName: z
                      .string()
                      .optional()
                      .describe('Arriving terminal name. Absent when upstream omits it.'),
                  })
                  .describe(
                    'One direction of service between two terminals on the requested date.',
                  ),
              )
              .optional()
              .describe(
                'Directed terminal pairs this route serves on the requested date; empty when it serves none. Absent only when upstream omits the route ID the lookup needs.',
              ),
          })
          .describe('A WSF ferry route operating on the requested date.'),
      )
      .describe('Ferry routes operating on the requested date.'),
  }),

  enrichment: {
    tripDate: z.string().describe('Date for which routes were retrieved (ISO 8601).'),
    totalCount: z.number().describe('Total number of routes returned.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Optional notice when no routes are available for the date. Absent on normal results.',
      ),
  },

  errors: [
    {
      reason: 'api_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'WSF Ferry API is unreachable or returns a non-2xx response after retries.',
      retryable: true,
      recovery:
        'Retry in 30 seconds. If the issue persists, check wsdot.wa.gov/ferries for service status.',
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: `The WSF Ferry API requests the call makes did not finish within its ${CALL_BUDGET_MS / 1000}-second budget, retries included.`,
      retryable: true,
      recovery:
        'Retry in 30 seconds. If the issue persists, check wsdot.wa.gov/ferries for service status.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_access_code',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'WSF rejected the request because WSDOT_ACCESS_CODE is missing, invalid, or not registered.',
      retryable: false,
      recovery:
        'Register an access code at https://wsdot.wa.gov/traffic/api/, set WSDOT_ACCESS_CODE on the server, and restart it.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The tripDate is not a valid YYYY-MM-DD date, or WSF rejects it as outside the dates it has published a schedule for.',
      retryable: false,
      recovery:
        'Use a YYYY-MM-DD date from today (Pacific time) through the end of the posted schedule; when WSF rejects the date, the message states the range it accepts.',
    },
  ],

  async handler(input, ctx) {
    const tripDate = resolveTripDate(input.tripDate, ctx.fail);

    // One budget for the routes request, the flush-stamp check, and every pair lookup.
    const routes = await getFerryApiService().getRoutes(tripDate, ctx, Date.now() + CALL_BUDGET_MS);
    ctx.log.info('Ferry routes fetched', { tripDate, count: routes.length });

    ctx.enrich({ tripDate, totalCount: routes.length });
    if (routes.length === 0) {
      ctx.enrich.notice(
        `WSF lists no routes for ${tripDate}. The date is inside the window WSF accepts, but no sailings are loaded for it yet — typically a season whose schedule has not been posted. Try an earlier date.`,
      );
    }

    return { routes };
  },

  format: (result) => {
    if (result.routes.length === 0) {
      return [{ type: 'text', text: 'No ferry routes found for this date.' }];
    }
    const terminal = (id: number, name: string | undefined) =>
      name ? `${escapeMarkdownInline(name)} (${id})` : `terminal ${id}`;
    const lines: string[] = [];
    for (const r of result.routes) {
      const name = r.description ?? r.routeAbbrev ?? 'Unknown route';
      lines.push(`### ${escapeMarkdownInline(name)}`);
      if (r.routeAbbrev != null) lines.push(`**Abbrev:** ${escapeMarkdownInline(r.routeAbbrev)}`);
      if (r.routeId != null) lines.push(`**Route ID:** ${r.routeId}`);
      if (r.crossingTimeInMinutes != null)
        lines.push(`**Crossing time:** ${r.crossingTimeInMinutes} min`);
      if (typeof r.takesReservations === 'boolean')
        lines.push(`**Vehicle reservations:** ${r.takesReservations ? 'Yes' : 'No'}`);
      if (r.terminalPairs?.length === 0) {
        lines.push('**Terminal pairs:** none served on this date');
      } else if (r.terminalPairs) {
        lines.push('**Terminal pairs** (departing → arriving):');
        for (const p of r.terminalPairs) {
          lines.push(
            `- ${terminal(p.departingTerminalId, p.departingTerminalName)} → ${terminal(p.arrivingTerminalId, p.arrivingTerminalName)}`,
          );
        }
      }
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
