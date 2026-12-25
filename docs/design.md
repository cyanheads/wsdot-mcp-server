# wsdot-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `wsdot_get_mountain_passes` | All WA mountain pass conditions: road status, restrictions, weather, traction laws, temp, elevation | (none — returns all 16 passes) | `readOnlyHint: true` |
| `wsdot_search_alerts` | Highway incidents, construction, and closures filtered by route (single or multi-route), region, milepost range, or category | `stateRoute?`, `region?`, `eventCategories?`, `startMilepost?`, `endMilepost?`, `offset?`, `limit?` | `readOnlyHint: true` |
| `wsdot_get_travel_times` | Named corridor travel times (current vs. average) and endpoint locations/descriptions for tracked WA routes | `route?`, `offset?`, `limit?` | `readOnlyHint: true` |
| `wsdot_get_toll_rates` | Current dynamic toll rates and sign messages on SR 99, SR 167, I-405, SR 509, SR 520, optionally filtered by route(s) | `stateRoute?`, `offset?`, `limit?` | `readOnlyHint: true` |
| `wsdot_get_toll_rate_history` | Historical dynamic toll rate versions for a 1-hour window (90-day retention) across WA tolled facilities, optionally filtered by route(s) or `tripName` | `fromDate`, `stateRoute?`, `tripName?` | `readOnlyHint: true` |
| `wsdot_get_border_waits` | Northbound WA→Canada border crossing wait times (not US-bound) for all WA crossings (I-5 Peace Arch, SR 543 Pacific Highway, SR 539 Lynden, SR 9 Sumas) | (none — returns all crossings) | `readOnlyHint: true` |
| `wsdot_search_cameras` | Highway camera locations and metadata URLs (no image bytes — each image belongs to its listed owner, WSDOT when none) filtered by route(s), region, milepost range, or title words | `stateRoute?`, `region?`, `startMilepost?`, `endMilepost?`, `titleContains?`, `offset?`, `limit?` | `readOnlyHint: true` |
| `wsdot_get_ferry_terminals` | Terminal list with IDs, names, abbreviations, and coordinates — call first to resolve human-readable names (e.g. "Bainbridge Island") to numeric terminal IDs required by schedule, fares, space, and vessel history tools | (none — returns all terminals) | `readOnlyHint: true` |
| `wsdot_get_ferry_routes` | All WSF ferry routes operating on a given date — route ID, abbreviation, description, typical crossing time, reservation status, and directed terminal pairs each serves that day | `tripDate?` (defaults to today) | `readOnlyHint: true` |
| `wsdot_get_ferry_schedule` | Departure times for a specific ferry terminal pair on a given date, optionally filtered to remaining sailings only, with vessel ID, loading rule, annotations, `routeIds`, and `cancelledSailings` | `departingTerminalId`, `arrivingTerminalId`, `tripDate?`, `remainingOnly?` | `readOnlyHint: true` |
| `wsdot_get_ferry_fares` | WSF fares for one trip between two terminals on a date — every fare line item (passenger, senior and youth, vehicle and driver by length, motorcycle, bicycle, multi-ride cards) with its amount in dollars, plus WSF's statement of which terminal collects which fares | `departingTerminalId`, `arrivingTerminalId`, `tripDate?`, `roundTrip?` | `readOnlyHint: true` |
| `wsdot_get_vessel_locations` | Real-time AIS positions, speed, heading, ETA, and dock status for all WSF vessels (including out-of-service vessels) — use for "where is the ferry now?" or listing fleet names | (none — returns all vessels) | `readOnlyHint: true` |
| `wsdot_get_vessel_history` | Historical scheduled vs. actual departures for one WSF vessel over an inclusive date range (max 31 days), optionally filtered by departing/arriving terminal ID | `vesselName`, `dateStart`, `dateEnd`, `departingTerminalId?`, `arrivingTerminalId?`, `offset?`, `limit?` | `readOnlyHint: true` |
| `wsdot_get_terminal_space` | Reported drive-up and reservable vehicle space for upcoming sailings, at the select terminals WSF reports space for | `departingTerminalId?`, `offset?`, `limit?` | `readOnlyHint: true` |
| `wsdot_get_ferry_alerts` | Active service disruptions and bulletins across the WSF system, optionally filtered by `routeId` (always retaining fleet-wide and unscoped alerts) | `routeId?` | `readOnlyHint: true` |

### Resources

`skill://wsdot-guide/SKILL.md` serves the published ferry trip guide through `createApp({ skills: 'skills' })`. The explicit `resources` array stays empty; the framework's Skills extension registers this resource and its URI template.

Three were sketched during design — `wsdot://passes`, `wsdot://alerts/{stateRoute}`, and `wsdot://ferry/terminals` — and none were built. Each would have mirrored a tool that already returns the same data on demand, and every one of the three underlying feeds is live rather than reference data, so the injectable-context framing that justifies a resource did not hold.

### Published skill

`skills/wsdot-guide/SKILL.md` covers ferry trip decisions that combine schedule (including `cancelledSailings` and `routeIds`), fare, alert (`routeId` filtering), live space, vessel position, and vessel history evidence. Its gates prevent treating a schedule as confirmation of operation, a loading-rule code as vehicle permission, an itinerary label as a destination, an unreported space count (`displayDriveUpSpace: false`) as zero, a positive space count as a boarding guarantee, or a fare line reading 0 as free travel. It also notes `crossingTimeInMinutes`/`takesReservations` on routes, terminal-ID matching instead of `opRouteAbbrev` for vessel locations, unresolved route-alert coverage, and schedule publication limits. Tool descriptions retain the individual contracts and terminal-ID lookup requirements; the guide carries the cross-tool reasoning rather than duplicating those schemas.

### Prompts

None — this is a pure data/action server. The data speaks for itself and prompts wouldn't add value over direct tool calls.

### Enrichment

Every tool declares an `enrichment` block. `totalCount` (or `totalSailings` on schedules) and an optional `notice` are universal; the six offset/limit paged tools add `nextOffset` (nullable) and `hasMore`, `wsdot_get_toll_rate_history` adds `versionCount` and `nextFromDate` (nullable) for hour-by-hour continuation, and several add filter echoes. Enrichment is a surface distinct from `output` — it reaches `structuredContent` and a trailing `content[]` block, not the tool's return value. Per-tool fields are listed under [Tool Detail](#tool-detail).

---

## Overview

wsdot-mcp-server wraps the Washington State Department of Transportation (WSDOT) Traveler Information API and Washington State Ferries (WSF) API, exposing WA traffic conditions, mountain pass status, ferry schedules, real-time vessel tracking, toll rates, and border crossing wait times via MCP.

The server is entirely read-only. Target users are WA commuters, travelers, logistics agents, and trip-planning workflows that need current or scheduled state transportation data.

Both upstream APIs share a single access code (email registration, free).

---

## Requirements

- **Read-only** — no write operations, no state mutations
- **Access code required** — WSDOT API access code passed via env var, appended to every request as `?AccessCode={CODE}` (traffic) or `?apiaccesscode={CODE}` (ferries)
- **No documented rate limits** — no throttling required, but retry on transient failures
- **JSON only** — all endpoints support `AsJson` or JSON-native paths; no XML parsing
- **Camera images** — surface metadata and image URLs only; do not proxy image bytes. Each image belongs to the owner its camera lists (8 of 1,633 image URLs are hosted off WSDOT, 3 are PNG, and 1 has no file extension), WSDOT when none is listed
- **Ferry terminal IDs** — WSF API uses numeric terminal IDs, not names; `wsdot_get_ferry_terminals` provides the lookup
- **Date format** — ferry API accepts `YYYY-MM-DD` in the `TripDate` URL path segment; the service sends the validated ISO date unchanged. WSF's own error messages echo the date back as `M/D/YYYY`
- **No upstream pagination** — no endpoint paginates; every list endpoint returns the complete dataset in a single response. `wsdot_search_alerts`, `wsdot_get_travel_times`, `wsdot_get_toll_rates`, `wsdot_search_cameras`, `wsdot_get_terminal_space`, and `wsdot_get_vessel_history` page in the tool handler instead, slicing the full fetched set so `structuredContent` and `content[]` carry the identical page; `wsdot_get_toll_rate_history` walks forward in 1-hour upstream windows via `nextFromDate`
- **Format parity** — every field and enrichment value in `structuredContent` gets an explicit representation in `content[]`, including `false`, empty arrays, and one populated half of an independently-optional pair. Clients read different surfaces; a conditional that renders only the populated case makes them see different data. A blank string never reaches `format()`: the services apply one rule to every optional upstream string (`value?.trim() || undefined`, `src/services/text-field.ts`), so an empty, whitespace-only, or markup-only value is absent from both surfaces and a populated one is kept with its ends trimmed. A missing ID or name is absent too, never `0` or `'Unknown'`

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `TrafficApiService` | WSDOT Traffic API (`wsdot.wa.gov/Traffic/api/`) | `wsdot_get_mountain_passes`, `wsdot_search_alerts`, `wsdot_get_travel_times`, `wsdot_get_toll_rates`, `wsdot_get_toll_rate_history`, `wsdot_get_border_waits`, `wsdot_search_cameras` |
| `FerryApiService` | WSDOT Ferries API (`wsdot.wa.gov/Ferries/API/`) | `wsdot_get_ferry_terminals`, `wsdot_get_ferry_routes`, `wsdot_get_ferry_schedule`, `wsdot_get_ferry_fares`, `wsdot_get_vessel_locations`, `wsdot_get_vessel_history`, `wsdot_get_terminal_space`, `wsdot_get_ferry_alerts` |

Both services are read-only HTTP clients sharing `src/services/wsdot-http.ts`, which enforces a single 50-second call budget (`CALL_BUDGET_MS`, 15-second per-attempt timeout `UPSTREAM_TIMEOUT_MS`) across all 15 tools, reads each response body inside that timeout/cancellation boundary, classifies empty/malformed JSON and root-shape mismatches, and scrubs credentials (`AccessCode` / `apiaccesscode`) before any error or log record leaves the process. Both services keep bounded public in-memory caches — `TrafficApiService` caches static toll trip metadata from `GetTollRatesAsJson` for 1 hour, and `FerryApiService` caches route terminal pairs (`pairCache`) and schedule time adjustments (`timeAdjCache`) keyed to WSF's `cacheflushdate` stamp (see [decision 13](#design-decisions)). Init/accessor pattern: initialize once at startup, accessed via `getTrafficApiService()` / `getFerryApiService()`.

**API quirks each service must handle:**

- `TrafficApiService` — auth failure returns an HTML page (`Content-Type: text/html`, body `The supplied access code was missing or invalid.`) instead of a JSON error. `wsdot-http.ts` inspects `Content-Type` and HTML document prefixes before attempting JSON parse; a non-5xx HTML auth page throws `ConfigurationError` (`invalid_access_code`) directing the operator to verify `WSDOT_ACCESS_CODE`, while a 5xx HTML outage page throws retryable `ServiceUnavailable` (`api_unavailable`).
- `FerryApiService` — schedule endpoints report a rejected request as a JSON body `{"Message":"<human-readable error>"}`, served as HTTP 400 today and historically as HTTP 200. The response handler checks both the status and a top-level `Message` field. A message of the form `The TripDate … is not valid. The valid range begins with today's date (…) and extends to the end of the most recently posted schedule (…)` is classified in the service as `invalid_date` (non-retryable) whatever the status; the schedule and fares tools map every other rejection to `invalid_terminal_pair`, or to `invalid_date` when the date lists no routes.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `WSDOT_ACCESS_CODE` | Yes | WSDOT Traveler API access code. Register at wsdot.wa.gov/Traffic/api/. Used for both traffic and ferry endpoints. |
| `WSDOT_CLAMP_LIMITS` | No (default `true`) | Whether a paged tool clamps a `limit` above its maximum to that maximum, with a notice. `false` rejects it and advertises `maximum` in `tools/list`. Read on every call rather than cached, so a value set only in `.env` takes effect under Node; read apart from the access code, so listing tools needs no `WSDOT_ACCESS_CODE`; startup parses it once, so a value that is not a boolean word fails with a configuration error naming the variable. Each clamp increments the `wsdot.limit.clamps` counter and writes one `Clamped limit` log line. |

---

## Implementation Order

1. Config (`WSDOT_ACCESS_CODE`) and `server-config.ts`
2. `TrafficApiService` — fetch + parse helpers, shared `fetchWithTimeout` + retry wrapper
3. Traffic tools: `wsdot_get_mountain_passes`, `wsdot_get_travel_times`, `wsdot_get_border_waits`, `wsdot_get_toll_rates`
4. Traffic tools with filters: `wsdot_search_alerts`, `wsdot_search_cameras`
5. `FerryApiService` — second HTTP client, same retry pattern
6. Ferry reference tools: `wsdot_get_ferry_terminals`, `wsdot_get_ferry_routes`
7. Ferry schedule tools: `wsdot_get_ferry_schedule`, `wsdot_get_ferry_fares`, `wsdot_get_ferry_alerts`
8. Ferry real-time tools: `wsdot_get_vessel_locations`, `wsdot_get_terminal_space`

Each step is independently testable. Steps 2–4 can ship and be field-tested before touching the ferry API. A ninth step for resources was planned and dropped — see [Resources](#resources).

---

## Domain Mapping

### Traffic API — endpoints used

| Noun | Operation | Endpoint | Filter params |
|:-----|:----------|:---------|:--------------|
| MountainPass | get-all | `GET MountainPassConditionsREST.svc/GetMountainPassConditionsAsJson` | — |
| Alert | search | `GET HighwayAlertsREST.svc/SearchAlertsAsJson` | StateRoute, Region, StartingMilepost, EndingMilepost, SearchTimeStart, SearchTimeEnd |
| Alert | get-all | `GET HighwayAlertsREST.svc/GetAlertsAsJson` | — (all current alerts) |
| TravelTime | get-all | `GET TravelTimesREST.svc/GetTravelTimesAsJson` | — |
| TollRate | get-all | `GET TollRatesREST.svc/GetTollRatesAsJson` | — |
| TollTripRate | get-current | `GET TollRatesREST.svc/GetTollTripRatesAsJson` | — |
| TollTripRateHistory | get-by-date | `GET TollRatesREST.svc/GetTripRatesByDateAsJson` | fromDate, toDate |
| BorderCrossing | get-all | `GET BorderCrossingsREST.svc/GetBorderCrossingsAsJson` | — |
| Camera | search | `GET HighwayCamerasREST.svc/SearchCamerasAsJson` | StateRoute, Region, StartingMilepost, EndingMilepost |
| Camera | get-all | `GET HighwayCamerasREST.svc/GetCamerasAsJson` | — |

Excluded endpoints: TrafficFlow (sensor-level speed/volume data — too granular, ~thousands of sensors; agents won't ask for FlowDataID), WeatherInformation/WeatherStations (covered by NWS for weather; road-specific weather is available but pass conditions already include temperature and road condition), BridgeClearances (CV/logistics niche, low agent value), CVRestrictions (commercial vehicles only).

### Ferry API — endpoints used

| Noun | Operation | Endpoint |
|:-----|:----------|:---------|
| Terminal | list (with coordinates) | `GET Terminals/rest/terminallocations` |
| Route | list-by-date (details) | `GET Schedule/rest/routedetails/{TripDate}` |
| Route | exists-check (error path) | `GET Schedule/rest/routes/{TripDate}` |
| TerminalPair | list-by-date-and-route | `GET Schedule/rest/terminalsandmatesbyroute/{TripDate}/{RouteID}` |
| CacheFlushDate | get | `GET Schedule/rest/cacheflushdate` |
| TimeAdjustment | list-all | `GET Schedule/rest/timeadj` |
| Schedule | by-terminal-pair | `GET Schedule/rest/schedule/{TripDate}/{DepartingTerminalID}/{ArrivingTerminalID}` |
| Schedule | today-remaining | `GET Schedule/rest/scheduletoday/{DepartingTerminalID}/{ArrivingTerminalID}/{OnlyRemainingTimes}` |
| Alert | list | `GET Schedule/rest/alerts` |
| FareLineItem | by-trip | `GET Fares/rest/farelineitems/{TripDate}/{DepartingTerminalID}/{ArrivingTerminalID}/{RoundTrip}` |
| FareTerminalCombo | by-trip | `GET Fares/rest/terminalcombo/{TripDate}/{DepartingTerminalID}/{ArrivingTerminalID}` |
| VesselLocation | list-all | `GET Vessels/rest/vessellocations` |
| VesselHistory | by-vessel-and-dates | `GET Vessels/rest/vesselhistory/{VesselName}/{DateStart}/{DateEnd}` |
| TerminalSailingSpace | list-all | `GET Terminals/rest/terminalsailingspace` |

Excluded: `/validdaterange` (a TripDate rejection already states WSF's window, and a pre-check would miss in-window dates with no sailings loaded), `/terminalsandmates/{TripDate}` (every served pair in one request, but without a `RouteID` to join a pair back to its route), `/allsailings` (full season dump — too large, not useful per-query), `/sailings/{SchedRouteID}` (requires SchedRouteID lookup chain — use schedule-by-terminal-pair instead), `/vesselaccommodations` (vessel amenities — low query frequency).

---

## Tool Detail

Input, output, and enrichment lists below track the Zod schemas in `src/mcp-server/tools/definitions/`. `?` marks an optional field; everything else is always present. Output and enrichment are separate surfaces — enrichment never appears in a handler's return value.

Every tool declares the same three error reasons unless noted: `api_unavailable` (`ServiceUnavailable`, retryable), `retry_deadline_exceeded` (`Timeout`, retryable, when the 50-second `CALL_BUDGET_MS` budget is spent), and `invalid_access_code` (`ConfigurationError`, not retryable).

### `wsdot_get_mountain_passes`

- **Input:** none
- **Output:** `passes[]` — `mountainPassId?`, `mountainPassName?`, `elevation?`, `temperatureInFahrenheit?`, `weatherCondition?`, `roadCondition?`, `travelAdvisoryActive?`, `restrictionOne?` (`text?`, `travelDirection?`), `restrictionTwo?` (`text?`, `travelDirection?`), `dateUpdated?`, `latitude?`, `longitude?`
- **Enrichment:** `totalCount`, `notice?`
- **Notes:** Upstream `RestrictionOne`/`RestrictionTwo` are `TravelRestriction` objects carrying `TravelRestrictionComment` and `RestrictionType`; both are flattened to `text` and `travelDirection`, and either can be absent. `TemperatureInFahrenheit` is nullable upstream. All passes are returned (small fixed set, 16 rows); no filter parameter.

### `wsdot_search_alerts`

- **Input:** `stateRoute?` (single or multi-route natural forms separated by `,`, `;`, `/`, `&`, `and`, or `or`, e.g. `"I-90"`, `"90"`, `"090"`, `"SR 520"`, `"I-405NB"`, `"I-5 and I-90"`, matched case-, dash-, and space-insensitively on the route number; a route-type prefix is compared only when both sides carry one, alternate `A`/`AR` suffixes stay distinct, and compass/spur/couplet suffixes match the base route), `region?` (`Northwest`, `Olympic`, `Southwest`, `South Central`, `North Central`, `Eastern`; trimmed and case-insensitive, checked in the handler rather than by a `z.enum` so `"northwest"` stays accepted), `eventCategories?` (any exact category, case-insensitive), `startMilepost?`, `endMilepost?` (either alone; start must not exceed end), `offset?`, `limit?` (default 20; a larger value is clamped to 500 with a notice, or rejected under `WSDOT_CLAMP_LIMITS=false`). `stateRoute` and `region` accept at most 200 characters; a blank or whitespace-only string input is treated as omitted.
- **Errors:** the three shared reasons, plus `invalid_region` (a non-blank region outside the set; recovery lists the names) and `invalid_milepost_range` (`startMilepost > endMilepost`), both `ValidationError` and raised before the upstream fetch
- **Routing:** always `GetAlertsAsJson`. Route, region, category, and milepost bounds filter the same feed before paging. Empty filtered results list the statewide categories present in that feed, and multi-route filters report any named route with zero matches in `notice`. `SearchAlertsAsJson` (with `SearchTimeStart`/`SearchTimeEnd`) is available upstream but not used.
- **Output:** `alerts[]` — `alertId?`, `headlineDescription?`, `extendedDescription?`, `eventCategory?`, `eventStatus?`, `priority?`, `region?`, `county?`, `startRoadwayLocation?` (`roadName?`, `direction?`, `milePost?`, `latitude?`, `longitude?`), `endRoadwayLocation?` (same shape), `startTime?`, `endTime?`, `lastUpdatedTime?`
- **Enrichment:** `totalCount`, `nextOffset` (nullable), `hasMore`, `appliedFilters` (`stateRoute?`, `region?`, `eventCategories?`, `startMilepost?`, `endMilepost?`), `notice?` — `appliedFilters` and `notice` also render through an `enrichmentTrailer`
- **Notes:** Milepost filtering matches by extent overlap, so an alert spanning the boundary is returned; alerts reporting no milepost are always included. Descriptions arrive as rich text upstream and are normalized to plain text with links inlined as `link text (url)`. In `content[]` the headline and the extended description each render one line at a time, trimmed and escaped line by line: the headline's first line is the heading, a run of blank lines becomes one paragraph break, and a CRLF, CR, or LF all count as a line break. `structuredContent` keeps the raw text. Rows whose `endTime` has passed remain in the result while WSDOT lists them. The notice counts them on the returned page. Rows are sorted by `alertId` before paging — the feed serves one alert set in more than one row order, so an offset is only reproducible once ordering is imposed.

### `wsdot_get_travel_times`

- **Input:** `route?` (at most 200 characters; accepts single or multi-route designations separated by `,`, `;`, `/`, `&`, `and`, or `or`, with optional route type `I`/`SR`/`US`/`ORE` or route word `Interstate`/`State Route`/`Highway`/`Hwy`/`Route`, optional direction suffix, and Unicode dashes folded; designations match corridors whose start or end road name is that route or whose name writes it with a route type or after `via`, never digits inside another number; other text matches corridor `name`, `description`, and `startPoint`/`endPoint` `description` case- and dash/space-insensitively (`foldCorridorText`), and route-bearing text also matches endpoints in both directions — a pasted corridor name stays narrow on its first number on endpoints only), `offset?`, `limit?` (default 50; a larger value is clamped to 500 with a notice, or rejected under `WSDOT_CLAMP_LIMITS=false`)
- **Output:** `corridors[]` — `travelTimeId?`, `name?`, `description?`, `currentTimeInMinutes?`, `averageTimeInMinutes?`, `delayInMinutes?`, `timeUpdated?`, `distanceInMiles?`, `startPoint?` (`description?`, `roadName?`, `direction?`, `milePost?`, `latitude?`, `longitude?`), `endPoint?` (same shape)
- **Enrichment:** `totalCount`, `nextOffset` (nullable), `hasMore`, `routeFilter?`, `notice?`
- **Notes:** Endpoint `(0, 0)` placeholder coordinates are omitted while keeping other populated endpoint fields. When a prefixed route matches nothing in the feed while that route number exists under another prefix (e.g. `"SR 205"` → `"I-205"`), `notice` names the posted designation and corridor count; multi-route filters also note any unmatched routes. `delayInMinutes` is computed in the handler as current minus average, and is absent when either input is. A reversible express lane closed in the queried direction reports no measurement at all — those figures are omitted rather than reported as zero. Paging is applied after the route filter, so `totalCount` counts matches rather than the whole feed.

### `wsdot_get_toll_rates`

- **Input:** `stateRoute?` (single or multi-route natural forms `"SR 520"`, `"520"`, `"0520"`, `"I-405"`, `"405"`, `"I-405NB"`, `"I-405, SR 520"`, matched via `parseRouteFilter` / `routeFilterMatchesRoad` against each row's posted designation; at most 200 characters), `offset?`, `limit?` (default 50; a larger value is clamped to 500 with a notice, or rejected under `WSDOT_CLAMP_LIMITS=false`)
- **Routing:** `GET TollRates/TollRatesREST.svc/GetTollRatesAsJson` and `GET TollRates/TollRatesREST.svc/GetTollTripRatesAsJson` sent concurrently under one 50-second call deadline. Also refreshes `TrafficApiService`'s 1-hour static toll metadata cache.
- **Output:** `rates[]` — `tripName?`, `stateRoute?`, `travelDirection?`, `startMilepost?`, `endMilepost?`, `tollRateInDollars?`, `inferredPaymentMethod?`, `message?`, `startLocationName?`, `endLocationName?`, `startLatitude?`, `startLongitude?`, `endLatitude?`, `endLongitude?`, `timeUpdated?`
- **Enrichment:** `totalCount`, `nextOffset` (nullable), `hasMore`, `appliedFilters?` (`stateRoute?`; present only when a filter applied), `notice?` — `appliedFilters` and `notice` also render through an `enrichmentTrailer`
- **Notes:** The live feed carries SR 99, SR 167, I-405, SR 509, and SR 520; there are no I-90 rows. `stateRoute` is a bare zero-padded route number with no route type (`"099"`, `"405"`), so `format()` resolves the posted designation — Washington's Interstate numbers are a fixed set and everything else is a state route. The `stateRoute` filter matches that designation rather than the bare value, so `"SR 405"` does not return the I-405 Express Lanes; any route with no tolled facility is noted in `notice`, even when another route in a multi-route filter matches. Dynamic sign `message` (`"$3.35"`, `"FREE"`) is joined by `TripName` from `GetTollTripRatesAsJson` (falling back to `CurrentMessage`). `tollRateInDollars` is omitted when `CurrentToll` is absent/negative or `TimeUpdated` is `.NET DateTime.MinValue`; `$0.00` is kept only when the joined sign reads `"FREE"`, or when `GetTollTripRatesAsJson` is unavailable (in which case a degraded notice warns that `$0.00` may mean no rate is currently posted rather than free travel). WSDOT assigns one `travelDirection` code per facility on SR 99 (`S`), SR 509 (`S`), and SR 520 (`E`). Pass and mail rates apply in both directions on SR 99 and SR 520, so reversed feed endpoints can belong to the same rate pair. SR 509 has directional rates and pairs rows only within the same directed milepost span. Exactly two rows with rates 200 cents apart yield an `inferredPaymentMethod` for each. Inference uses the full matching set before paging.

### `wsdot_get_toll_rate_history`

- **Input:** `fromDate` (required, ≤200 characters, ISO 8601 date or date-time; zoneless values are interpreted in `America/Los_Angeles`, explicit offsets/`Z` converted to Pacific), `stateRoute?` (single or multi-route natural forms, matched against posted designations), `tripName?` (case-insensitive exact match, e.g. `"405tp02898"` from `wsdot_get_toll_rates`)
- **Routing:** `GET TollRates/TollRatesREST.svc/GetTripRatesByDateAsJson?fromDate=...&toDate=...` over a 1-hour window (`fromMs` to `fromMs + 1h`), plus `GetTollRatesAsJson` in parallel on metadata cache miss (1-hour TTL) under the shared 50-second deadline. Both `fromDate` and `toDate` are mandatory upstream and formatted as Pacific wall-clock `MM/DD/YYYY HH:mm:ss` because WSDOT misreads ISO `Z` timestamps as Pacific wall-clock if passed raw.
- **Output:** `rates[]` — `tripName?`, `stateRoute?`, `travelDirection?`, `startLocationName?`, `endLocationName?`, `tollRateInDollars?`, `message?`, `version?`, `setAt?`, `setAtLocal?`
- **Enrichment:** `totalCount`, `versionCount`, `nextFromDate` (nullable Pacific ISO timestamp), `appliedFilters` (`fromDate`, `stateRoute?`, `tripName?`), `notice?` — `notice`, `nextFromDate`, and `appliedFilters` also render through an `enrichmentTrailer`
- **Errors:** the three shared reasons, plus `invalid_date` (`ValidationError`, non-retryable) when `fromDate` is blank, malformed, or not a real calendar date/time
- **Notes:** WSDOT retains roughly 90 days of toll rate history; an empty window whose end lies past 90 days sets `nextFromDate: null` with a retention notice so callers do not read silence as unchanged rates. During the Pacific DST fall-back hour (01:00–01:59), adding 1 elapsed hour lands on the same wall-clock timestamp, so the service widens the upstream window to 2 elapsed hours to avoid a zero-width query. Observations sort chronologically ascending (`setAt`, `version`, `tripName`) with both UTC (`setAt`) and Pacific (`setAtLocal`) timestamps. Unlike `GetTollRatesAsJson` (cents), upstream `Toll` arrives in dollars; negative/MinValue values are omitted and `0` is kept only when `Message` trims to `"FREE"`. `nextFromDate` advances to `max(latestSetAtMs, fromMs) + 1s` (or `windowEndMs` on an empty in-retention window) and returns `null` once the window reaches the present, falls outside 90-day retention with no data, or when `stateRoute` matches no tolled route. If cached metadata cannot be read, rows still return without route/location labels and a notice discloses it — unless `stateRoute` filtering was requested, which requires metadata and propagates the failure.

### `wsdot_get_border_waits`

- **Input:** none
- **Output:** `crossings[]` — `crossingName?`, `waitTimeInMinutes?`, `updateTime?`, `location?` (`description?`, `roadName?`, `direction?`, `milePost?`, `latitude?`, `longitude?`)
- **Enrichment:** `totalCount`, `notice?`
- **Notes:** Northbound WA→Canada traffic only (not US-bound southbound). Eleven crossings across four routes — I-5 (Peace Arch), SR 543 (Pacific Highway), SR 539 (Lynden), SR 9 (Sumas) — each with a general-purpose and a Nexus lane, SR 539 additionally with a truck lane, and SR 543 additionally with truck and FAST truck lanes. `crossingName` is a route code (`"I5"`, `"SR543Trucks"`); the readable name is `location.description`. A crossing reporting no current data is still returned: WSDOT emits a `-1` sentinel, which is dropped, so only `waitTimeInMinutes` goes absent. WSDOT currently sends `0` as a placeholder `MilePost` on every border crossing, which is omitted during normalization (non-zero mileposts are preserved). Some crossings carry no `location` object at all.

### `wsdot_search_cameras`

- **Input:** `stateRoute?` (single or multi-route natural forms, normalized via `parseRouteFilter` — alternate `A`/`AR` suffixes stay distinct so `"US 97"` excludes `US 97A`, while WSDOT spur/couplet codes and compass direction suffixes match the base route), `region?` (`NW`, `SW`, `OL`, `ER`, `SC`, `NC`, `WA` for airport and ferry cameras, and `OS` when available; trimmed and case-insensitive, checked in the handler), `startMilepost?`, `endMilepost?` (either alone; start must not exceed end; a bound matches the feed's `milePost` or the milepost written in the title, `titleMilePost`), `titleContains?` (case- and dash-folded strict token match over the title: every whitespace-separated word must appear), `offset?`, `limit?` (default 50; a larger value is clamped to 500 with a notice, or rejected under `WSDOT_CLAMP_LIMITS=false`). `stateRoute`, `region`, and `titleContains` accept at most 200 characters; a blank or whitespace-only string input is treated as omitted.
- **Routing:** always `GetCamerasAsJson`; `stateRoute`, `region`, and the milepost bounds filter the fetched set in the service — the bounds against `milePost` or `titleMilePost`, excluding the `Airports` group whenever a bound is supplied — `titleContains` in the handler, and the combined set is paged in the tool handler so `structuredContent` and `content[]` carry the identical page. Wrong-route-type suggestions (`findWrongTypeRoutes`) check the unfiltered whole feed before region, milepost, or title filters can hide cameras.
- **Output:** `cameras[]` — `cameraId?`, `title?`, `description?`, `imageUrl?`, `imageWidth?`, `imageHeight?`, `owner?`, `ownerUrl?`, `roadName?`, `direction?`, `milePost?`, `titleMilePost?`, `region?`, `latitude?`, `longitude?`
- **Enrichment:** `totalCount`, `nextOffset` (nullable), `hasMore`, `appliedFilters` (`stateRoute?`, `region?`, `startMilepost?`, `endMilepost?`, `titleContains?`), `notice?` — `appliedFilters` also renders through an `enrichmentTrailer`
- **Errors:** the three shared reasons, plus `invalid_region` (recovery lists the codes) and `invalid_milepost_range`, both `ValidationError`
- **Title match:** `titleContains` folds Unicode dashes to ASCII `-` and reads the title as WSDOT wrote it, not a landmark — `"Snoqualmie"` returns Snoqualmie Summit and East Snoqualmie Summit, not Hyak in the same milepost window — and a camera with no title never matches. It covers the title only: `description` is null on nearly every camera, so matching it would add almost nothing.
- **Notes:** Image URLs mostly point to WSDOT-hosted JPEGs; the server surfaces URLs only and never proxies bytes. Each image belongs to the owner its camera lists (`owner`, `ownerUrl`), WSDOT when none is listed, and the tool description and the page notice say so. `content[]` renders `**Owner:**` after `**Image:**`, linked when the camera has an `ownerUrl` and as `**Owner URL:**` when it has only the URL; `owner` and `ownerUrl` are the feed's values, except that the pair is dropped when the URL is on `service.govdelivery.com`: the Hood Canal Bridge cameras (9432 and 1175) list an e-mail sign-up prompt as their owner, which is not one. `milePost` and `titleMilePost` can differ by miles, and `Location` shows the title's as `(title MP x)`. Airport records omit WSDOT's list position from `milePost`. A requested region absent from the complete feed gets a specific empty-result notice, even when other filters are active; wrong-route-type prefixes (e.g. `"SR 101"` → `"US 101"`) and unmatched routes in multi-route filters also surface in `notice`. Rows are sorted by `cameraId` before paging, for the same reproducibility reason as alerts.

### `wsdot_get_ferry_terminals`

- **Input:** none
- **Output:** `terminals[]` — `terminalId?`, `terminalName?`, `terminalAbbrev?`, `latitude?`, `longitude?`
- **Enrichment:** `totalCount`, `notice?`
- **Notes:** The reference step before schedule, fare, space, or vessel history lookups — agents need `terminalId`. Small, stable set (20 terminals). Uses `GET Terminals/rest/terminallocations`, which returns the same IDs, names, and abbreviations as `terminalbasics` in the same order, plus coordinates on every record; the address, directions, and map-link fields it also carries are not mapped.

### `wsdot_get_ferry_routes`

- **Input:** `tripDate?` (routes, schedule, and fares share the same date pattern). Blank selects the current Pacific date. Otherwise the first ten trimmed characters must form `YYYY-MM-DD`. An invalid shape yields `invalid_arguments`, and an impossible calendar date yields `invalid_date` before any request to WSF.
- **Output:** `routes[]` — `routeId?`, `routeAbbrev?`, `description?`, `crossingTimeInMinutes?`, `takesReservations?`, `terminalPairs?[]` (`departingTerminalId`, `departingTerminalName?`, `arrivingTerminalId`, `arrivingTerminalName?`)
- **Enrichment:** `tripDate`, `totalCount`, `notice?`
- **Errors:** the three shared reasons, plus `invalid_date` (`ValidationError`, non-retryable) for an impossible calendar date or a date WSF rejects as outside its published window. An upstream rejection includes WSF's range in the message.
- **Notes:** Uses `GET Schedule/rest/routedetails/{TripDate}` (while error-path `hasRoutes` stays on lightweight `Schedule/rest/routes/{TripDate}`), then `GET Schedule/rest/terminalsandmatesbyroute/{TripDate}/{RouteID}` once per route (at most five in flight) for `terminalPairs`, all under one 50-second call deadline that the routes request, the `cacheflushdate` check, and every pair lookup share — the directed pairs the route serves that date, which are exactly the pairs `wsdot_get_ferry_schedule` accepts; their union across routes is WSF's `terminalsandmates/{TripDate}` set. `crossingTimeInMinutes` parses WSF's numeric `CrossingTime` string and is absent on multi-stop San Juan Islands (Route 9), where crossing time varies by island pair; `takesReservations` maps `ReservationFlag`; `PassengerOnlyFlag` is intentionally omitted because WSF marks vehicle Route 8 `true`. A route serving no pairs carries `[]`; `terminalPairs` is absent only on a route with no `routeId` to look up with, and a pair missing either terminal ID is dropped. Pair lookups are cached per trip date and dropped when `Schedule/rest/cacheflushdate` changes, so a repeat call costs the routes request plus the flush check. Any failed lookup fails the whole call through the shared reasons — a list with one route's pairs missing would read as that route serving none. An in-window date with no sailings loaded (a season WSF has registered but not yet populated) returns `[]` with a notice that does not suggest retrying. `routeId` matches `impactedRouteIds` from `wsdot_get_ferry_alerts`, so this tool resolves alert route IDs to readable names; some seasonal, interisland, or Sidney B.C. route IDs will not appear for a given date.

### `wsdot_get_ferry_schedule`

- **Input:** `departingTerminalId`, `arrivingTerminalId` (both positive integers — WSF IDs run 1–22 — so a zero, negative, or fractional ID is an argument rejection that never reaches the upstream), `tripDate?` (defaults to today), `remainingOnly?` (default false)
- **Routing:** `GET Schedule/rest/scheduletoday/{DepartingTerminalID}/{ArrivingTerminalID}/{OnlyRemainingTimes}` for today, `GET Schedule/rest/schedule/{TripDate}/{DepartingTerminalID}/{ArrivingTerminalID}` for another date. A `remainingOnly` call for today made before 03:00 Pacific also reads the previous service day through the dated endpoint, in parallel with `scheduletoday`. When the schedule carries `AllRoutes`, the service also reads `Schedule/rest/timeadj` (cached against `Schedule/rest/cacheflushdate`) under the same 50-second deadline to populate `cancelledSailings`.
- **Output:** `departingTerminalName?`, `arrivingTerminalName?`, `routeIds?[]`, `annotations?[]`, `sailingNotes?`, `sailings[]` (`departureTime?`, `departureTimeLocal?`, `arrivalTime?`, `arrivalTimeLocal?`, `serviceDate`, `vesselName?`, `vesselId?`, `loadingRule?`, `vesselHandicapAccessible?`, `annotationIndexes?[]`), `cancelledSailings?[]` (`departureTime`, `departureTimeLocal`, `serviceDate`, `vesselName?`, `vesselId?`, `tidal?`)
- **Enrichment:** `tripDate`, `remainingOnly` (the effective value — `false` for any date other than today, whatever was requested), `totalSailings` (the previous service day's sailings included), `notice?`
- **Errors:** the three shared reasons, plus `invalid_terminal_pair` and `invalid_date` (both `ValidationError`; `invalid_date` non-retryable)
- **Notes:** Sailing timestamps are ISO 8601 UTC while `tripDate` is the Pacific service day, so an evening sailing carries the following UTC calendar date and will not match `tripDate`. Each time has a sibling (`departureTimeLocal`, `arrivalTimeLocal`) holding the same instant at the same precision in Pacific time with its UTC offset, computed from the zone's DST rules and absent when the time is absent or not an ISO 8601 instant; `content[]` renders `<local> (<UTC>)`, local first, so the clock time a caller quotes leads. `serviceDate` is the Pacific service day whose schedule lists the sailing — `tripDate`, except for the carried-over sailings below. `arrivalTime` is populated on some routes and absent on others. `routeIds` deduplicates upstream `AllRoutes` so callers can pass a `routeId` straight to `wsdot_get_ferry_alerts`.
- **Scheduled cancellations:** Neither schedule endpoint carries an `IsCancelled` flag on `sailings[]` — WSF drops a cancelled sailing from `Times` instead. The service joins `AdjType === 2` rows from `Schedule/rest/timeadj` (matching `DepArrIndicator === 1` and `TerminalID === departingTerminalId`, plus same-`JourneyID` later-stop verification on multi-stop Route 9, placing WSF's 1900-01-01 `-08:00` `TimeToAdj` wall-clock sentinel onto the Pacific service date, and skipping departures still present in `sailings[]`) into `cancelledSailings`. Retimed runs appear in `cancelledSailings` under their original departure time beside their replacement in `sailings`; `remainingOnly` filters `cancelledSailings` to future departures too, including post-midnight carryover. If `timeadj` or `cacheflushdate` fails (other than cancellation or `invalid_access_code`), the schedule still returns with `cancelledSailings` omitted and a notice pointing to `wsdot_get_ferry_alerts` (which callers should still check for causes and unscheduled disruptions).
- **Sailing detail:** mapped from the payload the schedule request already returns — no extra request. `vesselId` is the ID `wsdot_get_vessel_locations` reports. `loadingRule` is undocumented by WSF; the description states what was observed (3 on nearly every sailing, 1 only on sailings whose annotation restricts vehicles) rather than asserting a code mapping. `Annotations` (per pair) and `SailingNotes` (per pair, set on very few) arrive as HTML and are rendered to plain text with the alert-bulletin normalizer. A blank annotation is dropped and every sailing's `annotationIndexes` is remapped onto the entries kept, so each index resolves; `format()` prints each sailing's notes, resolved to text, under it. `VesselPositionNum` (undocumented) and `AnnotationsIVR` (a plain-text twin of `Annotations` that drops link destinations) are not mapped.
- **Error mapping:** the service classifies WSF's `TripDate … is not valid` rejection (a date before WSF's Pacific service day or past its posted schedule) as `invalid_date` whatever the status, and an unregistered access code as `invalid_access_code`; `tripLookupFailure` (`tools/ferry-trip-rejection.ts`, shared with `wsdot_get_ferry_fares`) passes both through. The date message names what WSF has none of — "a schedule" or "fares" — by tool. Every other rejection — a 200 with a `{"Message"}` body or a real 4xx — means no schedule for the pair on that date: when `routes/{TripDate}` is `[]` (an in-window date whose season has no sailings loaded, where WSF rejects every pair in the same words) it is `invalid_date`, and otherwise `invalid_terminal_pair`, whose recovery hint points at `terminalPairs` on `wsdot_get_ferry_routes` for the same date. That routes check runs only on a call that is already failing.
- **Deadline:** the schedule read, the previous service day's read, the `timeadj` / `cacheflushdate` lookup, and the routes check a rejection chains all share one 50-second budget (`CALL_BUDGET_MS`), enforced across all 15 tools via `src/services/wsdot-http.ts`.
- **Post-midnight carryover:** a WSF service day runs past midnight, so between midnight and 03:00 Pacific a `remainingOnly` call for today leads with the previous service day's sailings that depart after now, each carrying that day's `serviceDate`, then today's. Notes cited by a carried sailing join `annotations` where their text is not already there (deduplicated by text), with the sailing's `annotationIndexes` remapped onto them. The read is best-effort and its failure map is fixed: a WSF rejection of the date or pair (`invalid_date`, a 200 with a `{"Message"}` body, a 400 that is not about the access code) means nothing to carry, with no notice; any other failure — 404, 429, 401, 5xx, an HTML body, a network error, a timeout — returns today's list with a notice naming the previous day as unread; the caller's cancellation, or a failure of the `scheduletoday` read, fails the call.

### `wsdot_get_ferry_fares`

- **Input:** `departingTerminalId`, `arrivingTerminalId` (positive integers), `tripDate?` (defaults to today), `roundTrip?` (default false)
- **Routing:** `GET Fares/rest/farelineitems/{TripDate}/{DepartingTerminalID}/{ArrivingTerminalID}/{RoundTrip}` and `GET Fares/rest/terminalcombo/{TripDate}/{DepartingTerminalID}/{ArrivingTerminalID}`, sent concurrently under one 50-second call deadline that the routes check a rejection chains shares.
- **Output:** `departingTerminalName?`, `arrivingTerminalName?`, `collectionDescription?`, `fares[]` (`fareLineItemId?`, `description?`, `category?`, `amountInDollars?`, `directionIndependent?`)
- **Enrichment:** `tripDate`, `roundTrip`, `totalCount`, `notice?`
- **Errors:** the three shared reasons, plus `invalid_terminal_pair` and `invalid_date` (both `ValidationError`; `invalid_date` non-retryable), mapped by the same `tripLookupFailure` the schedule tool uses
- **Notes:** `amountInDollars` is WSF's figure passed through. WSF collects most fares in one direction only, so a line reads `0` on a leg whose departing terminal does not collect it; `collectionDescription` (WSF's `CollectionDescription`, from the terminal combo) says which terminal collects which fares, and leads `content[]` as `**Fare collection:**`, with `not reported` when absent. A `0` also appears where the fare itself is free, as with some youth fares. `directionIndependent` marks a line WSF prices the same either way, such as a multi-ride card, which keeps its amount on a leg whose departing terminal collects nothing. With `roundTrip`, each amount is WSF's total for a round trip starting at the departing terminal: twice the one-way fare where both terminals collect it, the one-way fare where the return leg collects nothing, and the whole round-trip charge on a leg out of a terminal that collects nothing. Line items are in WSF's order, which groups them by category, and `format()` opens a heading for each run. `FareLineItem` arrives as HTML in places and is rendered to plain text with the alert-bulletin normalizer.
- **Combo failure:** the line items decide the call. A failure of the terminal-combo request on a call whose line items arrived degrades: the fares return without the terminal names or collection statement, `**Fare collection:**` reads `not reported`, and the notice says the statement could not be read and that a `0` means the departing terminal does not collect that fare. An access-code rejection, a caller cancellation, or an unclassified error on the combo request fails the call instead. An empty fare list also returns a notice pointing at `terminalPairs` on `wsdot_get_ferry_routes` for the date.

### `wsdot_get_vessel_locations`

- **Input:** none
- **Output:** `vessels[]` — `vesselId?`, `vesselName?`, `inService?`, `atDock?`, `departingTerminalId?`, `departingTerminalName?`, `arrivingTerminalId?`, `arrivingTerminalName?`, `latitude?`, `longitude?`, `speed?`, `heading?`, `leftDock?`, `leftDockLocal?`, `eta?`, `etaLocal?`, `scheduledDeparture?`, `scheduledDepartureLocal?`, `opRouteAbbrev` (array, always present and sometimes empty), `timestamp?`, `timestampLocal?`
- **Enrichment:** `totalCount`, `notice?`
- **Notes:** Returns all WSF vessels (all 21 vessels in the fleet, including vessels currently out of service). The richest real-time endpoint — AIS position data plus schedule linkage. `atDock: true` means the vessel is in port; `eta` is model-predicted. Each time stays in UTC beside a Pacific-offset `…Local` sibling on the same terms as the schedule's. Many fields are absent for a vessel not currently operating, and a vessel between assignments reports an empty `opRouteAbbrev`. `opRouteAbbrev` carries vessel-side codes that differ from `wsdot_get_ferry_routes` `routeAbbrev` on some routes (e.g. `"pt-cou"` vs `"pt-key"`, and Triangle Route vessels report `"f-v-s"` while routes split into `"f-s"`, `"f-v-s"`, and `"s-v"`), so callers should match vessels to routes using `departingTerminalId` and `arrivingTerminalId`. `timestamp` is the AIS freshness indicator and is rendered so data age is visible — positions may lag 30–60 seconds. Coordinates are rendered at full upstream precision; rounding in `format()` would give `content[]` and `structuredContent` clients different positions.

### `wsdot_get_vessel_history`

- **Input:** `vesselName` (non-blank, ≤200 characters; case-insensitive, multi-word names like `"Walla Walla"` handled automatically), `dateStart`, `dateEnd` (`YYYY-MM-DD` or ISO timestamp prefix; inclusive range, `dateStart <= dateEnd`, max 31 inclusive days), `departingTerminalId?`, `arrivingTerminalId?` (positive integers from `wsdot_get_ferry_terminals`), `offset?`, `limit?` (default 50; a larger value is clamped to 500 with a notice, or rejected under `WSDOT_CLAMP_LIMITS=false`)
- **Routing:** `GET Vessels/rest/vesselhistory/{VesselName}/{DateStart}/{DateEnd}` with internal whitespace stripped from `vesselName` before `encodeURIComponent` (`"Walla Walla"` → `"WallaWalla"`, because WSF returns `[]` for `%20` and HTTP 404 for `+`). Terminal filters are applied locally after normalization, and results are sorted chronologically (`scheduledDepart`, then `actualDepart`) before paging.
- **Output:** `sailings[]` — `vessel?`, `departing?`, `arriving?`, `scheduledDepart?`, `scheduledDepartLocal?`, `actualDepart?`, `actualDepartLocal?`, `estArrival?`, `estArrivalLocal?`
- **Enrichment:** `totalCount`, `nextOffset` (nullable), `hasMore`, `vesselFilter`, `dateStart`, `dateEnd`, `departingTerminalFilter?`, `arrivingTerminalFilter?`, `notice?` — `vesselFilter` and `notice` also render through an `enrichmentTrailer`
- **Errors:** the three shared reasons, plus `invalid_date` (nonexistent calendar date), `invalid_date_range` (`dateStart > dateEnd` or span > 31 inclusive days), and `invalid_terminal_id` (unrecognized WSF terminal ID), all `ValidationError` and non-retryable
- **Notes:** WSF vessel history reports short/legacy terminal labels (`"Colman"`, `"Keystone"`, `"Pt. Defiance"`, and stripped `" Island"`). A static 20-terminal lookup map (`VESSEL_HISTORY_TERMINAL_NAMES`, covering all 19 active terminals plus suspended international terminal Sidney B.C. 19) translates `departingTerminalId` and `arrivingTerminalId` to those labels without an extra upstream call. Upstream `VesselId` (an internal history record key differing from fleet `vesselId` in `vessellocations` and schedules) and `Date` (which duplicates `ScheduledDepart`) are intentionally omitted. All three timestamps carry UTC and Pacific `…Local` siblings.

### `wsdot_get_terminal_space`

- **Input:** `departingTerminalId?` (positive integer; an ID the feed does not report returns an empty page with a notice), `offset?`, `limit?` (default 5; a larger value is clamped to 20 with a notice, or rejected under `WSDOT_CLAMP_LIMITS=false`)
- **Output:** `terminals[]` — `terminalId?`, `terminalName?`, `isNoFareCollected?`, `noFareCollectedMessage?`, `departingSpaces[]` (`departure?`, `departureLocal?`, `isCancelled?`, `vesselName?`, `arrivingTerminalIds?`, `itineraryLabel?`, `displayDriveUpSpace?`, `displayReservableSpace?`, `driveUpSpaceCount?`, `reservableSpaceCount?`, `maxSpaceCount?`, `driveUpSpaceHexColor?`)
- **Enrichment:** `totalCount`, `nextOffset` (nullable), `hasMore`, `terminalFilter?`, `notice?`
- **Coverage:** WSF publishes space for select terminals only (12 of 20 on 2026-11-12), and at times for none. Both gaps return an empty success whose notice says which: an empty feed says vehicle space cannot be confirmed for any terminal, and a terminal ID the feed does not report names the terminals it does, since a valid ID can be absent from it. Either way `wsdot_get_ferry_schedule` and `wsdot_get_ferry_alerts` still show the sailings and disruptions. A terminal ID the feed does not report is not an error.
- **Notes:** The "will I make the ferry?" tool. `driveUpSpaceCount` is the key field, floored at zero — an oversubscribed sailing reports a negative count upstream. At a terminal with `isNoFareCollected: true` this count is an estimate based on reservations. The terminal's normalized WSF message precedes its sailing rows. Destinations come from the upstream `ArrivalTerminalIDs` (surfaced as `arrivingTerminalIds`), not from the sibling `TerminalName`/`TerminalID`, which on multi-stop San Juan itineraries are an itinerary string and the *departing* terminal. The paging unit is the terminal, not the sailing: `offset`/`limit` select whole terminals and `totalCount` counts terminals, so page size varies with how many departures each carries. A display flag and the count it describes are independently optional — nothing guarantees a cleared flag arrives with a null count — so `format()` renders each on its own terms.

### `wsdot_get_ferry_alerts`

- **Input:** `routeId?` (positive integer from `wsdot_get_ferry_schedule` `routeIds` or `wsdot_get_ferry_routes` `routeId`)
- **Output:** `alerts[]` — `alertId?`, `alertTitle?`, `alertDescription?`, `bulletinText?`, `alertType?`, `affectsAllRoutes?`, `impactedRouteIds` (array, always present and sometimes empty), `publishDate?`, `publishDateLocal?`
- **Enrichment:** `totalCount`, `routeFilter?`, `notice?`
- **Notes:** Uses `GET Schedule/rest/alerts`. When `routeId` is supplied, keeps alerts whose `impactedRouteIds` includes `routeId`, plus fleet-wide (`affectsAllRoutes: true`) and unscoped (`impactedRouteIds.length === 0`) alerts, and emits a notice reporting matched vs. total active counts (distinguishing direct route matches from fleet-wide/unscoped-only matches). `publishDate` stays UTC beside a Pacific-offset `publishDateLocal`. `alertDescription` is the one-line summary shown on the route pages and falls back to the title when upstream publishes no summary; `bulletinText` is the full body, normalized from HTML with links inlined as `link text (url)`, and carries detail — a replacement sailing, for one — that appears nowhere else. `impactedRouteIds` are integers matching `routeId` from `wsdot_get_ferry_routes`. An empty `impactedRouteIds` is ambiguous on its own, so `affectsAllRoutes` disambiguates: while it is true, empty means every route rather than none.

---

## Workflow Analysis

### "Is Snoqualmie Pass open right now?"
1. `wsdot_get_mountain_passes` — returns all passes; agent filters for Snoqualmie Pass by name

### "When's the next ferry from Bainbridge to Seattle?"
1. `wsdot_get_ferry_terminals` — resolve "Bainbridge Island" → terminalId (or cache; it's ID 3)
2. `wsdot_get_ferry_schedule` (departingTerminalId=3, arrivingTerminalId=7, remainingOnly=true) — today's remaining times; between midnight and 03:00 Pacific the list leads with the previous service day's sailings still to depart, each marked with its `serviceDate`

Or in a single step for known IDs:
1. `wsdot_get_ferry_schedule` directly if agent already has terminal IDs

### "Which crossings run from Anacortes on Saturday?"
1. `wsdot_get_ferry_routes` (tripDate=Saturday) — the Anacortes / San Juan route's `terminalPairs` list every departing → arriving pair with service that day
2. `wsdot_get_ferry_schedule` for the chosen pair — each sailing's annotations say whether it takes vehicles

### "What does the ferry cost?"
1. `wsdot_get_ferry_fares` (departingTerminalId, arrivingTerminalId) — read `collectionDescription` before taking a `0` as free; for a fare the departing terminal doesn't collect, query the reverse direction

### "Will I make the 3pm Bainbridge sailing?"
1. `wsdot_get_terminal_space` — check `driveUpSpaceCount` for the 3pm departure from terminal 3; if terminal 3 is absent from the feed, space is unconfirmed

### "Any incidents on I-5 near Seattle?"
1. `wsdot_search_alerts` (stateRoute="005", region="Northwest")

### "What's the toll on SR 520 right now?"
1. `wsdot_get_toll_rates` (stateRoute="SR 520") — the SR 520 rows on one page

### "How long is the I-5 commute from Northgate to downtown?"
1. `wsdot_get_travel_times` (route="I-5") — filter for corridor matching Northgate → downtown

### "Border wait time at Peace Arch?"
1. `wsdot_get_border_waits` — filter result to Peace Arch crossing

### "Where is the Yakima now?" (vessel tracking)
1. `wsdot_get_vessel_locations` — filter by vesselName

---

## Design Decisions

**1. Unified `wsdot_` prefix, not split `wsdot_traffic_` / `wsdot_ferry_`.**
A five-segment name (`wsdot_traffic_get_toll_rates`) adds noise without disambiguation value — the noun already makes the domain clear. Agents scan the full list; a unified prefix groups the server's tools naturally. The two API surfaces are an implementation detail.

**2. Mountain passes: return all, no filtering.**
Sixteen passes total. An agent asking "are any passes closed?" benefits from the full set; an agent asking about Snoqualmie specifically filters client-side. No filter parameter reduces surface area with no loss of functionality.

**3. Travel times: return all with optional client-side text filter.**
WSDOT's `GetTravelTimesAsJson` returns all corridors in one call. There's no server-side filter. A `route?` convenience parameter (e.g., `"I-5"`) lets the LLM narrow by corridor name without multiple round-trips. The feed carries ~163 corridors, so the tool also pages.

A filter that is wholly one or more route designations (optional route type or route word, digits, optional direction suffix, separated by `,`, `;`, `/`, `&`, `and`, or `or`, with Unicode dashes folded) is matched as routes, not as a substring: it matches corridors whose start or end road name is that route, or whose name writes it with a route type or after `via`. A substring match made `"5"` return the I-405, SR 522, and I-205 corridors, and `"2"` returned 41 unrelated corridors although no US 2 corridor exists. Bare `a`-suffixed labels (`"1A"`–`"6A"`) and other text stay text searches over corridor names, descriptions, and endpoint descriptions (with Unicode dashes and spaces around hyphens folded); a pasted corridor name matches its first number on endpoints only so it does not widen across every route written in the name, while other route-bearing text matches written routes and endpoints in both directions. Wrong route-type prefixes (e.g. `"SR 205"` → `"I-205"`) surface in `notice`.

**4. `wsdot_get_ferry_terminals` as explicit reference step, not hidden lookup.**
Terminal IDs are opaque integers that agents won't know. Rather than silently resolving names to IDs inside other tools (which would require name-matching heuristics and double API calls), expose a cheap reference lookup. The terminal list is small (20) and mostly static. Agents that call schedule tools repeatedly can carry terminal IDs from a single prior `get_ferry_terminals` call.

**5. `wsdot_get_ferry_schedule` unified under one tool, not split by today/future.**
The `scheduletoday` and `schedule` endpoints return the same logical data for different date-access patterns. Exposing both as one tool with `tripDate` and `remainingOnly` parameters avoids asking the agent to know which endpoint to use. The routing logic lives in the handler.

**6. Traffic flow sensor data excluded.**
The `GetTrafficFlowsAsJson` endpoint returns per-sensor readings (speed, volume, occupancy) across thousands of detectors identified by numeric `FlowDataID`. No WA traveler asks "what's the speed at detector 1234?" — they ask about corridors. The travel times endpoint already answers "how congested is I-5?" from the agent's perspective. Traffic flow data is sensor infrastructure, not traveler information.

**7. Fares are a tool: `wsdot_get_ferry_fares` returns WSF's line items as given.**
Fares vary by terminal pair, direction, vehicle length, rider category, and date, and WSF revises them, so an answer cannot come from general knowledge; and because WSF collects most fares at one terminal only, a bare `0` reads as free travel. The tool reads the line items and the pair's terminal combo together and leads with WSF's own `collectionDescription`, so the amount arrives with the statement of where it is charged. Amounts pass through unchanged: no basket totals, no per-category rollup, no synthetic fare. The line items decide the call; losing the combo only costs the collection statement and the terminal names, so that failure degrades with a notice instead of failing the call.

**8. Camera images: URLs only.**
Camera images belong to the owner each camera lists in the feed (a city, a county, an airport operator), WSDOT when none is listed. Proxying them would raise licensing questions and add latency. The image URL is the right surface — the agent or human can follow the link — and `owner` / `ownerUrl` credit the owner beside it.

**9. No geographic radius queries for cameras or alerts.**
The upstream API doesn't support lat/lng queries. Cameras and alerts are filtered by state route + milepost range or by WSDOT region. Geographic radius queries would require fetching all data and filtering client-side — feasible but adds complexity for a use case better served by "show me cameras on SR 90 between milepost 20 and 40".

**10. `wsdot_get_border_waits` returns all crossings.**
Eleven northbound WA→Canada border crossing lanes (not US-bound southbound). No filter needed — return all and let the agent find the one the user asked about. WSDOT's placeholder `MilePost: 0` is omitted during normalization so callers do not feed MP 0 into I-5 camera or alert queries.

**11. Resources dropped from the surface.**
Each of the three sketched resources duplicated a tool over a live feed, where the injectable-context case for a resource doesn't hold. See [Resources](#resources).

**12. `format()` parity covers every value, not every field.**
Rendering a field only when its value is populated leaves `content[]` silent about `false`, `[]`, and the populated half of a one-sided pair, all of which `structuredContent` still carries. Clients read one surface or the other, so a value-conditional render makes them disagree. The linter checks that each field appears somewhere; it cannot check that each *value* does, which is why the rule is written down here. A blank string is a fourth case, settled at the service boundary instead of in `format()`: `""` carries nothing beyond absence (WSDOT says "no current information" in prose where it means it), so the services drop it — whitespace-only and markup-only values with it — rather than every `format()` growing a branch to render it. It is the same rule the tools apply to a blank optional filter input.

**13. Bounded in-memory caches for static public metadata.**
`wsdot_get_ferry_routes` needs one `terminalsandmatesbyroute` request per route (about ten), and `wsdot_get_ferry_schedule` reads `Schedule/rest/timeadj` for scheduled cancellations, so `FerryApiService` caches both in memory keyed to WSF's `Schedule/rest/cacheflushdate` stamp (every call checks that stamp and a new stamp empties the cache; concurrent pre-flush fetches never overwrite a newer stamp). `TrafficApiService` similarly caches static `TripName` → route/direction/endpoint metadata from `GetTollRatesAsJson` for 1 hour (`TOLL_METADATA_TTL_MS`) to enrich `wsdot_get_toll_rate_history` without an extra call on repeat windows. All three hold public upstream data identical for every caller, so they live in process memory rather than tenant-scoped `ctx.state`, and in-flight promises are never shared so one caller's abort or deadline never poisons another.

**14. Trip dates are judged by WSF's rejection, not a `validdaterange` pre-check.**
WSF answers a date outside its window with a message stating the range it accepts, measured from its own Pacific service day, so the service classifies that message as `invalid_date` instead of fetching `validdaterange` before every call. A window check would also miss the other case: an in-window date whose season has no sailings loaded, which WSF answers on the schedule endpoint with the same words it uses for a pair that never runs. The schedule tool separates those two by asking `routes/{TripDate}`, only on a call that is already failing.

**15. Output size is the caller's `limit`; an over-maximum `limit` is clamped, not rejected.**
Response size is the caller's to set through `limit`; an oversized reply is the client's to handle. A byte budget that ends pages early breaks that: the page stops matching `limit`, continuation stops being `offset + limit`, and walking all 1,633 cameras takes about 19 calls instead of 4 at `limit: 500`. So a page ends only at `limit` or at the end of the set, and `nextOffset`, `hasMore`, and `totalCount` keep their meaning. A `limit` above a tool's maximum returns the maximum with a notice, since the caller's intent is unambiguous and an error serves it worse. Clamping loosens what a call may send without changing what a previously valid call returns, so it ships on, with `WSDOT_CLAMP_LIMITS=false` to restore rejection, a log line per clamp, and the `wsdot.limit.clamps` counter.

**16. A post-midnight `remainingOnly` query leads with the previous service day, up to 03:00 Pacific.**
WSF's `scheduletoday` follows the Pacific calendar date from midnight, but the previous service day's last boats run past it, so at 00:40 a "next ferry" query would skip a 01:35 sailing. Before 03:00 the tool also reads the previous day's dated schedule and leads with its sailings still to depart. WSF drops the previous day from its dated window at 03:00, after which asking for it is rejected, so the cutoff bounds the extra request rather than correctness: the latest past-midnight departure in the Fall 2026 and Winter 2027 schedules is 02:10 (Seattle → Bainbridge on weekend and holiday service days), and the earliest morning one is 04:05. The extra read is best-effort — its failure costs a notice, not the call — because today's list is a valid answer without it.

**17. Shared HTTP boundary (`wsdot-http.ts`) with a 50-second call budget across all 15 tools.**
Every Traffic and Ferry upstream read routes through `fetchUpstreamJson` under one 50-second wall-clock budget (`CALL_BUDGET_MS`, 15-second per-attempt timeout `UPSTREAM_TIMEOUT_MS`), kept below the 60-second default MCP client timeout so slow upstream calls fail as classified `Timeout` (`retry_deadline_exceeded`). The fetch and `response.text()` read share one abort/timeout boundary, credentials are scrubbed before any error text or log field is constructed, transient body/parse failures retry within the remaining budget, and deterministic root-shape mismatches or non-auth 4xx responses fail fast.

**18. Scheduled ferry cancellations joined from `Schedule/rest/timeadj` into `cancelledSailings`.**
Neither WSF schedule endpoint carries `IsCancelled` on `sailings[]`; WSF removes cancelled runs from `Times`. `getSchedule` joins `AdjType === 2` entries from `Schedule/rest/timeadj` (cached against `cacheflushdate`, fixed `-08:00` extraction for WSF's 1900-01-01 `TimeToAdj` sentinel, `JourneyID` stop-order check on Route 9, and skipping departures still present in `sailings[]`) into `cancelledSailings`. Retimed runs surface under their original departure time beside their replacement in `sailings`, and a `timeadj` failure degrades cleanly with a notice rather than failing the schedule call.

**19. Companion toll sign messages and 1-hour toll rate history.**
`wsdot_get_toll_rates` reads `GetTollTripRatesAsJson` in parallel so `$0.00` is kept only when the dynamic sign reads `"FREE"` (or with a degraded notice when sign messages cannot be read), instead of misreporting unposted or never-priced trips as free. `wsdot_get_toll_rate_history` wraps `GetTripRatesByDateAsJson` in 1-hour windows with mandatory Pacific `MM/DD/YYYY HH:mm:ss` `fromDate`/`toDate` params (avoiding WSDOT's misinterpretation of ISO `Z` timestamps as Pacific wall-clock), enriches from cached `GetTollRatesAsJson` metadata, and surfaces `nextFromDate` alongside WSDOT's ~90-day retention boundary.

**20. Historical vessel sailings via `wsdot_get_vessel_history`.**
Wraps `Vessels/rest/vesselhistory/{VesselName}/{DateStart}/{DateEnd}` with a 31-inclusive-day cap, strips internal spaces from multi-word vessel names in the URL path (`WallaWalla`, since WSF returns `[]` for `%20` and 404 for `+`), maps numeric terminal IDs to WSF's legacy history labels via a static 20-terminal table (`VESSEL_HISTORY_TERMINAL_NAMES`), and omits `VesselId` (an internal history key differing from fleet `vesselId`) and `Date` (which duplicates `ScheduledDepart`).

**21. Route details without `PassengerOnlyFlag`, and optional `routeId` filtering on `wsdot_get_ferry_alerts`.**
`getRoutes` reads `Schedule/rest/routedetails/{TripDate}` for `crossingTimeInMinutes` (absent on multi-stop Route 9) and `takesReservations`, while error-path `hasRoutes` remains on lightweight `Schedule/rest/routes/{TripDate}`; `PassengerOnlyFlag` is intentionally omitted because WSF marks vehicle Route 8 `true`. `wsdot_get_ferry_alerts` accepts an optional `routeId` (paired with `routeIds` on `wsdot_get_ferry_schedule`) while always retaining fleet-wide (`affectsAllRoutes: true`) and unscoped alerts.

---

## Known Limitations

- **Access code required for most endpoints.** The ferry schedule endpoint (`scheduletoday`) validates terminal pair integrity even before auth — unknown terminal ID combos return a JSON error message (`{"Message":"..."}`) — HTTP 400 today, HTTP 200 historically — so the service layer parses the body rather than relying on the status alone.
- **Mountain pass field nullability.** `TemperatureInFahrenheit` is explicitly nullable (`int?`). `RestrictionOne`/`RestrictionTwo` may be null or empty. The Zod schema reflects this — every pass field is optional, the ID and name included, and a missing one is left absent rather than filled in. `WeatherCondition` arrives as `""` on most passes and is dropped as blank.
- **Toll rate route designation.** `StateRoute` is a bare, zero-padded route number carrying no route type, so the value alone cannot say whether a row is an Interstate or a state route. `format()` resolves it against Washington's fixed set of Interstate numbers.
- **Ferry and toll-history time zones.** Ferry `DateTime` values and toll-history `LastUpdated` timestamps arrive as ISO 8601 UTC. Because WSDOT/WSF publish schedules and toll bands in Pacific time, a late-evening sailing or version carries the following UTC calendar date and will not match a Pacific `tripDate`. Every ferry timestamp and `wsdot_get_toll_rate_history`'s `setAt` keeps its UTC value and gains a `<field>Local` sibling with the same instant in Pacific time and its UTC offset, computed from the zone's DST rules, so the clock time to quote is explicit. The other traffic tools' timestamps (`timeUpdated`, `lastUpdatedTime`, and the like) stay as WSDOT sends them, with no sibling.
- **No rate-limit documentation.** WSDOT doesn't publish rate limits. If transient 429s appear, add configurable request throttling.
- **Ferry trip-date window.** WSF accepts a `TripDate` from its current Pacific service day through the end of the most recently posted schedule, and a registered season can sit inside that window with no sailings loaded. The first case is recognized from WSF's rejection message, which is undocumented; if its wording changes, such a date still fails, but as `api_unavailable` from the routes tool and `invalid_terminal_pair` from the schedule tool. The trip date goes into URL paths as `YYYY-MM-DD` unchanged.
- **Camera response size.** `GetCamerasAsJson` (all cameras) returns roughly 1,700 rows. `offset`/`limit` paging in the tool handler bounds this, and both response surfaces carry the same page — `format()` does not cap independently, which would put `content[]` and `structuredContent` out of step. A full walk takes four calls at `limit: 500` (1,633 cameras on 2026-11-12). Page size is the caller's `limit` alone ([decision 15](#design-decisions)); an alert's size follows `extendedDescription`, a field with no documented length, so a large `limit` on alerts can return a large response.

---

## API Reference

### Traffic API

- Base: `https://www.wsdot.wa.gov/Traffic/api/`
- Auth: `?AccessCode={CODE}` query param on every request
- Format: JSON via `...AsJson` operation suffixes
- Error shape (auth failure): HTML page with `<title>Unathenticated</title>` and body text `The supplied access code was missing or invalid.` — detect by checking `Content-Type` header or parsing for this string
- No pagination; all list endpoints return complete datasets

### Ferry API

- Base: `https://www.wsdot.wa.gov/Ferries/API/`
- Auth: `?apiaccesscode={CODE}` query param (note: different param name from traffic)
- Format: JSON natively (no suffix needed on REST endpoints)
- Error shape (invalid params): `{"Message":"..."}` JSON with descriptive message — served with HTTP 400 today, HTTP 200 historically
- No pagination; all list endpoints return complete datasets
- Date format in path segments: `YYYY-MM-DD`; error messages echo dates as `M/D/YYYY`

---

## Decisions Log

| # | Decision | Rationale |
|:--|:---------|:----------|
| 1 | Unified `wsdot_` prefix | Five-segment names add noise; noun disambiguates domain |
| 2 | Mountain passes: no filter param | 16 passes total; client-side filter is trivial |
| 3 | Travel times: optional filter, single/multi-route designations or folded corridor/endpoint text | No server-side filter; designation matching avoids `"5"` hitting I-405/SR 522/I-205, dash/space folding matches place names and endpoint descriptions, and wrong-type prefixes surface in `notice` |
| 4 | Ferry terminals as explicit tool | Opaque integer IDs; hidden name resolution requires heuristics and double calls |
| 5 | Unified ferry schedule tool | `scheduletoday` vs. `schedule` is an implementation detail; unified by `tripDate` + `remainingOnly` |
| 6 | Traffic flow sensor data excluded | Sensor-level data requires FlowDataID; travel times already answer congestion questions |
| 7 | Fares as `wsdot_get_ferry_fares`, amounts passed through | Fares vary by pair, direction, vehicle length, rider category, and date, so general knowledge can't answer; WSF's collection statement leads so a `0` isn't read as free travel |
| 8 | Camera images: URLs only | Images belong to the listed owner (WSDOT when none); proxying adds latency and licensing risk |
| 9 | No geographic radius filter | Upstream API doesn't support lat/lng queries; milepost-range is the server's filter idiom |
| 10 | Border crossings: return all (northbound WA→Canada only, omit placeholder `MilePost: 0`) | 11 crossing lanes; no filter needed; placeholder MP 0 dropped so callers don't pass it to I-5 queries |
| 11 | Resources dropped | Each duplicated a tool over a live feed; nothing to inject as static context |
| 12 | `format()` parity covers values, not just fields | `false`, `[]`, and one-sided pairs are data too; the linter only checks fields appear. A blank string is dropped at the service boundary instead — it carries nothing beyond absence |
| 13 | Bounded in-memory caches for static public metadata | Route terminal pairs and `timeadj` cache against `cacheflushdate`, toll trip metadata caches for 1 hour; public data shared across callers with no shared in-flight promises |
| 14 | Trip dates judged by WSF's rejection, not a `validdaterange` pre-check | The rejection already states the window; a pre-check costs a request per call and misses in-window dates with no sailings loaded |
| 15 | Page size is the caller's `limit`; an over-maximum `limit` is clamped with a notice | A byte budget would break `offset + limit` continuation; clamping is loosening-only, so it ships on with `WSDOT_CLAMP_LIMITS=false`, a log line, and a counter |
| 16 | `remainingOnly` before 03:00 Pacific also lists the previous service day | `scheduletoday` follows the calendar date while service runs past midnight; WSF drops the previous day from its dated window at 03:00; the extra read is best-effort |
| 17 | Shared HTTP boundary (`wsdot-http.ts`) with a 50-second call budget across all 15 tools | Uniform timeout/retry, body-read abort boundary, JSON/shape classification, and credential scrubbing across both APIs |
| 18 | Scheduled cancellations joined from `Schedule/rest/timeadj` into `cancelledSailings` | Schedule endpoints drop cancelled runs with no `IsCancelled` flag; `timeadj` surfaces them cleanly and degrades with a notice on failure |
| 19 | Companion toll sign messages (`GetTollTripRatesAsJson`) and 1-hour history (`GetTripRatesByDateAsJson`) | Separates `"FREE"` from unposted `$0.00` rates; mandatory Pacific `fromDate`/`toDate` avoids UTC-`Z` wall-clock skew; 90-day retention and `nextFromDate` continuation |
| 20 | Historical vessel sailings via `wsdot_get_vessel_history` | 31-day cap, `WallaWalla` path normalization, static 20-terminal legacy-name map, and omitted `VesselId`/`Date` |
| 21 | `routedetails/{TripDate}` without `PassengerOnlyFlag`, and `routeId` filter on `wsdot_get_ferry_alerts` | Adds `crossingTimeInMinutes`/`takesReservations` (while keeping `hasRoutes` on `routes` and dropping inaccurate `PassengerOnlyFlag`); alert filtering retains fleet-wide and unscoped alerts |
