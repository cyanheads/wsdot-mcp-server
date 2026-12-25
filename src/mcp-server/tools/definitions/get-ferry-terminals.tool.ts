/**
 * @fileoverview Tool to list all WSF ferry terminals with their numeric IDs.
 * @module mcp-server/tools/definitions/get-ferry-terminals.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { coordinatePair } from '@/mcp-server/tools/coordinate-pair.js';
import { getFerryApiService } from '@/services/ferry/ferry-service.js';
import { CALL_BUDGET_MS } from '@/services/wsdot-http.js';

export const getFerryTerminals = tool('wsdot_get_ferry_terminals', {
  title: 'Get Ferry Terminals',
  description:
    'Returns all WSF ferry terminals with their numeric IDs, names, abbreviations, and coordinates. Call this first to resolve human-readable terminal names (e.g. "Bainbridge Island", "Seattle", "Kingston") to the numeric terminal IDs required by the schedule and space tools. The terminal list is small (20 terminals) and rarely changes.',
  annotations: { readOnlyHint: true },
  input: z.object({}),
  output: z.object({
    terminals: z
      .array(
        z
          .object({
            terminalId: z
              .number()
              .optional()
              .describe(
                'Numeric terminal ID used in schedule and space API calls. Absent when upstream omits it.',
              ),
            terminalName: z
              .string()
              .optional()
              .describe(
                'Full terminal name (e.g. "Bainbridge Island"). Absent when upstream omits it.',
              ),
            terminalAbbrev: z.string().optional().describe('Short abbreviation (e.g. "BI").'),
            latitude: z.number().optional().describe('Terminal latitude.'),
            longitude: z.number().optional().describe('Terminal longitude.'),
          })
          .describe('A WSF ferry terminal with its ID and location.'),
      )
      .describe('All WSF ferry terminals.'),
  }),

  enrichment: {
    totalCount: z.number().describe('Total number of terminals returned.'),
    notice: z
      .string()
      .optional()
      .describe('Optional notice when no terminal data is available. Absent on normal results.'),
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
    const terminals = await getFerryApiService().getTerminals(ctx);
    ctx.log.info('Ferry terminals fetched', { count: terminals.length });

    ctx.enrich({ totalCount: terminals.length });
    if (terminals.length === 0) {
      ctx.enrich.notice(
        'No terminal data available. The WSF API may be temporarily unavailable — retry in 30 seconds.',
      );
    }

    return { terminals };
  },

  format: (result) => {
    if (result.terminals.length === 0) {
      return [{ type: 'text', text: 'No ferry terminal data available.' }];
    }
    const lines: string[] = [];
    for (const t of result.terminals) {
      const abbrev = t.terminalAbbrev ? ` (${escapeMarkdownInline(t.terminalAbbrev)})` : '';
      const details = [
        t.terminalId != null ? `ID: ${t.terminalId}` : undefined,
        coordinatePair(t.latitude, t.longitude),
      ].filter(Boolean);
      lines.push(
        `- **${escapeMarkdownInline(t.terminalName ?? 'Terminal')}**${abbrev}${details.length > 0 ? ` — ${details.join(' | ')}` : ''}`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
