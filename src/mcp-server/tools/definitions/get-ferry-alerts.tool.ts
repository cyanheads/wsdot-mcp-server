/**
 * @fileoverview Tool to fetch active WSF ferry service alerts and disruptions.
 * @module mcp-server/tools/definitions/get-ferry-alerts.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { localThenUtc } from '@/mcp-server/tools/local-time.js';
import { getFerryApiService } from '@/services/ferry/ferry-service.js';
import { CALL_BUDGET_MS } from '@/services/wsdot-http.js';

export const getFerryAlerts = tool('wsdot_get_ferry_alerts', {
  title: 'Get Ferry Alerts',
  description:
    'Returns active WSF ferry service disruptions, delays, and bulletins. Optionally filter to one route via routeId (from wsdot_get_ferry_schedule routeIds or wsdot_get_ferry_routes routeId) — fleet-wide alerts (affectsAllRoutes: true) and alerts with no listed routes are always included. Each alert carries a one-line summary plus the bulletin title, kind, and full body — the body is where detail such as a replacement sailing appears. Each alert includes impacted route IDs — cross-reference with wsdot_get_ferry_routes to resolve route IDs to human-readable route names. Some IDs (seasonal, San Juan interisland, or international Sidney B.C. routes) may not appear in wsdot_get_ferry_routes for a given date.',
  annotations: { readOnlyHint: true },
  input: z.object({
    routeId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Filter alerts to a specific WSF route ID (from wsdot_get_ferry_schedule routeIds or wsdot_get_ferry_routes routeId). Fleet-wide alerts (affectsAllRoutes: true) and alerts with no listed routes are always retained. Omit to return all active alerts.',
      ),
  }),
  output: z.object({
    alerts: z
      .array(
        z
          .object({
            alertId: z.number().optional().describe('Unique alert identifier.'),
            alertTitle: z.string().optional().describe("The bulletin's own title."),
            alertDescription: z
              .string()
              .optional()
              .describe(
                'One-line summary of the alert or disruption, as shown on the route pages. Falls back to the title when upstream publishes no summary.',
              ),
            bulletinText: z
              .string()
              .optional()
              .describe(
                'Full bulletin body as plain text, normalized from the upstream HTML — links are rendered inline as "link text (url)". Detail that appears nowhere else, such as a replacement sailing, lives here.',
              ),
            alertType: z
              .string()
              .optional()
              .describe('Alert kind as WSF categorizes it, e.g. "All Alerts".'),
            affectsAllRoutes: z
              .boolean()
              .optional()
              .describe(
                'True when the alert applies fleet-wide. A fleet-wide alert need not enumerate routes, so while this is true an empty impactedRouteIds means every route rather than none.',
              ),
            impactedRouteIds: z
              .array(z.number())
              .describe(
                'Route IDs affected by this alert. Cross-reference with wsdot_get_ferry_routes to get route names; some seasonal or interisland route IDs may not be listed there for a given date. Empty means no specific routes unless affectsAllRoutes is true, which makes it fleet-wide.',
              ),
            publishDate: z
              .string()
              .optional()
              .describe('When the alert was published (ISO 8601, UTC).'),
            publishDateLocal: z
              .string()
              .optional()
              .describe(
                'publishDate as Pacific time (America/Los_Angeles): ISO 8601 with its UTC offset, the same instant at the same precision — the form to quote as a clock time. Absent when publishDate is absent or not an ISO 8601 instant.',
              ),
          })
          .describe('A WSF ferry service alert or disruption.'),
      )
      .describe('Active ferry service alerts and disruptions.'),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Number of alerts returned (matching routeId plus fleet-wide and unscoped alerts when filtered, or all active alerts when unfiltered).',
      ),
    routeFilter: z
      .number()
      .optional()
      .describe('The route ID filter applied, or absent if no filter was used.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Present when no alerts are active, or when routeId filtering is applied (reporting matched vs total active counts and whether only fleet-wide/unscoped alerts matched). Absent on unfiltered calls with active alerts.',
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
      when: `The WSF Ferry API request did not finish within its ${CALL_BUDGET_MS / 1000}-second budget, retries included.`,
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
  ],

  async handler(input, ctx) {
    const all = await getFerryApiService().getAlerts(ctx);
    const { routeId } = input;
    const alerts =
      routeId != null
        ? all.filter(
            (a) =>
              a.impactedRouteIds.includes(routeId) ||
              a.affectsAllRoutes === true ||
              a.impactedRouteIds.length === 0,
          )
        : all;

    ctx.log.info('Ferry alerts fetched', {
      total: all.length,
      count: alerts.length,
      ...(routeId != null && { routeId }),
    });

    ctx.enrich({
      totalCount: alerts.length,
      ...(routeId != null && { routeFilter: routeId }),
    });

    if (all.length === 0) {
      ctx.enrich.notice('No active ferry service alerts at this time.');
    } else if (routeId != null) {
      const directMatches = alerts.filter((a) => a.impactedRouteIds.includes(routeId)).length;
      if (alerts.length === 0) {
        ctx.enrich.notice(
          `0 of ${all.length} active alerts apply to route ${routeId}. Omit routeId for all of them.`,
        );
      } else if (directMatches === 0) {
        ctx.enrich.notice(
          `No active alert specifically names route ${routeId}; returning ${alerts.length} of ${all.length} active alerts that are fleet-wide or unscoped. Omit routeId for all of them.`,
        );
      } else {
        ctx.enrich.notice(
          `${alerts.length} of ${all.length} active alerts apply to route ${routeId}. Omit routeId for all of them.`,
        );
      }
    }

    return { alerts };
  },

  format: (result) => {
    if (result.alerts.length === 0) {
      return [{ type: 'text', text: 'No active ferry alerts.' }];
    }
    const lines: string[] = [];
    for (const a of result.alerts) {
      const id = a.alertId != null ? ` #${a.alertId}` : '';
      lines.push(`### ${escapeMarkdownInline(a.alertTitle ?? 'Alert')}${id}`);
      if (a.alertType) lines.push(`**Type:** ${escapeMarkdownInline(a.alertType)}`);
      if (a.alertDescription) lines.push(escapeMarkdownInline(a.alertDescription));
      if (a.bulletinText) lines.push(escapeMarkdownInline(a.bulletinText));
      lines.push(
        a.impactedRouteIds.length > 0
          ? `**Impacted Route IDs:** ${a.impactedRouteIds.join(', ')} (use wsdot_get_ferry_routes to look up names)`
          : '**Impacted Route IDs:** none listed',
      );
      // An alert with no route IDs is ambiguous on its own — say which of the two it is. The
      // flag is rendered whenever upstream states it, since "not fleet-wide" is as much a fact
      // as "fleet-wide" and structuredContent carries both.
      if (a.affectsAllRoutes === true) {
        lines.push('**Impacted Routes:** all routes — this alert affects the whole fleet.');
      } else if (a.affectsAllRoutes === false) {
        lines.push(
          a.impactedRouteIds.length > 0
            ? '**Impacted Routes:** not fleet-wide — only the route IDs above (affectsAllRoutes: false).'
            : '**Impacted Routes:** none listed — this alert names no specific route.',
        );
      }
      if (a.publishDate)
        lines.push(
          `**Published:** ${escapeMarkdownInline(localThenUtc(a.publishDate, a.publishDateLocal))}`,
        );
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
