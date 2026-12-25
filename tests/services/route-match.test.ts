/**
 * @fileoverview Tests for route-designation matching — the shared comparison behind the
 * `stateRoute` filters on alerts, cameras, and toll rates and the `route` filter on travel times —
 * and for reading designations out of a filter or a corridor name.
 * @module tests/services/route-match.test
 */

import { describe, expect, it } from 'vitest';

import {
  designationsIn,
  findWrongTypeRoutes,
  foldCorridorText,
  foldDashes,
  formatRoute,
  formatWrongTypeNotice,
  isRouteDesignation,
  parseRoute,
  parseRouteFilter,
  routeFilterMatchesRoad,
  routeMatches,
} from '@/services/traffic/route-match.js';
import { expectSubQuadratic } from '../helpers/timing.js';

describe('routeMatches', () => {
  it('resolves natural, zero-padded, and bare forms of the same route', () => {
    expect(routeMatches('I-90', '090')).toBe(true);
    expect(routeMatches('90', 'I-90')).toBe(true);
    expect(routeMatches('SR 520', '520')).toBe(true);
    expect(routeMatches('sr520', 'SR 520')).toBe(true);
    expect(routeMatches('I-5', '005')).toBe(true);
    expect(routeMatches('US 2', '002')).toBe(true);
  });

  it('keeps routes whose digits are substrings distinct (90 vs 290)', () => {
    expect(routeMatches('90', 'SR 290')).toBe(false);
    expect(routeMatches('SR 290', 'SR 290')).toBe(true);
  });

  it('compares the route-type prefix when both sides carry one (SR 26 is not US 26)', () => {
    expect(routeMatches('SR 26', 'US 26')).toBe(false);
    expect(routeMatches('SR 26', 'SR 26')).toBe(true);
    expect(routeMatches('US 26', 'US 26')).toBe(true);
    // Oregon routes ride in the same camera feed under their own prefix.
    expect(routeMatches('SR 217', 'ORE217')).toBe(false);
  });

  it('treats a lettered suffix as part of the route (US 97 is not US 97A)', () => {
    expect(routeMatches('US 97', 'US 97A')).toBe(false);
    expect(routeMatches('US 97A', 'US 97A')).toBe(true);
    expect(routeMatches('97', 'US 97A')).toBe(false);
  });

  it('falls back to the route number when either side is bare', () => {
    // Alert road names are always bare, and the travel-times feed reports both forms for the
    // same corridor — a prefixed filter has to match them.
    expect(routeMatches('I-5', '005')).toBe(true);
    expect(routeMatches('SR 26', '026')).toBe(true);
    expect(routeMatches('26', 'US 26')).toBe(true);
    expect(routeMatches('26', 'SR 26')).toBe(true);
    expect(routeMatches('217', 'ORE217')).toBe(true);
  });

  it('ignores leading text that is not a route type', () => {
    expect(routeMatches('highway 2', 'US 2')).toBe(true);
    expect(routeMatches('US 395 NSC', 'US 395')).toBe(true);
    // A route type has to be its own word — the "us" ending "bus" is not one.
    expect(routeMatches('bus 5', 'SR 5')).toBe(true);
  });

  it('matches unnumbered designations only against themselves', () => {
    expect(routeMatches('Ferries', 'Ferries')).toBe(true);
    expect(routeMatches('Ferries', 'I-5')).toBe(false);
    expect(routeMatches('I-5', 'Airports')).toBe(false);
  });

  it('normalizes WSDOT spur/couplet, alternate, and compass suffixes while rejecting ordinals (#79)', () => {
    expect(routeMatches('SR 510', '510SPYELMLP')).toBe(true);
    expect(routeMatches('US 101', '101COABERDN')).toBe(true);
    expect(routeMatches('SR 99', '099COTUNNEL')).toBe(true);
    expect(routeMatches('US 395', '395SPNSC')).toBe(true);
    expect(routeMatches('SR 529', '529SPEVERET')).toBe(true);
    expect(routeMatches('I-90E', '090')).toBe(true);
    expect(routeMatches('I-405NB', 'I-405')).toBe(true);
    expect(routeMatches('97AR', 'US 97A')).toBe(true);
    expect(routeMatches('US 97', '97AR')).toBe(false);
    expect(routeMatches('171st Ave', 'SR 171')).toBe(false);
    expect(routeMatches('2nd Ave', 'US 2')).toBe(false);
    expect(routeMatches('5th', 'I-5')).toBe(false);
    expect(routeMatches('152nd St', 'SR 152')).toBe(false);
    expect(routeMatches('I-84JCT', 'I-84')).toBe(false);
  });

  it('folds Unicode dashes (U+2010–U+2015, U+2212) before matching and preserves prefixes (#80)', () => {
    for (const dash of ['\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\u2212']) {
      expect(routeMatches(`I${dash}5`, 'I-5')).toBe(true);
      expect(routeMatches('I-5', `I${dash}5`)).toBe(true);
      expect(routeMatches(`US${dash}5`, 'I-5')).toBe(false);
      expect(routeMatches(`US${dash}5`, '005')).toBe(true);
    }
  });

  it('is symmetric', () => {
    const pairs: Array<[string, string]> = [
      ['SR 26', 'US 26'],
      ['I-5', '005'],
      ['US 97', 'US 97A'],
      ['90', 'SR 290'],
    ];
    for (const [a, b] of pairs) {
      expect(routeMatches(a, b)).toBe(routeMatches(b, a));
    }
  });
});

describe('isRouteDesignation', () => {
  it.each([
    '5',
    '005',
    'I5',
    'I-5',
    'I\u20135',
    'SR\u2014520',
    'US\u221226',
    'i 5',
    'I - 5',
    'I-90E',
    'I-405NB',
    '90W',
    '5SB',
    'SR 520',
    'sr-520',
    'us-26',
    'US26',
    'ORE 217',
    ' I-90 ',
  ])(
    'reads %j as a designation: an optional route type, digits, and optional direction suffix',
    (text) => {
      expect(isRouteDesignation(text)).toBe(true);
    },
  );

  it.each([
    // A trailing alternate letter keeps the text free: travel-times segment labels run 1A through 6A.
    '1A',
    '5A',
    '97AR',
    'US 97A',
    'I-5 NB',
    'Everett',
    'highway 2',
    'via 90',
    '5 5',
    'SR',
    '',
    '   ',
  ])('reads %j as free text', (text) => {
    expect(isRouteDesignation(text)).toBe(false);
  });
});

describe('foldDashes and foldCorridorText (#80)', () => {
  it('folds all Unicode dash variants U+2010–U+2015 and U+2212 to ASCII "-"', () => {
    for (const dash of ['\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\u2212']) {
      expect(foldDashes(`Seattle${dash}Everett`)).toBe('Seattle-Everett');
      expect(foldCorridorText(`Seattle ${dash} Everett`)).toBe('seattle-everett');
    }
  });

  it('collapses whitespace around hyphens without stripping edge spaces on dash-free text', () => {
    expect(foldCorridorText('Tualatin OR to Salmon Creek WA - via I-205')).toBe(
      'tualatin or to salmon creek wa-via i-205',
    );
    expect(foldCorridorText('a - - b')).toBe('a--b');
    expect(foldCorridorText('  Bothell  ')).toBe('  bothell  ');
  });
});

describe('parseRouteFilter and routeFilterMatchesRoad (#78, #79, #80)', () => {
  it.each([
    ['I-5 and I-90', true, ['I-5', 'I-90']],
    ['I-5, SR 520', true, ['I-5', 'SR 520']],
    ['I-5; SR 520', true, ['I-5', 'SR 520']],
    ['I-5 / I-90', true, ['I-5', 'I-90']],
    ['I-5 & I-90', true, ['I-5', 'I-90']],
    ['I-5 or I-90', true, ['I-5', 'I-90']],
    ['I-5, I-5', true, ['I-5']],
    ['Highway 2 and Highway 97', true, ['2', '97']],
    ['Route 9, Route 20', true, ['9', '20']],
    ['Interstate 5 and Interstate 90', true, ['5', '90']],
    ['I-5 and 90 eastbound', true, ['I-5', '90']],
    ['I-90 and Highway 18', true, ['I-90', '18']],
    ['SR 520 and 405 bridge', true, ['SR 520', '405']],
    ['SR 99 tunnel', true, ['SR 99']],
    ['State Route 520 and Hwy 2', true, ['520', '2']],
    ['I\u20135, SR\u2014520', true, ['I-5', 'SR 520']],
    ['I-90E, I-405NB', true, ['I-90', 'I-405']],
    ['US 97A, I-5', true, ['US 97A', 'I-5']],
  ] as const)('all-designation filter %j → %j', (filter, allDesignations, labels) => {
    const parsed = parseRouteFilter(filter);
    expect(parsed.allDesignations).toBe(allDesignations);
    expect(parsed.hasBareASuffix).toBe(false);
    expect(parsed.routes.map(formatRoute)).toEqual(labels);
  });

  it('marks bare a-suffixed labels ("1A"–"6A") with hasBareASuffix so travel times keep them as text', () => {
    for (const label of ['1A', '6A']) {
      const parsed = parseRouteFilter(label);
      expect(parsed.hasBareASuffix).toBe(true);
    }
    expect(parseRouteFilter('US 97A').hasBareASuffix).toBe(false);
  });

  it.each([
    ['Exit 164 on I-90', ['I-90']],
    ['I-90 MP 52', ['I-90']],
    ['I-90 exits 10 and 11', ['I-90']],
    ['I-5 & Mercer St', ['I-5']],
    ['SR 20 Spur', ['SR 20']],
    ['US 97 ALT', ['US 97']],
    ['SR 20 / SR 153 at Twisp', ['SR 20', 'SR 153']],
    ['MP 10 and 20', ['10']],
    ['bus 5', ['5']],
  ] as const)('mixed or fallback filter %j extracts %j', (filter, labels) => {
    const parsed = parseRouteFilter(filter);
    expect(parsed.allDesignations).toBe(false);
    expect(parsed.routes.map(formatRoute)).toEqual(labels);
  });

  it('leaves unnumbered and ordinal-only text as unnumbered exact matchers', () => {
    for (const filter of [
      'Ferries',
      'Airports',
      'Greene',
      'Port Townsend/Coupeville',
      '2nd Ave',
      '171st Ave',
    ]) {
      const parsed = parseRouteFilter(filter);
      expect(parsed.routes).toEqual([]);
      expect(parsed.unnumbered).toBe(filter.toLowerCase());
    }
    expect(routeFilterMatchesRoad(parseRouteFilter('Ferries'), 'Ferries')).toBe(true);
    expect(routeFilterMatchesRoad(parseRouteFilter('Ferries'), 'I-5')).toBe(false);
    expect(routeFilterMatchesRoad(parseRouteFilter('171st Ave'), 'SR 171')).toBe(false);
  });

  it('keeps firstRoute as the first number in corridor names so full names never widen', () => {
    const parsed = parseRouteFilter('020 SR14 and Cascade Pk to I-205 to I-5 and I-84 JCT');
    expect(parsed.allDesignations).toBe(false);
    expect(parsed.firstRoute).toEqual({ number: '20' });
    expect(parsed.routes.map(formatRoute)).toEqual(['SR 14', 'I-205', 'I-5', 'I-84']);
  });
});

describe('findWrongTypeRoutes and formatWrongTypeNotice (#85)', () => {
  it('groups posted variants under canonical designations and keeps suffixes distinct', () => {
    const records = [
      { id: 1, roads: ['US 395'] },
      { id: 2, roads: ['US 395 NSC'] },
      { id: 3, roads: ['US 97'] },
      { id: 4, roads: ['US 97A'] },
      { id: 5, roads: ['SR 26'] },
      { id: 6, roads: ['US 26'] },
      { id: 7, roads: ['I-205', 'I-205'] },
    ];
    const roadNamesOf = (r: (typeof records)[number]) => r.roads;

    const s395 = findWrongTypeRoutes(parseRouteFilter('SR 395').routes, records, roadNamesOf);
    expect(s395).toEqual([{ requested: 'SR 395', posted: [{ designation: 'US 395', count: 2 }] }]);
    expect(formatWrongTypeNotice(s395[0]!, 'camera', 'cameras')).toBe(
      'No cameras on SR 395. The feed lists that number as US 395 (2 cameras). Pass "US 395".',
    );

    const s97 = findWrongTypeRoutes(parseRouteFilter('SR 97').routes, records, roadNamesOf);
    expect(s97).toEqual([{ requested: 'SR 97', posted: [{ designation: 'US 97', count: 1 }] }]);
    expect(formatWrongTypeNotice(s97[0]!, 'camera', 'cameras')).toBe(
      'No cameras on SR 97. The feed lists that number as US 97 (1 camera). Pass "US 97".',
    );

    const s97a = findWrongTypeRoutes(parseRouteFilter('SR 97A').routes, records, roadNamesOf);
    expect(s97a).toEqual([{ requested: 'SR 97A', posted: [{ designation: 'US 97A', count: 1 }] }]);
    expect(formatWrongTypeNotice(s97a[0]!, 'camera', 'cameras', { hasOtherFilters: false })).toBe(
      'No cameras on SR 97A. The feed lists that number as US 97A (1 camera). Pass "US 97A".',
    );
    expect(formatWrongTypeNotice(s97a[0]!, 'camera', 'cameras', { hasOtherFilters: true })).toBe(
      'No cameras on SR 97A. The feed lists that number statewide as US 97A (1 camera). Pass "US 97A" (and broaden other filters if none match).',
    );

    const s26 = findWrongTypeRoutes(parseRouteFilter('I-26').routes, records, roadNamesOf);
    expect(s26).toEqual([
      {
        requested: 'I-26',
        posted: [
          { designation: 'SR 26', count: 1 },
          { designation: 'US 26', count: 1 },
        ],
      },
    ]);
    expect(formatWrongTypeNotice(s26[0]!, 'camera', 'cameras')).toBe(
      'No cameras on I-26. The feed lists that number as SR 26 (1 camera) and US 26 (1 camera). Pass "SR 26" or "US 26".',
    );

    const s205 = findWrongTypeRoutes(parseRouteFilter('SR 205').routes, records, roadNamesOf);
    expect(s205).toEqual([{ requested: 'SR 205', posted: [{ designation: 'I-205', count: 1 }] }]);
  });

  it('returns no suggestion when the requested prefix or a bare record already matches', () => {
    const records = [{ roads: ['005'] }, { roads: ['I-5'] }];
    expect(findWrongTypeRoutes(parseRouteFilter('SR 5').routes, records, (r) => r.roads)).toEqual(
      [],
    );
    expect(findWrongTypeRoutes(parseRouteFilter('5').routes, records, (r) => r.roads)).toEqual([]);
  });
});

describe('designationsIn', () => {
  it.each([
    // Names from the live travel-times feed.
    ['Woodinville-Seattle via 90', ['90']],
    ['Woodinville-Seattle via 522 and 5 EL', ['522']],
    ['Bellevue-SR 522 HOV', ['sr-522']],
    ['3A JBLM Main Gate-Lakewood SR512 (NB)', ['sr-512']],
    ['SR14 and 171st Ave to I-205 and I-84 JCT', ['sr-14', 'i-205', 'i-84']],
    ['I-5 SB and 159th to I-84JCT', ['i-5', 'i-84']],
    ['020 SR14 and Cascade Pk to I-205 to I-5 and I-84 JCT', ['sr-14', 'i-205', 'i-5', 'i-84']],
    ['Hazel Dell to I-405-US26', ['i-405', 'us-26']],
    ['I-405-US 26 to Hazel Dell', ['i-405', 'us-26']],
    ['Tualatin OR to Salmon Creek WA - via I-205', ['i-205']],
    ['1A Lacey-Olympia (SB)', []],
    ['Seattle-Everett', []],
    ['Federal Way-SeaTac HOV', []],
    // Alternate route suffixes (whole-word A / AR normalized to "a"), without swallowing other trailing letters.
    ['US 97A to Wenatchee', ['us-97a']],
    ['via 97AR', ['97a']],
    ['I-84JCT', ['i-84']],
    ['US 97 to Bend', ['us-97']],
    ['I-5A', ['i-5a']],
    ['US 97Area to SR 97At', ['us-97', 'sr-97']],
  ] as const)('reads %j as %j', (name, expected) => {
    expect(designationsIn(name)).toEqual(expected);
  });

  it('takes a route type or "via" only as a whole word', () => {
    // "us" ending "bus", "i" ending "taxi", and "via" ending "previa" are not route words.
    expect(designationsIn('Bus 5 to Taxi 7 and Previa 9')).toEqual([]);
    expect(designationsIn('ORE217 to SR-500')).toEqual(['ore-217', 'sr-500']);
  });

  it('finds no designation where a type or "via" carries no number', () => {
    expect(designationsIn('via the I-way to SR Main')).toEqual([]);
  });

  it('folds Unicode dashes before reading written designations (#80)', () => {
    expect(designationsIn('I\u20135 to SR\u2014520 and US\u221226')).toEqual([
      'i-5',
      'sr-520',
      'us-26',
    ]);
  });

  it('reads every designation named against routeMatches', () => {
    // How the travel-times filter uses it: a filter matches a name that writes its route.
    const name = 'Seattle-Redmond via 520 to I-405';
    expect(designationsIn(name).some((d) => routeMatches('SR 520', d))).toBe(true);
    expect(designationsIn(name).some((d) => routeMatches('405', d))).toBe(true);
    expect(designationsIn(name).some((d) => routeMatches('5', d))).toBe(false);
    expect(designationsIn(name).some((d) => routeMatches('20', d))).toBe(false);
  });
});

describe('route reading stays linear on long upstream text', () => {
  /**
   * Corridor names and feed road names are upstream text with no length cap. Each shape doubles
   * from 5,000 to 320,000 characters; none crosses the size where Bun's regex engine changes
   * strategy, so every shape carries the full 64× span.
   */
  const designationShapes: [string, (chars: number) => string][] = [
    ['a route type repeated with no number', (n) => 'i-'.repeat(n / 2)],
    ['one route type before a long separator run', (n) => `i${'-'.repeat(n)}`],
    ['"via" before a long space run', (n) => `via${' '.repeat(n)}`],
    ['"via" repeated with no number', (n) => 'via '.repeat(n / 4)],
    ['overlapping route-type words', (n) => 'sr - us '.repeat(n / 8)],
    ['one long line ending in a break', (n) => `${'x'.repeat(n)}\ny`],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
    ['a designation in every word', (n) => 'I-5 '.repeat(n / 4)],
    ['alternate suffix designations repeated', (n) => 'US 97AR '.repeat(n / 8)],
    ['digits before a long letter run starting with a', (n) => `US 97${'a'.repeat(n)}`],
  ];

  for (const [label, build] of designationShapes) {
    it(`designationsIn: ${label}`, () => expectSubQuadratic(build, designationsIn), 0);
  }

  it('routeMatches: a long road name that is all leading text', () => {
    expect(routeMatches('a'.repeat(50_000), 'I-5')).toBe(false);
    expectSubQuadratic(
      (n) => 'a'.repeat(n),
      (text) => routeMatches('I-5', text),
    );
  }, 0);

  const foldShapes: [string, (chars: number) => string][] = [
    ['all spaces with no dash', (n) => ' '.repeat(n)],
    ['alternating spaced dashes', (n) => ' - '.repeat(n / 3)],
    ['Unicode en-dashes throughout', (n) => '\u2013'.repeat(n)],
    ['one long line ending in a break', (n) => `${'x'.repeat(n)}\ny`],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
  ];
  for (const [label, build] of foldShapes) {
    it(`foldCorridorText: ${label}`, () => expectSubQuadratic(build, foldCorridorText), 0);
  }

  const parseRouteShapes: [string, (chars: number) => string][] = [
    ['repeated zeros before non-letter tail', (n) => `${'0'.repeat(n)}!`],
    ['one prefix before a long separator run and digit', (n) => `i${'-'.repeat(n)}5`],
    ['digits before a long letter run and symbol', (n) => `1${'a'.repeat(n)}!`],
    ['one long line ending in a break', (n) => `${'x'.repeat(n)}\ny`],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
  ];
  for (const [label, build] of parseRouteShapes) {
    it(`parseRoute: ${label}`, () => expectSubQuadratic(build, parseRoute), 0);
  }

  const filterShapes: [string, (chars: number) => string][] = [
    ['repeated separators', (n) => ','.repeat(n)],
    ['repeated "and" words', (n) => 'and '.repeat(n / 4)],
    ['"state" before a long space run with no "route"', (n) => `state${' '.repeat(n)}x`],
    ['"highway" before a long space run with no digits', (n) => `highway${' '.repeat(n)}x`],
    ['overlapping route-type words', (n) => 'sr - us '.repeat(n / 8)],
    ['repeated zeros before non-letter tail', (n) => `${'0'.repeat(n)}!`],
    ['repeated valid route designations', (n) => 'I-5, '.repeat(n / 5)],
    ['one long line ending in a break', (n) => `${'x'.repeat(n)}\ny`],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
  ];
  for (const [label, build] of filterShapes) {
    it(`parseRouteFilter: ${label}`, () => expectSubQuadratic(build, parseRouteFilter), 0);
  }

  const isDesignationShapes: [string, (chars: number) => string][] = [
    ['one prefix before a long dash run and non-digit', (n) => `i${'-'.repeat(n)}x`],
    ['digits before non-letter tail', (n) => `${'1'.repeat(n)}!`],
    ['one long line ending in a break', (n) => `${'x'.repeat(n)}\ny`],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
  ];
  for (const [label, build] of isDesignationShapes) {
    it(`isRouteDesignation: ${label}`, () => expectSubQuadratic(build, isRouteDesignation), 0);
  }

  it('findWrongTypeRoutes: stays linear on long road-name inputs', () => {
    const query = parseRouteFilter('SR 101').routes;
    expectSubQuadratic(
      (n) => `${'a'.repeat(n)} US 101`,
      (road) => findWrongTypeRoutes(query, [{ road }], (r) => [r.road]),
    );
  }, 0);
});
