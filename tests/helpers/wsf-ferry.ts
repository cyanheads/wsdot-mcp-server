/**
 * @fileoverview Shared loader for sanitized live WSF Ferry API captures under
 * `tests/fixtures/wsf-ferry/`, parsed fresh per call so one test cannot mutate another's fixture.
 * @module tests/helpers/wsf-ferry
 */

import { readFileSync } from 'node:fs';

/** Load a sanitized live capture under `tests/fixtures/wsf-ferry/`, parsed fresh per call. */
export function ferryFixture<T>(name: string): T {
  const file = new URL(`../fixtures/wsf-ferry/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}
