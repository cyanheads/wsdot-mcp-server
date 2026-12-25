/**
 * @fileoverview Tool to search highway camera locations and metadata from the WSDOT Traffic API.
 * @module mcp-server/tools/definitions/search-cameras.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownImage, markdownLink } from '@cyanheads/mcp-ts-core/utils';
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
  foldDashes,
  formatRoute,
  formatWrongTypeNotice,
  parsedRouteMatchesRoad,
  parseRouteFilter,
} from '@/services/traffic/route-match.js';
import { byIdThenContent } from '@/services/traffic/stable-order.js';
import { getTrafficApiService } from '@/services/traffic/traffic-service.js';
import { CALL_BUDGET_MS } from '@/services/wsdot-http.js';

const LIMIT: PageLimitSpec = {
  tool: 'wsdot_search_cameras',
  unit: 'cameras',
  defaultLimit: 50,
  maxLimit: 500,
};

/** Accepted camera region codes, independent of current feed coverage. */
const REGIONS = ['ER', 'NC', 'NW', 'OL', 'OS', 'SC', 'SW', 'WA'];

const CameraSchema = z
  .object({
    cameraId: z.number().optional().describe('Unique camera identifier.'),
    title: z.string().optional().describe('Camera title or location description.'),
    description: z.string().optional().describe('Additional description.'),
    imageUrl: z
      .string()
      .optional()
      .describe(
        'URL of the camera image. The image belongs to the owner the camera lists, and to WSDOT when none is listed.',
      ),
    imageWidth: z.number().optional().describe('Image width in pixels.'),
    imageHeight: z.number().optional().describe('Image height in pixels.'),
    owner: z
      .string()
      .optional()
      .describe(
        'Owner of the camera image as the feed lists it, e.g. "City of Seattle" or "WSDOT Aviation". Absent on most cameras: an image with no listed owner belongs to WSDOT.',
      ),
    ownerUrl: z
      .string()
      .optional()
      .describe('Web page of the image owner as the feed lists it. Absent when none is listed.'),
    roadName: z.string().optional().describe('Road the camera monitors.'),
    direction: z
      .string()
      .optional()
      .describe(
        'Traffic-direction code monitored: N/S/E/W, B (both), NB/SB/EB/WB. Some sites use other location-specific markers.',
      ),
    milePost: z
      .number()
      .optional()
      .describe(
        "The feed's milepost for the camera, a whole number. It can differ from titleMilePost by more than a mile; the milepost bounds match either value. Absent for airport cameras.",
      ),
    titleMilePost: z
      .number()
      .optional()
      .describe(
        'Milepost written in the camera title (119.5 from "US 97 at MP 119.5: …"), usually the decimal posted milepost. It can differ from milePost, and on a concurrent or spur route it can be that route\'s own milepost; the milepost bounds match either value. Absent when the title carries none.',
      ),
    region: z.string().optional().describe('WSDOT region.'),
    latitude: z.number().optional().describe('Camera latitude.'),
    longitude: z.number().optional().describe('Camera longitude.'),
  })
  .describe('Camera metadata and image URL for one WSDOT highway camera.');

export const searchCameras = tool('wsdot_search_cameras', {
  title: 'Search Highway Cameras',
  description: `Returns WSDOT highway camera locations, descriptions, owners, and image URLs. Camera images belong to the owner each camera lists, and to WSDOT when none is listed — only metadata and image URLs are returned, not image bytes. Filter by state route ("I-90", "90", "SR 520", or "520" all work), WSDOT region, milepost range (matched against both the feed milepost and the milepost in the title), or words in the camera title ("Snoqualmie"). Results are ordered by cameraId and paged — pass offset/limit to page through the full set.`,
  annotations: { readOnlyHint: true },
  input: z.object({
    stateRoute: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .optional()
      .describe(
        'State route to filter by. Accepts natural forms — "I-90", "90", "090", "SR 520", "520", "I-90E", "I-405NB" — or multiple routes separated by ",", ";", "/", "&", "and", or "or" (e.g. "I-5, SR 520"), matched case-, dash-, and space-insensitively to the route number. Camera road names carry a route-type prefix, which is compared when the filter carries one too: "SR 26" excludes US 26, while a bare "26" returns both. Alternate suffixes ("A"/"AR") are part of the route so "US 97" excludes US 97A, whereas WSDOT spur/couplet codes and compass direction suffixes ("I-405NB") match the base route. Omit to include all routes.',
      ),
    region: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .optional()
      .describe(
        'WSDOT region code: NW (Northwest), SW (Southwest), OL (Olympic), ER (Eastern), SC (South Central), NC (North Central), or WA (airport cameras plus a few ferry-terminal cameras; most ferry-terminal cameras are in NW and OL). OS is accepted and currently has no cameras in the feed. Matching is case-insensitive. wsdot_search_alerts takes region names instead.',
      ),
    startMilepost: z
      .number()
      .optional()
      .describe(
        'Start of the milepost range. A camera matches when its feed milepost (milePost) or title milepost (titleMilePost) lies in the range; the two can differ by miles. A camera with no feed milepost is included unless it is an airport camera. Either bound may be given alone; when both are given, startMilepost must not exceed endMilepost.',
      ),
    endMilepost: z
      .number()
      .optional()
      .describe(
        'End of the milepost range, matched like startMilepost against milePost and titleMilePost, which can differ. Airport cameras are excluded whenever either bound is given.',
      ),
    titleContains: z
      .string()
      .max(MAX_FILTER_LENGTH)
      .optional()
      .describe(
        'Words to find in the camera title, as WSDOT wrote it. Case- and dash-insensitive (Unicode dashes match "-"); every whitespace-separated word must appear, in any order — "Snoqualmie" returns "Snoqualmie Summit" and "East Snoqualmie Summit" but not a nearby camera titled "Hyak". Most titles lead with route and milepost ("I-90 at MP 52: …"), so filter a route with stateRoute rather than here. Combines with the other filters. Omit to include every title.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based index of the first camera to return, for paging. Defaults to 0.'),
    limit: pageLimitSchema(LIMIT),
  }),
  output: z.object({
    cameras: z
      .array(CameraSchema)
      .describe(
        'Camera metadata and image URLs. Images belong to the owner each camera lists, and to WSDOT when none is listed.',
      ),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe('Total cameras matching the filters across all pages (not just this page).'),
    nextOffset: z
      .number()
      .nullable()
      .describe('Offset to pass to retrieve the next page, or null when this is the last page.'),
    hasMore: z.boolean().describe('True when more cameras remain beyond the current page.'),
    appliedFilters: z
      .object({
        stateRoute: z.string().optional().describe('State route filter applied.'),
        region: z.string().optional().describe('Region filter applied.'),
        startMilepost: z.number().optional().describe('Start milepost filter applied.'),
        endMilepost: z.number().optional().describe('End milepost filter applied.'),
        titleContains: z.string().optional().describe('Title words filter applied.'),
      })
      .describe('Active filters applied to the camera search.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Informational note about the page window, image ownership, unmatched routes in a multi-route filter, wrong-route-type guidance when the feed lists a requested number under another prefix (e.g. "SR 101" → "US 101"), or empty results. Ends with the applied limit when a larger one was clamped. Absent when not applicable.',
      ),
  },

  enrichmentTrailer: {
    appliedFilters: {
      render: (filters) => {
        const parts: string[] = [];
        if (filters.stateRoute)
          parts.push(`- **Route:** ${escapeMarkdownInline(filters.stateRoute)}`);
        if (filters.region) parts.push(`- **Region:** ${escapeMarkdownInline(filters.region)}`);
        if (filters.startMilepost != null) parts.push(`- **Start MP:** ${filters.startMilepost}`);
        if (filters.endMilepost != null) parts.push(`- **End MP:** ${filters.endMilepost}`);
        if (filters.titleContains)
          parts.push(`- **Title contains:** ${escapeMarkdownInline(filters.titleContains)}`);
        return parts.length > 0
          ? `**Applied Filters:**\n${parts.join('\n')}`
          : '**Applied Filters:** none';
      },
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
    {
      reason: 'invalid_region',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The region is outside the set of accepted camera region codes.',
      recovery: `Pass one of the region codes ${REGIONS.join(', ')} (case-insensitive), or omit region.`,
    },
    {
      reason: 'invalid_milepost_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'startMilepost is greater than endMilepost.',
      recovery:
        'Pass startMilepost less than or equal to endMilepost, or give only one bound for an open-ended range.',
    },
  ],

  async handler(input, ctx) {
    const stateRoute = input.stateRoute?.trim() || undefined;
    const region = input.region?.trim() || undefined;
    const titleContains = input.titleContains?.trim() || undefined;
    if (region && !REGIONS.includes(region.toUpperCase())) {
      throw ctx.fail(
        'invalid_region',
        `Unknown region "${region}" — wsdot_search_cameras takes a WSDOT region code.`,
      );
    }
    if (
      input.startMilepost != null &&
      input.endMilepost != null &&
      input.startMilepost > input.endMilepost
    ) {
      throw ctx.fail(
        'invalid_milepost_range',
        `startMilepost ${input.startMilepost} is greater than endMilepost ${input.endMilepost}.`,
      );
    }
    const cameraFilters = {
      ...(stateRoute && { stateRoute }),
      ...(region && { region }),
      ...(input.startMilepost != null && { startMilepost: input.startMilepost }),
      ...(input.endMilepost != null && { endMilepost: input.endMilepost }),
    };
    const {
      cameras: fetched,
      absentRegion,
      wrongTypeRoutes,
    } = await getTrafficApiService().searchCameras(cameraFilters, ctx);

    // Every word must appear somewhere in the dash-folded title; a camera with no title cannot match.
    const tokens = titleContains ? foldDashes(titleContains).toLowerCase().split(/\s+/) : undefined;
    const matched = tokens
      ? fetched.filter((c) => {
          const title = c.title != null ? foldDashes(c.title).toLowerCase() : undefined;
          return title != null && tokens.every((t) => title.includes(t));
        })
      : fetched;

    // The camera feed serves one camera set in more than one row order, so a given offset is only
    // reproducible once the rows are ordered here. Cameras with no cameraId sort last.
    const allCameras = matched.toSorted(byIdThenContent((c) => c.cameraId));

    const parsedRoute = stateRoute ? parseRouteFilter(stateRoute) : undefined;
    const hasOtherFilters =
      region !== undefined ||
      input.startMilepost != null ||
      input.endMilepost != null ||
      titleContains !== undefined;
    const wrongTypeSet = new Set((wrongTypeRoutes ?? []).map((w) => w.requested));
    const wrongTypeNotices = (wrongTypeRoutes ?? []).map((w) =>
      formatWrongTypeNotice(w, 'camera', 'cameras', { hasOtherFilters }),
    );
    const unmatchedOther =
      parsedRoute && parsedRoute.routes.length > 1
        ? parsedRoute.routes
            .filter(
              (route) =>
                !wrongTypeSet.has(formatRoute(route)) &&
                !allCameras.some(
                  (c) => c.roadName != null && parsedRouteMatchesRoad(route, c.roadName),
                ),
            )
            .map(formatRoute)
        : [];
    const perRouteParts = [
      ...wrongTypeNotices,
      ...(unmatchedOther.length > 0 ? [`No cameras matched ${unmatchedOther.join(', ')}.`] : []),
    ];

    const appliedFilters = { ...cameraFilters, ...(titleContains && { titleContains }) };

    // Page the full filtered set so structuredContent and content[] carry the identical
    // page (the service stays filter-only; paging is a tool-handler concern). totalCount
    // stays the full match count so the agent knows how much lies beyond this page.
    const totalCount = allCameras.length;
    const offset = input.offset ?? 0;
    const page = clampPageLimit(LIMIT, input.limit, ctx);
    const { rows: cameras, hasMore, nextOffset } = slicePage(allCameras, offset, page.limit);

    ctx.log.info('Cameras fetched', {
      totalCount,
      offset,
      limit: page.limit,
      returned: cameras.length,
    });

    ctx.enrich({ totalCount, appliedFilters, nextOffset, hasMore });

    if (totalCount === 0) {
      let notice = 'No camera data available statewide.';
      if (absentRegion) {
        notice = [
          `No cameras in region ${absentRegion} are currently listed in the WSDOT feed.`,
          ...wrongTypeNotices,
        ].join(' ');
      } else if (wrongTypeNotices.length > 0) {
        notice = perRouteParts.join(' ');
      } else if (unmatchedOther.length > 0) {
        notice = `No cameras matched the applied filters (no matches for ${unmatchedOther.join(', ')}). Try removing the stateRoute, region, milepost, or titleContains filters.`;
      } else if (Object.keys(appliedFilters).length > 0) {
        notice =
          'No cameras matched the applied filters. Try removing the stateRoute, region, milepost, or titleContains filters.';
      }
      ctx.enrich.notice(withClampNotice(notice, page));
    } else if (cameras.length === 0) {
      ctx.enrich.notice(
        withClampNotice(
          `Offset ${offset} is past the end of ${totalCount} matching cameras. Use an offset between 0 and ${totalCount - 1}.`,
          page,
        ),
      );
    } else {
      const routeNote = perRouteParts.length > 0 ? ` ${perRouteParts.join(' ')}` : '';
      const shown = `Showing cameras ${offset + 1}–${offset + cameras.length} of ${totalCount}. Camera images belong to the owner each camera lists, and to WSDOT when none is listed.${routeNote}`;
      ctx.enrich.notice(withClampNotice(withContinuation(shown, nextOffset), page));
    }

    return { cameras };
  },

  format: (result) => {
    if (result.cameras.length === 0) {
      return [{ type: 'text', text: 'No cameras found.' }];
    }
    return [{ type: 'text', text: renderPage(result.cameras, renderCamera) }];
  },
});

/** One camera's `content[]` block, as `format()` renders it. */
function renderCamera(c: z.infer<typeof CameraSchema>): string {
  const lines = [`### ${escapeMarkdownInline(c.title ?? `Camera ${c.cameraId ?? ''}`)}`];
  if (c.description) lines.push(escapeMarkdownInline(c.description));
  // Direction and both mileposts stand on their own — gating the whole line on roadName drops
  // them from content[] for a camera that reports a position but no road name.
  const loc = [
    c.roadName,
    c.direction,
    c.milePost != null ? `MP ${c.milePost}` : undefined,
    c.titleMilePost != null ? `(title MP ${c.titleMilePost})` : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  if (loc) lines.push(`**Location:** ${escapeMarkdownInline(loc)}`);
  if (c.region) lines.push(`**Region:** ${escapeMarkdownInline(c.region)}`);
  if (c.imageUrl) lines.push(`**Image:** ${markdownImage('Camera image', c.imageUrl)}`);
  if (c.owner) {
    const owner = c.ownerUrl ? markdownLink(c.owner, c.ownerUrl) : escapeMarkdownInline(c.owner);
    lines.push(`**Owner:** ${owner}`);
  } else if (c.ownerUrl) {
    lines.push(`**Owner URL:** ${markdownLink(c.ownerUrl, c.ownerUrl)}`);
  }
  if (c.imageWidth != null && c.imageHeight != null) {
    lines.push(`**Size:** ${c.imageWidth}×${c.imageHeight}px`);
  } else if (c.imageWidth != null) {
    lines.push(`**Size:** ${c.imageWidth}px wide (height not reported)`);
  } else if (c.imageHeight != null) {
    lines.push(`**Size:** ${c.imageHeight}px tall (width not reported)`);
  }
  const coords = coordinatePair(c.latitude, c.longitude);
  if (coords) lines.push(`**Coords:** ${coords}`);
  if (c.cameraId != null) lines.push(`**ID:** ${c.cameraId}`);
  return lines.join('\n');
}
