/**
 * @fileoverview Route-designation matching for WSDOT road names — folds Unicode dashes, splits
 * multi-route caller filters, normalizes WSDOT road suffixes (spur, couplet, alternate, compass
 * directions), compares designations against feed `roadName` values, reads designations written in
 * corridor names, and suggests posted route types when only the caller's prefix differs.
 * @module services/traffic/route-match
 */

/** Canonical route-type prefixes carried by WSDOT traffic feeds. */
export type RoutePrefix = 'i' | 'sr' | 'us' | 'ore';

/** A parsed route designation. */
export interface ParsedRoute {
  /** Route number, leading zeros stripped, alternate "a" suffix retained: "5", "90", "97a". */
  number: string;
  /** Canonical route-type prefix ("i", "sr", "us", "ore"), absent when the designation is bare. */
  prefix?: RoutePrefix;
}

/** A parsed single- or multi-route caller filter. */
export interface ParsedRouteFilter {
  /** True when every non-empty separated piece is a route designation (checked before deduping). */
  allDesignations: boolean;
  /** First parsed route in the full filter text, used by travel times' corridor-name branch. */
  firstRoute?: ParsedRoute;
  /** True when any piece is a bare `a`-suffixed label (e.g. "1A"–"6A"), kept out of travel-time designations. */
  hasBareASuffix: boolean;
  /** Deduplicated routes extracted from the filter, in first-seen order. */
  routes: ParsedRoute[];
  /** Dash-folded, trimmed, lowercased filter when no route number was extracted (e.g. "ferries"). */
  unnumbered?: string;
}

/** One canonical posted route designation and its distinct record count in the whole feed. */
export interface PostedRouteCount {
  count: number;
  designation: string;
}

/** A wrong-type route suggestion for a prefixed filter route absent from the whole feed. */
export interface WrongTypeSuggestion {
  posted: PostedRouteCount[];
  requested: string;
}

/** Unicode dash variants (U+2010–U+2015 and U+2212) folded to ASCII "-" before comparison. */
const UNICODE_DASH = /[\u2010-\u2015\u2212]/g;

/**
 * Folds Unicode dash characters (`U+2010`–`U+2015`, `U+2212`) to ASCII `-` for comparison.
 * Returned fields and echoed filters keep their original characters.
 */
export function foldDashes(text: string): string {
  return text.replace(UNICODE_DASH, '-');
}

/**
 * Normalizes corridor text for case-, dash-, and dash-spacing-insensitive comparison: folds
 * Unicode dashes to `-`, lowercases, and collapses whitespace around `-` without backtracking.
 */
export function foldCorridorText(text: string): string {
  const folded = foldDashes(text).toLowerCase();
  if (!folded.includes('-')) return folded;
  const parts = folded.split('-');
  const last = parts.length - 1;
  for (let i = 0; i <= last; i++) {
    let part = parts[i] ?? '';
    if (i > 0) part = part.trimStart();
    if (i < last) part = part.trimEnd();
    parts[i] = part;
  }
  return parts.join('-');
}

const ROUTE_PREFIXES: readonly RoutePrefix[] = ['ore', 'sr', 'us', 'i'];
const DIRECTION_SUFFIXES = new Set(['n', 's', 'e', 'w', 'nb', 'sb', 'eb', 'wb']);

/** Strips leading zeros from a digit run while keeping a single "0" intact. */
function stripLeadingZeros(digits: string): string {
  let i = 0;
  while (i < digits.length - 1 && digits.charCodeAt(i) === 48) i++;
  return i === 0 ? digits : digits.slice(i);
}

/**
 * Normalizes the full contiguous letter run `[a-z]*` after route digits (already lowercased):
 * - `""` → `""`
 * - `"a"` or `"ar"` → `"a"` (`US 97A`, `97AR`)
 * - starting with `"sp"` or `"co"` → `""` (WSDOT spur/couplet codes: `510SPYELMLP`, `101COABERDN`)
 * - compass directions `n|s|e|w|nb|sb|eb|wb` → `""` (`I-90E`, `I-405NB`)
 * - anything else (`st`, `nd`, `rd`, `th`, `jct`, …) → `undefined` (unrecognized, matches no route)
 */
function normalizeRouteSuffix(suffix: string): string | undefined {
  if (suffix === '') return '';
  if (suffix === 'a' || suffix === 'ar') return 'a';
  if (suffix.startsWith('sp') || suffix.startsWith('co')) return '';
  if (DIRECTION_SUFFIXES.has(suffix)) return '';
  return undefined;
}

/**
 * Scans backward from `numberIndex` across spaces and ASCII `-` to see whether a whole-word route
 * type (`i`, `sr`, `us`, `ore`) sits immediately before the number. O(trailing separators), zero
 * regex backtracking.
 */
function extractPrefixBefore(text: string, numberIndex: number): RoutePrefix | undefined {
  let end = numberIndex;
  while (end > 0) {
    const ch = text.charAt(end - 1);
    if (ch === '-' || /\s/.test(ch)) {
      end--;
    } else {
      break;
    }
  }
  for (const candidate of ROUTE_PREFIXES) {
    const start = end - candidate.length;
    if (start < 0 || text.slice(start, end) !== candidate) continue;
    if (start > 0) {
      const prev = text.charCodeAt(start - 1);
      if (prev >= 97 && prev <= 122) continue;
    }
    return candidate;
  }
  return undefined;
}

/** First digit run plus its full contiguous letter suffix. Single quantifier per class — linear. */
const ROUTE_NUMBER = /(\d+)([a-z]*)/;

/**
 * Parses a single route designation or upstream road name. Folds Unicode dashes, reads the full
 * contiguous letter run after the first digit sequence, and drops unrecognized suffixes (such as
 * ordinals `1st`, `2nd`, `5th`, `152nd`, `171st`, or `jct`).
 */
export function parseRoute(route: string): ParsedRoute | undefined {
  const text = foldDashes(route).trim().toLowerCase();
  const match = ROUTE_NUMBER.exec(text);
  if (!match) return;
  const [, rawDigits = '', rawSuffix = ''] = match;
  const suffix = normalizeRouteSuffix(rawSuffix);
  if (suffix === undefined) return;
  const prefix = extractPrefixBefore(text, match.index);
  return {
    ...(prefix !== undefined && { prefix }),
    number: `${stripLeadingZeros(rawDigits)}${suffix}`,
  };
}

/**
 * Formats a parsed route in canonical posted form (`I-<n>`, `SR <n>`, `US <n>`, `ORE <n>`, or bare
 * `<n>`), with any alternate letter uppercased (`US 97A`).
 */
export function formatRoute(route: ParsedRoute): string {
  const num = route.number.toUpperCase();
  if (route.prefix === 'i') return `I-${num}`;
  if (route.prefix === 'sr') return `SR ${num}`;
  if (route.prefix === 'us') return `US ${num}`;
  if (route.prefix === 'ore') return `ORE ${num}`;
  return num;
}

/** Compares two already-parsed routes (prefix is enforced only when both carry one). */
export function parsedRouteMatches(left: ParsedRoute, right: ParsedRoute): boolean {
  if (left.number !== right.number) return false;
  return left.prefix === undefined || right.prefix === undefined || left.prefix === right.prefix;
}

/**
 * Reports whether two route designations name the same highway. Natural forms ("I-90", "SR 520",
 * "US 2"), zero-padded ("090") and bare ("90") numbers, WSDOT spur/couplet codes ("510SPYELMLP"),
 * compass suffixes ("I-90E", "I-405NB"), and Unicode dashes ("I–5") all resolve to the same route
 * number.
 *
 * The route-type prefix is compared only when *both* designations carry one, so "SR 26" does not
 * match "US 26" while a bare "26" still matches either. An alternate suffix (`A`/`AR`) is part of
 * the number, keeping "US 97" and "US 97A" distinct. Unrecognized suffixes (ordinals like "2nd",
 * "171st") match no numbered route. Designations with no number ("Ferries", "Airports", "Greene")
 * compare as dash-folded case-insensitive strings.
 */
export function routeMatches(a: string, b: string): boolean {
  const left = parseRoute(a);
  const right = parseRoute(b);
  if (!left || !right) {
    return foldDashes(a).trim().toLowerCase() === foldDashes(b).trim().toLowerCase();
  }
  return parsedRouteMatches(left, right);
}

/** Multi-route filter separators: `,`, `;`, `/`, `&`, and whole-word `and` / `or`. */
const FILTER_SEPARATOR = /[,;/&]|\b(?:and|or)\b/i;

/**
 * One separated piece that is wholly a route designation: optional route type (`i`/`sr`/`us`/`ore`)
 * or route word (`interstate`, `state route`, `highway`, `hwy`, `route`), digits + suffix, optional
 * trailing direction word (`n`–`wb`, `north`–`westbound`), optional `"bridge"` / `"tunnel"`.
 * No overlapping adjacent quantifiers — linear on any input.
 */
const PIECE_DESIGNATION =
  /^(?:(i|sr|us|ore)[\s-]*|(interstate|state\s+route|highway|hwy|route)[\s-]+)?(\d+)([a-z]*)(?:\s+(?:n|s|e|w|nb|sb|eb|wb|north|south|east|west|northbound|southbound|eastbound|westbound))?(?:\s+(?:bridge|tunnel))?$/;

/**
 * A route written with an explicit route type or route word inside running text. Linear on any
 * input: each prefix word scans only up to the next word, with no overlapping quantifiers.
 */
const NAMED_ROUTE =
  /(?<![a-z])(?:(i|sr|us|ore)[\s-]*|(?:interstate|state\s+route|highway|hwy|route)[\s-]+)(\d+)([a-z]*)/g;

/** Deduplicates parsed routes by canonical `(prefix, number)` key, preserving first-seen order. */
function dedupeRoutes(routes: readonly ParsedRoute[]): ParsedRoute[] {
  const seen = new Set<string>();
  const out: ParsedRoute[] = [];
  for (const r of routes) {
    const key = `${r.prefix ?? ''}:${r.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * Parses a caller's route filter (single or multi-route) in the shared pipeline order:
 * 1. Fold Unicode dashes.
 * 2. Split on `,`, `;`, `/`, `&`, and whole-word `and`/`or`.
 *    - If every non-empty piece is a designation (checked BEFORE deduping so `"I-5, I-5"` stays in
 *      designation mode), return all deduplicated routes.
 *    - Else extract every number written with a route type or route word.
 *    - Else fall back to the first number (`parseRoute`), or exact unnumbered string.
 */
export function parseRouteFilter(filter: string): ParsedRouteFilter {
  const folded = foldDashes(filter).trim().toLowerCase();
  const firstRoute = parseRoute(folded);
  const pieces = folded
    .split(FILTER_SEPARATOR)
    .map((p) => p.trim())
    .filter(Boolean);

  if (pieces.length > 0) {
    const pieceRoutes: ParsedRoute[] = [];
    let allValid = true;
    let hasBareASuffix = false;
    for (const piece of pieces) {
      const m = PIECE_DESIGNATION.exec(piece);
      if (!m) {
        allValid = false;
        break;
      }
      const [, type, routeWord, rawDigits = '', rawSuffix = ''] = m;
      const suffix = normalizeRouteSuffix(rawSuffix);
      if (suffix === undefined) {
        allValid = false;
        break;
      }
      const prefix = type as RoutePrefix | undefined;
      if (prefix === undefined && routeWord === undefined && suffix === 'a') {
        hasBareASuffix = true;
      }
      pieceRoutes.push({
        ...(prefix !== undefined && { prefix }),
        number: `${stripLeadingZeros(rawDigits)}${suffix}`,
      });
    }
    if (allValid) {
      return {
        allDesignations: true,
        hasBareASuffix,
        routes: dedupeRoutes(pieceRoutes),
        ...(firstRoute && { firstRoute }),
      };
    }
  }

  const namedRoutes: ParsedRoute[] = [];
  for (const m of folded.matchAll(NAMED_ROUTE)) {
    const [, type, rawDigits = '', rawSuffix = ''] = m;
    const suffix = normalizeRouteSuffix(rawSuffix);
    if (suffix === undefined) continue;
    const prefix = type as RoutePrefix | undefined;
    namedRoutes.push({
      ...(prefix !== undefined && { prefix }),
      number: `${stripLeadingZeros(rawDigits)}${suffix}`,
    });
  }
  if (namedRoutes.length > 0) {
    return {
      allDesignations: false,
      hasBareASuffix: false,
      routes: dedupeRoutes(namedRoutes),
      ...(firstRoute && { firstRoute }),
    };
  }

  if (firstRoute) {
    return {
      allDesignations: false,
      hasBareASuffix: false,
      routes: [firstRoute],
      firstRoute,
    };
  }

  return {
    allDesignations: false,
    hasBareASuffix: false,
    routes: [],
    unnumbered: folded,
  };
}

/** Reports whether a feed road name matches any route (or exact unnumbered text) in a parsed filter. */
export function routeFilterMatchesRoad(filter: ParsedRouteFilter, roadName: string): boolean {
  if (filter.routes.length > 0) {
    const right = parseRoute(roadName);
    return right !== undefined && filter.routes.some((left) => parsedRouteMatches(left, right));
  }
  if (filter.unnumbered !== undefined) {
    return foldDashes(roadName).trim().toLowerCase() === filter.unnumbered;
  }
  return false;
}

/** Reports whether a single parsed route matches a feed road name. */
export function parsedRouteMatchesRoad(route: ParsedRoute, roadName: string): boolean {
  const right = parseRoute(roadName);
  return right !== undefined && parsedRouteMatches(route, right);
}

/**
 * Text that is wholly a route designation: optional route type, digits, and an optional attached
 * compass direction suffix (`n`, `s`, `e`, `w`, `nb`, `sb`, `eb`, `wb`). Rejects `a`/`ar` so
 * travel-time segment labels `"1A"`–`"6A"` stay text searches.
 */
const DESIGNATION = /^(?:(?:i|sr|us|ore)[\s-]*)?\d+(?:[ns]b?|[ew]b?)?$/;

/**
 * Reports whether a filter is wholly a single route designation — "5", "005", "I-5", "I–5",
 * "I-90E", "I-405NB", "SR 520", "us-26" — rather than free text. Rejects `a`/`ar` suffixes so
 * travel-times segment labels "1A" through "6A" stay name searches.
 */
export function isRouteDesignation(text: string): boolean {
  return DESIGNATION.test(foldDashes(text).trim().toLowerCase());
}

/**
 * A route written in running text: a number carrying a route type ("I-5", "SR 522", "SR14",
 * "US26", "US 97A") or following "via" ("via 90", "via 97AR"). The lookbehind keeps the type or
 * "via" a whole word, so the "us" ending "bus" is not a route type; an optional whole-word `a` or
 * `ar` alternate suffix is captured as `a` (`US 97A` → `us-97a`, `via 97AR` → `97a`), while any
 * other trailing letters stay outside the match so "I-84JCT" names I-84. Linear on any input: no
 * quantified group repeats, and each separator run is scanned once from the one route word in
 * front of it.
 */
const WRITTEN_DESIGNATION = /(?<![a-z])(?:(i|sr|us|ore)[\s-]*|via\s+)(\d+)(?:(a)r?(?![a-z]))?/g;

/**
 * The route designations a corridor name writes, each in a form {@link routeMatches} reads:
 * "Hazel Dell to I-405-US26" gives `["i-405", "us-26"]`, "Woodinville-Seattle via 90" gives
 * `["90"]`, and "US 97A to Wenatchee" gives `["us-97a"]`. Folds Unicode dashes before scanning.
 * A bare number anywhere else is not a designation — a corridor serial ("020 SR14 …"), a segment
 * label ("1A Lacey-Olympia"), or an ordinal ("171st").
 */
export function designationsIn(text: string): string[] {
  return Array.from(
    foldDashes(text).toLowerCase().matchAll(WRITTEN_DESIGNATION),
    ([, type, digits = '', alt = '']) => (type ? `${type}-${digits}${alt}` : `${digits}${alt}`),
  );
}

/**
 * For each prefixed route in `routes` that matches 0 records in the unfiltered whole feed, checks
 * whether the whole feed carries that exact route number (alternate suffix included) under another
 * canonical route-type prefix. Groups counts by canonical designation (`I-<n>`, `SR <n>`, `US <n>`,
 * `ORE <n>`) counting each record at most once per designation, and returns suggestions in stable
 * order.
 */
export function findWrongTypeRoutes<T>(
  routes: readonly ParsedRoute[],
  records: readonly T[],
  roadNamesOf: (record: T) => readonly string[],
): WrongTypeSuggestion[] {
  const prefixedQueries = routes.filter(
    (r): r is ParsedRoute & { prefix: RoutePrefix } => r.prefix !== undefined,
  );
  if (prefixedQueries.length === 0 || records.length === 0) return [];

  const targetNumbers = new Set(prefixedQueries.map((q) => q.number));
  const bareCounts = new Map<string, number>();
  const prefixedCounts = new Map<string, Map<RoutePrefix, number>>();

  for (const record of records) {
    const bareSeen = new Set<string>();
    const prefixedSeen = new Map<string, Set<RoutePrefix>>();
    for (const road of roadNamesOf(record)) {
      const parsed = parseRoute(road);
      if (!parsed || !targetNumbers.has(parsed.number)) continue;
      if (parsed.prefix === undefined) {
        bareSeen.add(parsed.number);
      } else {
        let prefixes = prefixedSeen.get(parsed.number);
        if (!prefixes) {
          prefixes = new Set();
          prefixedSeen.set(parsed.number, prefixes);
        }
        prefixes.add(parsed.prefix);
      }
    }
    for (const num of bareSeen) {
      bareCounts.set(num, (bareCounts.get(num) ?? 0) + 1);
    }
    for (const [num, prefixes] of prefixedSeen) {
      let byPrefix = prefixedCounts.get(num);
      if (!byPrefix) {
        byPrefix = new Map();
        prefixedCounts.set(num, byPrefix);
      }
      for (const prefix of prefixes) {
        byPrefix.set(prefix, (byPrefix.get(prefix) ?? 0) + 1);
      }
    }
  }

  const suggestions: WrongTypeSuggestion[] = [];
  for (const q of prefixedQueries) {
    const byPrefix = prefixedCounts.get(q.number);
    const hasExactOrBare =
      (bareCounts.get(q.number) ?? 0) > 0 || (byPrefix?.get(q.prefix) ?? 0) > 0;
    if (hasExactOrBare || !byPrefix) continue;

    const posted: PostedRouteCount[] = [];
    for (const [prefix, count] of byPrefix) {
      if (prefix !== q.prefix && count > 0) {
        posted.push({ designation: formatRoute({ prefix, number: q.number }), count });
      }
    }
    if (posted.length === 0) continue;
    posted.sort((a, b) => a.designation.localeCompare(b.designation));
    suggestions.push({ requested: formatRoute(q), posted });
  }
  return suggestions;
}

/** Joins English list items with a conjunction ("a", "a and b", "a, b, and c"). */
function joinList(items: readonly string[], conjunction: 'and' | 'or'): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} ${conjunction} ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, ${conjunction} ${items.at(-1)}`;
}

/**
 * Formats one wrong-type route suggestion into a caller-facing notice sentence, e.g.:
 * `No cameras on SR 101. The feed lists that number as US 101 (15 cameras). Pass "US 101".`
 * When `options.hasOtherFilters` is true, qualifies the count as statewide and advises broadening
 * other filters if none match after switching route types.
 */
export function formatWrongTypeNotice(
  suggestion: WrongTypeSuggestion,
  singularUnit: string,
  pluralUnit: string,
  options?: { hasOtherFilters?: boolean },
): string {
  const listed = joinList(
    suggestion.posted.map(
      (p) => `${p.designation} (${p.count} ${p.count === 1 ? singularUnit : pluralUnit})`,
    ),
    'and',
  );
  const choices = joinList(
    suggestion.posted.map((p) => `"${p.designation}"`),
    'or',
  );
  if (options?.hasOtherFilters) {
    return `No ${pluralUnit} on ${suggestion.requested}. The feed lists that number statewide as ${listed}. Pass ${choices} (and broaden other filters if none match).`;
  }
  return `No ${pluralUnit} on ${suggestion.requested}. The feed lists that number as ${listed}. Pass ${choices}.`;
}
