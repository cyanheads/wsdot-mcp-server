/**
 * @fileoverview Tool to fetch real-time vessel positions for all WSF ferries.
 * @module mcp-server/tools/definitions/get-vessel-locations.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { coordinatePair } from '@/mcp-server/tools/coordinate-pair.js';
import { localThenUtc } from '@/mcp-server/tools/local-time.js';
import { getFerryApiService } from '@/services/ferry/ferry-service.js';
import { CALL_BUDGET_MS } from '@/services/wsdot-http.js';

export const getVesselLocations = tool('wsdot_get_vessel_locations', {
  title: 'Get Vessel Locations',
  description:
    'Returns real-time AIS positions, speed, heading, ETA, and dock status for all WSF vessels (including vessels currently out of service). Use for "where is the ferry now?", vessel tracking, or checking if a vessel is in service. Position data may lag by 30–60 seconds. Many fields are absent for vessels not currently operating.',
  annotations: { readOnlyHint: true },
  input: z.object({}),
  output: z.object({
    vessels: z
      .array(
        z
          .object({
            vesselId: z.number().optional().describe('Unique vessel identifier.'),
            vesselName: z
              .string()
              .optional()
              .describe('Vessel name (e.g. "Yakima", "Walla Walla").'),
            inService: z
              .boolean()
              .optional()
              .describe('Whether the vessel is currently in service.'),
            atDock: z
              .boolean()
              .optional()
              .describe('True when the vessel is docked at a terminal.'),
            departingTerminalId: z
              .number()
              .optional()
              .describe('Terminal the vessel is departing from.'),
            departingTerminalName: z.string().optional().describe('Departing terminal name.'),
            arrivingTerminalId: z
              .number()
              .optional()
              .describe('Terminal the vessel is heading toward.'),
            arrivingTerminalName: z.string().optional().describe('Arriving terminal name.'),
            latitude: z.number().optional().describe('Current latitude (AIS position).'),
            longitude: z.number().optional().describe('Current longitude (AIS position).'),
            speed: z.number().optional().describe('Speed in knots.'),
            heading: z.number().optional().describe('Heading in degrees (0–359).'),
            leftDock: z
              .string()
              .optional()
              .describe('Time the vessel last left the dock (ISO 8601, UTC).'),
            leftDockLocal: z
              .string()
              .optional()
              .describe(
                'leftDock as Pacific time (America/Los_Angeles): ISO 8601 with its UTC offset, the same instant at the same precision — the form to quote as a clock time. Absent when leftDock is absent or not an ISO 8601 instant.',
              ),
            eta: z
              .string()
              .optional()
              .describe('Estimated arrival time at the destination terminal (ISO 8601, UTC).'),
            etaLocal: z
              .string()
              .optional()
              .describe(
                'eta as Pacific time (America/Los_Angeles): ISO 8601 with its UTC offset, the same instant at the same precision — the form to quote as a clock time. Absent when eta is absent or not an ISO 8601 instant.',
              ),
            scheduledDeparture: z
              .string()
              .optional()
              .describe('Scheduled departure time (ISO 8601, UTC).'),
            scheduledDepartureLocal: z
              .string()
              .optional()
              .describe(
                'scheduledDeparture as Pacific time (America/Los_Angeles): ISO 8601 with its UTC offset, the same instant at the same precision — the form to quote as a clock time. Absent when scheduledDeparture is absent or not an ISO 8601 instant.',
              ),
            opRouteAbbrev: z
              .array(z.string())
              .describe(
                'Abbreviations of routes this vessel operates on. Vessel route codes differ from wsdot_get_ferry_routes routeAbbrev on some routes (e.g. "pt-cou" vs "pt-key", and Triangle Route vessels use "f-v-s" while routes split into "f-s", "f-v-s", and "s-v") — match vessels to routes using departingTerminalId and arrivingTerminalId instead.',
              ),
            timestamp: z
              .string()
              .optional()
              .describe('AIS data timestamp (ISO 8601, UTC) — indicates position data age.'),
            timestampLocal: z
              .string()
              .optional()
              .describe(
                'timestamp as Pacific time (America/Los_Angeles): ISO 8601 with its UTC offset, the same instant at the same precision. Absent when timestamp is absent or not an ISO 8601 instant.',
              ),
          })
          .describe('Real-time position and status for one WSF vessel.'),
      )
      .describe('All WSF vessels with real-time position data.'),
  }),

  enrichment: {
    totalCount: z.number().describe('Total number of vessels returned.'),
    notice: z
      .string()
      .optional()
      .describe('Optional notice when no vessel data is available. Absent on normal results.'),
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

  async handler(_input, ctx) {
    const vessels = await getFerryApiService().getVesselLocations(ctx);
    ctx.log.info('Vessel locations fetched', { count: vessels.length });

    ctx.enrich({ totalCount: vessels.length });
    if (vessels.length === 0) {
      ctx.enrich.notice(
        'No vessel location data available. The WSF API may be temporarily unavailable — retry in 30 seconds.',
      );
    }

    return { vessels };
  },

  format: (result) => {
    if (result.vessels.length === 0) {
      return [{ type: 'text', text: 'No vessel location data available.' }];
    }
    const lines: string[] = [];
    for (const v of result.vessels) {
      const name = v.vesselName ?? `Vessel ${v.vesselId ?? '?'}`;
      lines.push(`### ${escapeMarkdownInline(name)}`);
      if (typeof v.inService === 'boolean')
        lines.push(`**In Service:** ${v.inService ? 'Yes' : 'No'}`);
      if (typeof v.atDock === 'boolean') lines.push(`**At Dock:** ${v.atDock ? 'Yes' : 'No'}`);
      if (v.departingTerminalId != null || v.departingTerminalName) {
        lines.push(
          `**Departing:** ${escapeMarkdownInline(v.departingTerminalName ?? '')}${v.departingTerminalId != null ? ` (ID: ${v.departingTerminalId})` : ''}`,
        );
      }
      if (v.arrivingTerminalId != null || v.arrivingTerminalName) {
        lines.push(
          `**Arriving:** ${escapeMarkdownInline(v.arrivingTerminalName ?? '')}${v.arrivingTerminalId != null ? ` (ID: ${v.arrivingTerminalId})` : ''}`,
        );
      }
      // Render full upstream precision so content[] matches structuredContent — rounding here
      // creates client-dependent vessel positions (the two channels must carry identical data).
      const position = coordinatePair(v.latitude, v.longitude);
      if (position) lines.push(`**Position:** ${position}`);
      if (v.speed != null) lines.push(`**Speed:** ${v.speed} knots`);
      if (v.heading != null) lines.push(`**Heading:** ${v.heading}°`);
      if (v.leftDock)
        lines.push(
          `**Left Dock:** ${escapeMarkdownInline(localThenUtc(v.leftDock, v.leftDockLocal))}`,
        );
      if (v.eta) lines.push(`**ETA:** ${escapeMarkdownInline(localThenUtc(v.eta, v.etaLocal))}`);
      if (v.scheduledDeparture)
        lines.push(
          `**Scheduled Departure:** ${escapeMarkdownInline(localThenUtc(v.scheduledDeparture, v.scheduledDepartureLocal))}`,
        );
      // A vessel between assignments reports an empty route list; that is a fact structuredContent
      // states, so content[] says it rather than omitting the field.
      lines.push(
        v.opRouteAbbrev.length > 0
          ? `**Routes:** ${escapeMarkdownInline(v.opRouteAbbrev.join(', '))}`
          : '**Routes:** none reported',
      );
      if (v.timestamp)
        lines.push(
          `**Position Timestamp:** ${escapeMarkdownInline(localThenUtc(v.timestamp, v.timestampLocal))}`,
        );
      if (v.vesselId != null) lines.push(`**Vessel ID:** ${v.vesselId}`);
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
