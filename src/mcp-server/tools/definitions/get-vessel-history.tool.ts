/**
 * @fileoverview Tool to fetch historical scheduled vs actual sailings for one WSF vessel over a
 * date range.
 * @module mcp-server/tools/definitions/get-vessel-history.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { localThenUtc } from '@/mcp-server/tools/local-time.js';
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
import { getFerryApiService, MAX_VESSEL_HISTORY_DAYS } from '@/services/ferry/ferry-service.js';
import { CALL_BUDGET_MS } from '@/services/wsdot-http.js';

const LIMIT: PageLimitSpec = {
  tool: 'wsdot_get_vessel_history',
  unit: 'sailings',
  defaultLimit: 50,
  maxLimit: 500,
};

const historyDateInput = z
  .string()
  .max(MAX_FILTER_LENGTH)
  .regex(/^\s*\d{4}-\d{2}-\d{2}/, 'Expected a YYYY-MM-DD date.');

const VesselHistorySailingSchema = z
  .object({
    vessel: z.string().optional().describe('WSF vessel name that operated the sailing.'),
    departing: z
      .string()
      .optional()
      .describe(
        'Departing terminal label as published by WSF vessel history (uses short/legacy names such as "Colman", "Keystone", "Pt. Defiance", or "Bainbridge").',
      ),
    arriving: z
      .string()
      .optional()
      .describe(
        'Arriving terminal label as published by WSF vessel history. Absent on rows where WSF omits the destination.',
      ),
    scheduledDepart: z
      .string()
      .optional()
      .describe(
        'Scheduled departure time (ISO 8601, UTC). Quote scheduledDepartLocal for the Pacific clock time.',
      ),
    scheduledDepartLocal: z
      .string()
      .optional()
      .describe(
        'scheduledDepart as Pacific time (America/Los_Angeles): ISO 8601 with its UTC offset, the same instant at the same precision — the form to quote as a clock time. Absent when scheduledDepart is absent or not an ISO 8601 instant.',
      ),
    actualDepart: z
      .string()
      .optional()
      .describe(
        'Actual departure time (ISO 8601, UTC). Compare against scheduledDepart for on-time or delay analysis.',
      ),
    actualDepartLocal: z
      .string()
      .optional()
      .describe(
        'actualDepart as Pacific time (America/Los_Angeles): ISO 8601 with its UTC offset, the same instant at the same precision — the form to quote as a clock time. Absent when actualDepart is absent or not an ISO 8601 instant.',
      ),
    estArrival: z
      .string()
      .optional()
      .describe(
        'Estimated arrival time (ISO 8601, UTC). Absent on rows where WSF omits the arrival time.',
      ),
    estArrivalLocal: z
      .string()
      .optional()
      .describe(
        'estArrival as Pacific time (America/Los_Angeles): ISO 8601 with its UTC offset, the same instant at the same precision — the form to quote as a clock time. Absent when estArrival is absent or not an ISO 8601 instant.',
      ),
  })
  .describe('One historical WSF sailing with scheduled departure, actual departure, and arrival.');

export const getVesselHistory = tool('wsdot_get_vessel_history', {
  title: 'Get Vessel History',
  description: `Returns historical scheduled and actual departures for one WSF vessel over an inclusive date range (up to ${MAX_VESSEL_HISTORY_DAYS} days). Use for on-time performance, delay analysis, or auditing past sailings — wsdot_get_ferry_schedule covers only today and future dates, and wsdot_get_vessel_locations covers only the current trip. Pass a vessel name from wsdot_get_vessel_locations (which lists all 21 WSF vessels, including out-of-service vessels); multi-word names like "Walla Walla" work as written. Optionally filter locally by departingTerminalId and/or arrivingTerminalId using numeric IDs from wsdot_get_ferry_terminals (mapped across WSF vessel history's legacy terminal names such as Colman, Keystone, and Pt. Defiance). All timestamps are ISO 8601 UTC beside Pacific Local siblings (scheduledDepartLocal, actualDepartLocal, estArrivalLocal). Results are ordered chronologically and paged (default ${LIMIT.defaultLimit}, max ${LIMIT.maxLimit}).`,
  annotations: { readOnlyHint: true },
  input: z.object({
    vesselName: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .regex(/\S/, 'Expected a non-blank vessel name.')
      .describe(
        'WSF vessel name (e.g. "Wenatchee", "Walla Walla", "Chelan"). Case-insensitive; spaces in multi-word names are handled automatically. Use wsdot_get_vessel_locations to list all 21 WSF vessels, including out-of-service vessels.',
      ),
    dateStart: historyDateInput.describe(
      `Start date of the inclusive history window (YYYY-MM-DD, or an ISO timestamp whose date prefix is used). Must be on or before dateEnd and span at most ${MAX_VESSEL_HISTORY_DAYS} inclusive days.`,
    ),
    dateEnd: historyDateInput.describe(
      `End date of the inclusive history window (YYYY-MM-DD, or an ISO timestamp whose date prefix is used). Must be on or after dateStart and span at most ${MAX_VESSEL_HISTORY_DAYS} inclusive days.`,
    ),
    departingTerminalId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Optional departing terminal numeric ID filter (use wsdot_get_ferry_terminals for IDs).',
      ),
    arrivingTerminalId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Optional arriving terminal numeric ID filter (use wsdot_get_ferry_terminals for IDs).',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based index of the first sailing to return, for paging. Defaults to 0.'),
    limit: pageLimitSchema(LIMIT),
  }),
  output: z.object({
    sailings: z
      .array(VesselHistorySailingSchema)
      .describe('Matching historical sailings for this page, in chronological order.'),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe('Total historical sailings matching the filters across all pages.'),
    nextOffset: z
      .number()
      .nullable()
      .describe('Offset to pass to retrieve the next page, or null when this is the last page.'),
    hasMore: z.boolean().describe('True when more sailings remain beyond the current page.'),
    vesselFilter: z.string().describe('Trimmed vessel name applied to the query.'),
    dateStart: z.string().describe('Normalized inclusive start date (YYYY-MM-DD).'),
    dateEnd: z.string().describe('Normalized inclusive end date (YYYY-MM-DD).'),
    departingTerminalFilter: z
      .number()
      .optional()
      .describe('Departing terminal ID filter applied, or absent if unfiltered.'),
    arrivingTerminalFilter: z
      .number()
      .optional()
      .describe('Arriving terminal ID filter applied, or absent if unfiltered.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Page window summary, guidance when no sailings matched or the offset ran past the end, and the applied limit when a larger one was clamped.',
      ),
  },

  enrichmentTrailer: {
    vesselFilter: {
      render: (vessel) => `**Vessel:** ${escapeMarkdownInline(vessel)}`,
    },
    notice: {
      render: (notice) =>
        notice
          ?.split(/\r\n|\r|\n/)
          .map((line) => (line === '' ? '>' : `> ${escapeMarkdownInline(line)}`))
          .join('\n') ?? '',
    },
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
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'dateStart or dateEnd is not a real YYYY-MM-DD calendar date.',
      retryable: false,
      recovery:
        'Pass real calendar dates in YYYY-MM-DD format for both dateStart and dateEnd (e.g. 2026-11-01).',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: `dateStart is after dateEnd, or the inclusive range exceeds ${MAX_VESSEL_HISTORY_DAYS} days.`,
      retryable: false,
      recovery: `Pass dateStart on or before dateEnd spanning at most ${MAX_VESSEL_HISTORY_DAYS} inclusive calendar days, and split longer periods into multiple calls.`,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_terminal_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'departingTerminalId or arrivingTerminalId is not a recognized WSF ferry terminal ID.',
      retryable: false,
      recovery:
        'Call wsdot_get_ferry_terminals to look up valid numeric WSF terminal IDs, or omit the terminal filter.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const history = await getFerryApiService().getVesselHistory(
      {
        vesselName: input.vesselName,
        dateStart: input.dateStart,
        dateEnd: input.dateEnd,
        ...(input.departingTerminalId !== undefined && {
          departingTerminalId: input.departingTerminalId,
        }),
        ...(input.arrivingTerminalId !== undefined && {
          arrivingTerminalId: input.arrivingTerminalId,
        }),
        deadlineAt: Date.now() + CALL_BUDGET_MS,
      },
      ctx,
    );

    const totalCount = history.sailings.length;
    const offset = input.offset ?? 0;
    const page = clampPageLimit(LIMIT, input.limit, ctx);
    const { rows: sailings, hasMore, nextOffset } = slicePage(history.sailings, offset, page.limit);

    ctx.log.info('Vessel history fetched', {
      vesselName: history.vesselName,
      dateStart: history.dateStart,
      dateEnd: history.dateEnd,
      unfilteredCount: history.unfilteredCount,
      totalCount,
      offset,
      limit: page.limit,
      returned: sailings.length,
    });

    ctx.enrich({
      totalCount,
      nextOffset,
      hasMore,
      vesselFilter: history.vesselName,
      dateStart: history.dateStart,
      dateEnd: history.dateEnd,
      ...(input.departingTerminalId !== undefined && {
        departingTerminalFilter: input.departingTerminalId,
      }),
      ...(input.arrivingTerminalId !== undefined && {
        arrivingTerminalFilter: input.arrivingTerminalId,
      }),
    });

    if (totalCount === 0) {
      let guidance: string;
      if (history.unfilteredCount === 0) {
        guidance = `No historical sailings found for "${history.vesselName}" from ${history.dateStart} to ${history.dateEnd}. Check the vessel name with wsdot_get_vessel_locations (which lists all 21 WSF vessels, including out-of-service vessels), or verify the vessel was in service and the date range is not in the future.`;
      } else {
        const filters = [
          input.departingTerminalId !== undefined
            ? `departingTerminalId ${input.departingTerminalId}`
            : undefined,
          input.arrivingTerminalId !== undefined
            ? `arrivingTerminalId ${input.arrivingTerminalId}`
            : undefined,
        ]
          .filter(Boolean)
          .join(' and ');
        guidance = `0 of ${history.unfilteredCount} historical sailings for "${history.vesselName}" (${history.dateStart} to ${history.dateEnd}) matched ${filters}. Omit the terminal filter(s) to see all sailings for this vessel, or check terminal IDs with wsdot_get_ferry_terminals.`;
      }
      ctx.enrich.notice(withClampNotice(guidance, page));
    } else if (sailings.length === 0) {
      ctx.enrich.notice(
        withClampNotice(
          `Offset ${offset} is past the end of ${totalCount} matching sailings. Use an offset between 0 and ${totalCount - 1}.`,
          page,
        ),
      );
    } else {
      const shown = `Showing sailings ${offset + 1}–${offset + sailings.length} of ${totalCount}.`;
      ctx.enrich.notice(withClampNotice(withContinuation(shown, nextOffset), page));
    }

    return { sailings };
  },

  format: (result) => {
    if (result.sailings.length === 0) {
      return [{ type: 'text', text: 'No historical sailings found.' }];
    }
    return [{ type: 'text', text: renderPage(result.sailings, renderSailing) }];
  },
});

/** One historical sailing's `content[]` block, carrying every present field in `structuredContent`. */
function renderSailing(s: z.infer<typeof VesselHistorySailingSchema>): string {
  const lines: string[] = [];
  const route =
    s.departing && s.arriving ? `${s.departing} → ${s.arriving}` : (s.departing ?? s.arriving);
  const heading = [s.vessel, route].filter(Boolean).join(' — ') || 'Sailing';
  lines.push(`### ${escapeMarkdownInline(heading)}`);
  if (s.vessel) lines.push(`**Vessel:** ${escapeMarkdownInline(s.vessel)}`);
  if (s.departing) lines.push(`**Departing:** ${escapeMarkdownInline(s.departing)}`);
  if (s.arriving) lines.push(`**Arriving:** ${escapeMarkdownInline(s.arriving)}`);
  if (s.scheduledDepart) {
    lines.push(
      `**Scheduled Depart:** ${escapeMarkdownInline(localThenUtc(s.scheduledDepart, s.scheduledDepartLocal))}`,
    );
  }
  if (s.actualDepart) {
    lines.push(
      `**Actual Depart:** ${escapeMarkdownInline(localThenUtc(s.actualDepart, s.actualDepartLocal))}`,
    );
  }
  if (s.estArrival) {
    lines.push(
      `**Est. Arrival:** ${escapeMarkdownInline(localThenUtc(s.estArrival, s.estArrivalLocal))}`,
    );
  }
  return lines.join('\n');
}
