<div align="center">
  <h1>@cyanheads/wsdot-mcp-server</h1>
  <p><b>Query WA highway conditions, ferry schedules and fares, vessel locations, toll rates, border waits, and alerts via MCP. STDIO or Streamable HTTP.</b>
  <div>15 Tools • 1 Skill Resource</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/wsdot-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/wsdot-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/wsdot-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/wsdot-mcp-server/releases/latest/download/wsdot-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22wsdot-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fwsdot-mcp-server%22%5D%2C%22env%22%3A%7B%22WSDOT_ACCESS_CODE%22%3A%22your-access-code%22%7D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

**Public Hosted Server:** [https://wsdot.caseyjhand.com/mcp](https://wsdot.caseyjhand.com/mcp)

</div>

---

## Overview

Washington State roads and ferries from WSDOT. Check mountain passes, travel times, live and historical tolls, border waits, alerts, and traffic cameras, and track ferry schedules, fares, live and historical vessel sailings, and terminal space.

### Tools

| Tool | Description |
|:---|:---|
| `wsdot_get_mountain_passes` | Current conditions for all WA mountain passes: status, road condition, traction laws, temperature, elevation. |
| `wsdot_search_alerts` | Active highway alerts — incidents, construction, closures — filterable by route, WSDOT region, milepost range, and event category. |
| `wsdot_get_travel_times` | Current vs. average travel times and endpoint locations for named WA highway corridors (I-5, I-90, SR 520, etc.) with congestion delay. |
| `wsdot_get_toll_rates` | Dynamic toll rates and sign messages for WA express lanes and tolled facilities — SR 99, SR 167 HOT, I-405 Express, SR 509, SR 520 — filterable by route. |
| `wsdot_get_toll_rate_history` | Historical dynamic toll rate versions in 1-hour windows (90-day retention) across WA tolled facilities, filterable by route or trip key. |
| `wsdot_get_border_waits` | Current northbound vehicle wait times heading from Washington into Canada at WA→Canada land border crossings. |
| `wsdot_search_cameras` | Highway camera metadata and image URLs, filterable by state route, region, milepost range, and title words. |
| `wsdot_get_ferry_terminals` | All WSF ferry terminals with numeric IDs needed for schedule, fare, space, and vessel history lookups, plus coordinates. |
| `wsdot_get_ferry_routes` | WSF routes operating on a given date — route ID, abbreviation, description, typical crossing time, reservation status, and directed terminal pairs. |
| `wsdot_get_ferry_schedule` | Departure times for a specific WSF terminal pair — today-remaining or full-day future mode — with vessel, loading rule, notes, route IDs, and cancelled sailings. |
| `wsdot_get_ferry_fares` | WSF fares for a terminal pair on a date — passenger, vehicle and driver by length, motorcycle, bicycle, and multi-ride card line items, one way or round trip, with WSF's statement of which terminal collects which fares. |
| `wsdot_get_vessel_locations` | Real-time AIS positions, speed, heading, ETA, and dock status for all WSF vessels, including out-of-service vessels. |
| `wsdot_get_vessel_history` | Historical scheduled vs. actual departures for a WSF vessel over up to 31 inclusive days, filterable by terminal ID. |
| `wsdot_get_terminal_space` | Drive-up and reservable vehicle space available for upcoming sailings, at the terminals WSF reports space for. |
| `wsdot_get_ferry_alerts` | Active WSF service disruptions and bulletins with impacted route IDs, optionally filtered by `routeId`. |

### Resources

| Resource | Description |
|:---|:---|
| `skill://wsdot-guide/SKILL.md` | Ferry trip guidance for combining schedules, fares, alerts, space, and vessel positions. |

## Capability reference

### `skill://wsdot-guide/SKILL.md` <sub>resource</sub>

- Ferry trip guidance for combining schedules, fares, service alerts, live vehicle space, and vessel positions. Also included in plugin installs as `wsdot-guide`.

### `wsdot_get_mountain_passes` <sub>tool</sub>

- No input — current conditions for all 16 WA mountain passes (Snoqualmie, Stevens, White, Blewett, Cayuse, and others) in one call
- Each pass carries road condition, weather, temperature, elevation, and up to two directional traction/travel restrictions

---

### `wsdot_search_alerts` <sub>tool</sub>

- Optional `stateRoute` (single or multi-route, e.g. `"I-5 and I-90"`), `region` (`Northwest`, `Olympic`, `Southwest`, `South Central`, `North Central`, `Eastern`), `eventCategories` (exact names, case-insensitive), and `startMilepost` / `endMilepost` (extent overlap); omit all for every statewide alert. Ordered by `alertId`, paged (default 20; max 500)
- `headlineDescription` and `extendedDescription` arrive as plain text; alerts past `endTime` remain while WSDOT lists them (counted in `notice`), and an empty filtered search lists the categories in the feed plus any unmatched routes
- Unknown regions fail as `invalid_region` and reversed ranges as `invalid_milepost_range`, each with a recovery hint

---

### `wsdot_get_travel_times` <sub>tool</sub>

- Optional `route` — single or multi-route designations (`"I-5"`, `"5"`, `"SR 520"`, `"I-5, SR 520"`) match corridors starting or ending on those routes or writing them in their name (`"via 520"`), never digits inside another number; place names and other text match corridor names, descriptions, and endpoint descriptions (`"Bothell"`, `"Everett"`, `"1A"`) with Unicode dashes and spaces around hyphens folded, and route-bearing text also matches endpoints in both directions. Paged (default 50; max 500)
- Each corridor reports `currentTimeInMinutes`, `averageTimeInMinutes`, `delayInMinutes`, and `startPoint`/`endPoint` descriptions and coordinates (omitting WSDOT's `(0, 0)` placeholders); closed reversible express lanes omit travel times rather than reporting zero
- Notices report unmatched routes in multi-route filters and wrong route-type prefixes present in the feed (e.g. `"SR 205"` → `"I-205"`)

---

### `wsdot_get_toll_rates` <sub>tool</sub>

- Covers SR 99 (WSDOT Tunnel), SR 167 HOT Lanes, I-405 Express Lanes, SR 509, and SR 520 Bridge. Optional `stateRoute` accepts single or multi-route posted designations (`"I-405"`, `"SR 520"`, `"I-405, SR 520"`); routes with no tolled facility are noted in `notice`. Paged (default 50; max 500)
- Joins dynamic sign `message` (`"$3.35"`, `"FREE"`) from WSDOT's trip-rates feed; `tollRateInDollars` is omitted when no rate is posted, negative, or never priced (`$0.00` is kept only when the sign reads `"FREE"`, or with a degraded `notice` if sign messages could not be read)
- SR 99 and SR 520 rates apply in both directions, while SR 509 has directional schedules; an unambiguous pair $2 apart gets `inferredPaymentMethod` (`Good To Go` / `Pay By Mail`). `stateRoute` and `travelDirection` retain WSDOT's feed codes

---

### `wsdot_get_toll_rate_history` <sub>tool</sub>

- Required `fromDate` (ISO 8601; zoneless values interpreted in Pacific time) starts a 1-hour window within WSDOT's ~90-day retention; optional `stateRoute` (single or multi-route) and exact case-insensitive `tripName` (from `wsdot_get_toll_rates`) narrow the ~1,000-row unfiltered window. Malformed or impossible dates fail as `invalid_date`
- Returns chronologically sorted observations with `version`, `setAt` (UTC), `setAtLocal` (Pacific), `message`, and route/endpoint metadata joined from cached toll rates; `tollRateInDollars` omits negative or unposted zero rates unless `message` reads `"FREE"`
- `nextFromDate` walks forward hour by hour without gaps or repeats (`null` at the present, empty past 90-day retention, or when `stateRoute` matches no tolled route), alongside `versionCount` for distinct snapshots in the window

---

### `wsdot_get_border_waits` <sub>tool</sub>

- No input — eleven northbound WA→Canada lane entries in `crossings[]` (not US-bound) across I-5 (Peace Arch), SR 543 (Pacific Highway), SR 539 (Lynden), and SR 9 (Sumas): general-purpose and Nexus lanes at each, plus truck lanes at SR 539 and SR 543 (including FAST truck)
- `crossingName` is a route code (`I5`, `SR543Trucks`) and `location.description` the readable name; a lane with no current data omits `waitTimeInMinutes`, and WSDOT's placeholder `milePost: 0` is omitted

---

### `wsdot_search_cameras` <sub>tool</sub>

- Optional `stateRoute` (single or multi-route; alternate suffixes like `US 97A` stay distinct while spur/couplet/direction suffixes match the base route), `region` code (`NW`, `SW`, `OL`, `ER`, `SC`, `NC`, `WA`, `OS`), `startMilepost` / `endMilepost` (matched against `milePost` or `titleMilePost`; airport cameras omit `milePost` and are excluded when bounded), and dash-insensitive `titleContains` (every word, any order). Ordered by `cameraId`, paged (default 50; max 500)
- Returns metadata and image URLs, not image bytes; each image belongs to its listed `owner` / `ownerUrl`, and to WSDOT when none is listed. Notices report absent regions, unmatched routes, and wrong route-type prefixes (e.g. `"SR 101"` → `"US 101"`)
- Unknown regions fail as `invalid_region` and reversed ranges as `invalid_milepost_range`

---

### `wsdot_get_ferry_terminals` <sub>tool</sub>

- No input — all 20 WSF terminals, each with its numeric ID, abbreviation, and latitude/longitude
- Resolves names ("Bainbridge Island", "Seattle") to the IDs `wsdot_get_ferry_schedule`, `wsdot_get_ferry_fares`, `wsdot_get_terminal_space`, and `wsdot_get_vessel_history` take

---

### `wsdot_get_ferry_routes` <sub>tool</sub>

- Optional `tripDate` (`YYYY-MM-DD` prefix; blank selects today in Pacific time; malformed fails as `invalid_arguments`, impossible or out-of-window as `invalid_date`) — shared by schedules and fares
- Each route carries `routeId` (matching `impactedRouteIds` on `wsdot_get_ferry_alerts`), `routeAbbrev`, `description`, `crossingTimeInMinutes` (absent on multi-stop San Juan Islands Route 9 — use `wsdot_get_ferry_schedule`'s `arrivalTime`), `takesReservations`, and directed `terminalPairs` accepted by `wsdot_get_ferry_schedule` and `wsdot_get_ferry_fares`

---

### `wsdot_get_ferry_schedule` <sub>tool</sub>

- Requires `departingTerminalId` and `arrivingTerminalId` (from `terminalPairs` on `wsdot_get_ferry_routes`); optional `tripDate` (default today) and `remainingOnly` (today's remaining departures only; before 03:00 Pacific leads with the previous service day's sailings still to depart, each carrying its `serviceDate`, or a notice when unreadable)
- Each sailing carries UTC `departureTime` / `arrivalTime` beside Pacific `departureTimeLocal` / `arrivalTimeLocal`, `serviceDate`, `vesselId`, `loadingRule`, and `annotationIndexes` into `annotations`. Also returns `routeIds` (passable to `wsdot_get_ferry_alerts`) and `cancelledSailings` from WSF schedule adjustments (retimed runs appear there beside their replacement in `sailings`; omitted with a notice when unreadable — still check `wsdot_get_ferry_alerts` for causes and unscheduled disruptions)
- Unserved pairs fail as `invalid_terminal_pair` and out-of-window or unpopulated dates as `invalid_date`

---

### `wsdot_get_ferry_fares` <sub>tool</sub>

- Requires `departingTerminalId` and `arrivingTerminalId` (from `terminalPairs` on `wsdot_get_ferry_routes`); optional `tripDate` (default today) and `roundTrip` (WSF's round-trip total for a trip starting at the departing terminal; default one way)
- Returns every fare line item — passenger, senior and youth, vehicle and driver by length, motorcycle, bicycle, multi-ride cards — with `amountInDollars` in WSF's order, led by `collectionDescription` (WSF collects most fares at one terminal only, so a `0` usually means the departing terminal does not collect it; if that statement can't be read, fares still return with a notice)
- Unserved pairs fail as `invalid_terminal_pair` and out-of-window or unpopulated dates as `invalid_date`

---

### `wsdot_get_vessel_locations` <sub>tool</sub>

- No input — position, speed, heading, ETA, and dock status for all WSF vessels (including vessels currently out of service); positions may lag 30–60 seconds and inactive vessels omit many fields
- `opRouteAbbrev` uses vessel-side codes that differ from `wsdot_get_ferry_routes` `routeAbbrev` on some routes (e.g. `"pt-cou"` vs `"pt-key"`, Triangle Route `"f-v-s"`) — match vessels to routes on `departingTerminalId` and `arrivingTerminalId` instead
- `leftDock`, `eta`, `scheduledDeparture`, and `timestamp` stay UTC beside Pacific `…Local` siblings (`leftDockLocal`, `etaLocal`, `scheduledDepartureLocal`, `timestampLocal`)

---

### `wsdot_get_vessel_history` <sub>tool</sub>

- Requires `vesselName` (from `wsdot_get_vessel_locations`; spaces like `"Walla Walla"` handled automatically) and inclusive `dateStart` / `dateEnd` (`YYYY-MM-DD`, max 31 inclusive days); optional `departingTerminalId` and `arrivingTerminalId` (from `wsdot_get_ferry_terminals`). Chronologically ordered, paged (default 50; max 500)
- Each sailing carries `vessel`, WSF history terminal labels `departing` / `arriving`, and UTC `scheduledDepart` / `actualDepart` / `estArrival` beside Pacific `scheduledDepartLocal` / `actualDepartLocal` / `estArrivalLocal` siblings
- Invalid calendar dates fail as `invalid_date`, reversed or >31-day ranges as `invalid_date_range`, and unknown terminal IDs as `invalid_terminal_id`

---

### `wsdot_get_terminal_space` <sub>tool</sub>

- Optional `departingTerminalId` (from `wsdot_get_ferry_terminals`), else every terminal WSF reports space for; paged by terminal (default 5; max 20), with every sailing of a returned terminal included
- WSF publishes space for select terminals only, and at times for none: an empty feed or uncovered terminal ID returns an empty page with a notice (naming covered terminals when filtered). Departure times carry a `departureLocal` Pacific sibling
- `driveUpSpaceCount` floors negative availability to zero. At a terminal flagged `isNoFareCollected`, even a zero is a reservation-based estimate — read `noFareCollectedMessage` before quoting it. `arrivingTerminalIds` chains into `wsdot_get_ferry_schedule`

---

### `wsdot_get_ferry_alerts` <sub>tool</sub>

- Optional `routeId` (from `wsdot_get_ferry_schedule` `routeIds` or `wsdot_get_ferry_routes` `routeId`; echoed as `routeFilter`) filters to alerts affecting that route while always retaining fleet-wide (`affectsAllRoutes: true`) and unscoped alerts; omit for all active WSF alerts
- Each alert carries `alertTitle`, one-line `alertDescription`, full plain-text `bulletinText` (where detail such as replacement sailings appears), `impactedRouteIds`, `affectsAllRoutes`, and UTC `publishDate` beside Pacific `publishDateLocal`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

WSDOT-specific:

- Dual API integration — WSDOT Traffic API and WSF Ferry API share a single `WSDOT_ACCESS_CODE`
- Shared 50-second call deadline across all 15 tools (`retry_deadline_exceeded` on timeout), with classified body/parse/shape error handling and credential scrubbing on every upstream request
- Cross-tool linking built into tool descriptions — ferry tools point to `wsdot_get_ferry_terminals` / `wsdot_get_ferry_routes` for ID resolution and `wsdot_get_vessel_locations` for vessel names before a lookup
- Normalized response shapes across both APIs — sparse upstream fields surface as optional rather than omitted or defaulted
- Stable pagination — the alert and camera feeds return the same set in more than one row order upstream, so results are sorted by ID to keep a given offset reproducible
- Paged list tools take `offset` / `limit`; a page ends only at `limit` or at the end of the set, and a notice names the next offset. A `limit` above a tool's maximum returns the maximum with a notice, or is rejected when `WSDOT_CLAMP_LIMITS=false`
- Route filters take single or multi-route forms people write (`"I-90"`, `"90"`, `"090"`, `"SR 520"`, `"I-5, SR 520"`), compass/spur/couplet suffixes (`"I-405NB"`), and Unicode dashes (keeping alternate suffixes like `US 97A` distinct); every text filter accepts at most 200 characters

Agent-friendly output:

- Typed failure — `invalid_access_code`, `api_unavailable`, and `retry_deadline_exceeded` errors carry explicit recovery hints distinguishing configuration faults from transient upstream failures and call-deadline timeouts
- `driveUpSpaceCount: 0` and congestion delta fields (`delayInMinutes`) give agents actionable signal without string parsing
- Plain text from HTML — alert descriptions, sailing notes, and bulletins arrive from upstream as HTML and are returned as text, with links inline as `link text (url)`
- Partial data preserved — sparse upstream payloads surface `null`/`undefined` rather than synthetic defaults (e.g. an omitted `waitTimeInMinutes`, an absent `arrivalTime`)
- `content[]` and `structuredContent` carry the same values, not just the same fields — a `false` flag, an empty list, and one populated half of a coordinate pair all render rather than dropping out of the markdown surface that some clients read; a blank or whitespace-only upstream string is absent from both, and a populated one arrives trimmed

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http wsdot-mcp-server https://wsdot.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add wsdot-mcp-server -e WSDOT_ACCESS_CODE=your-access-code -- npx -y @cyanheads/wsdot-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "wsdot-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/wsdot-mcp-server"],
      "env": {
        "WSDOT_ACCESS_CODE": "your-access-code"
      }
    }
  }
}
```

Get a free access code at [wsdot.wa.gov/Traffic/api/](https://wsdot.wa.gov/Traffic/api/). For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`. Key environment variables:

| Variable | Description | Default |
|:---|:---|:---|
| `WSDOT_ACCESS_CODE` | **Required.** WSDOT Traveler API access code. Register at [wsdot.wa.gov/Traffic/api/](https://wsdot.wa.gov/Traffic/api/). | — |
| `WSDOT_CLAMP_LIMITS` | Optional. Clamp a paged tool's `limit` above its maximum (500; 20 for `wsdot_get_terminal_space`) to that maximum, with a notice. `false` rejects it instead and advertises `maximum` in `tools/list`. Each clamp increments the `wsdot.limit.clamps` counter and writes one `Clamped limit` log line. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_HOST` | HTTP server hostname. | `127.0.0.1` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path. | `/mcp` |
| `MCP_PUBLIC_URL` | Public origin for TLS-terminating reverse-proxy deployments. | — |
| `MCP_SESSION_MODE` | Session handling: `auto`, `stateful`, or `stateless`. The schema default `auto` resolves to stateful; this server sets `stateless` explicitly. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `notice`, `warning`, `error`). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<project-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result (key-name redaction only). | `false` |
| `OTEL_ENABLED` | Enable OpenTelemetry instrumentation (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP base URL; traces go to `/v1/traces`, metrics to `/v1/metrics`. | — |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Opt-in OTLP log export; the base endpoint never enables it. | — |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/wsdot-mcp-server.git
  cd wsdot-mcp-server && bun install
  cp .env.example .env   # set WSDOT_ACCESS_CODE
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e WSDOT_ACCESS_CODE=your-access-code -p 3010:3010 ghcr.io/cyanheads/wsdot-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/wsdot-mcp-server`. For stdio, use `docker run -i --rm -e MCP_TRANSPORT_TYPE=stdio -e WSDOT_ACCESS_CODE=your-access-code ghcr.io/cyanheads/wsdot-mcp-server:latest`. To build locally, run `docker build -t wsdot-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers all 15 tools and initializes services. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) — 7 traffic tools, 8 ferry tools. |
| `src/services/wsdot-http.ts` | Shared HTTP boundary — 50-second call budget, retries, body/parse/shape validation, credential scrubbing. |
| `src/services/traffic` | WSDOT Traffic API service (mountain passes, alerts, travel times, toll rates, toll rate history, border waits, cameras) and route matching. |
| `src/services/ferry` | WSF Ferry API service (terminals, routes, schedule, fares, vessel locations, vessel history, space, alerts). |
| `skills/` | Published ferry trip guide, also served as an MCP skill resource. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) for details.
