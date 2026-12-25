/**
 * @fileoverview Shared upstream-HTTP handling for the WSDOT Traffic and WSF Ferry services.
 * Owns the shared call budget, classified fetch + body read + JSON parse + root-shape check,
 * credential scrubbing, and non-2xx / HTML / auth-error classification so every upstream read
 * across both services enforces identical timeout, retry, and secret-containment guarantees.
 * @module services/wsdot-http
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { withRetry } from '@cyanheads/mcp-ts-core/utils';

/**
 * Total wall-clock budget for every upstream request one tool call makes — each attempt,
 * backoff, and chained request — kept under the 60 s request timeout MCP SDK clients default to,
 * so a slow upstream reaches the caller as this server's classified `Timeout`
 * (`retry_deadline_exceeded`) rather than as a transport timeout.
 */
export const CALL_BUDGET_MS = 50_000;

/** Default per-attempt timeout in milliseconds for a single upstream HTTP fetch and body read. */
export const UPSTREAM_TIMEOUT_MS = 15_000;

/** Expected root JSON shape of a successful upstream API response. */
export type ExpectedJsonShape = 'array' | 'object' | 'string';

/** Compute an epoch-ms deadline from now using {@link CALL_BUDGET_MS}. */
export function callDeadline(budgetMs = CALL_BUDGET_MS): number {
  return Date.now() + budgetMs;
}

/** Env var holding the credential both APIs authenticate with. Named in every access-code error. */
const ACCESS_CODE_ENV = 'WSDOT_ACCESS_CODE';

/** Where an operator registers for a code. */
const REGISTRATION_URL = 'https://wsdot.wa.gov/traffic/api/';

/** Maximum characters of an upstream error body carried into `error.data.body`. */
const BODY_LIMIT = 300;

/** Body that opens as an HTML document. */
const HTML_DOCUMENT = /^\s*<(!DOCTYPE\s+html|html[\s>])/i;

/** WSF names the credential in its rejection body ("…for a developer Access Code…"). */
const NAMES_ACCESS_CODE = /access\s*code/i;

/**
 * `AccessCode=` / `apiaccesscode=` and their value, anywhere in a text blob. Upstream error
 * pages echo the request query string, so any text copied into an error must be scrubbed.
 * The parameter name goes with the value — otherwise an echoed query string reads as the
 * upstream naming the credential as the fault.
 */
const CREDENTIAL_ASSIGNMENT = /\S*access_?code=[^&\s"'<]*/gi;

/** Stand-in left where a credential assignment was removed. */
const REDACTED = '[credential redacted]';

/** Options for {@link assertUpstreamJson}. */
export interface UpstreamCheck {
  /** Response body, already read as text. */
  body: string;
  /** Request URL with the credential-bearing query string removed. */
  endpoint: string;
  /** The upstream response whose body was read into `body`. */
  response: Response;
  /** Display name of the upstream API, used in error messages. */
  service: string;
}

/** Options for {@link fetchUpstreamJson}. */
export interface UpstreamJsonRequest {
  /** Base retry backoff delay in milliseconds. Defaults to `1000`. */
  baseDelayMs?: number;
  /** Request context carrying the caller cancellation signal. */
  ctx: Context;
  /**
   * Epoch ms by which the request (every attempt and backoff) must settle.
   * Defaults to `Date.now() + CALL_BUDGET_MS`.
   */
  deadlineAt?: number;
  /** Expected root JSON type on a successful response (after `onParsed`). */
  expectedShape: ExpectedJsonShape;
  /**
   * Optional hook run on non-2xx responses after reading the body and before
   * {@link assertUpstreamJson} — e.g. WSF's trip-date rejection check on HTTP 400.
   */
  onNonOkBody?: (check: UpstreamCheck) => void;
  /**
   * Optional hook run on HTTP 200 after `JSON.parse` succeeds and before root-shape validation —
   * e.g. WSF's HTTP 200 `{"Message": "..."}` validation error check.
   */
  onParsed?: (parsed: unknown, info: { endpoint: string; status: number }) => void;
  /** Display name of the upstream API, used in error messages and retry operation names. */
  service: string;
  /** Per-attempt timeout ceiling in milliseconds. Defaults to {@link UPSTREAM_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Full request URL including the access code query parameter. */
  url: string;
}

/**
 * Drop the query string — it carries `AccessCode` / `apiaccesscode`. Error payloads, messages,
 * and log fields use this form so the credential never leaves the process.
 */
export function redactUrl(url: string): string {
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

/** Replace any credential assignment inside free text with a placeholder. */
export function scrubCredentials(text: string): string {
  return text.replace(CREDENTIAL_ASSIGNMENT, REDACTED);
}

/** Cap a scrubbed string. Scrubbing runs first so a truncation can never leave a partial
 * credential behind. */
function cap(text: string): string {
  return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text;
}

/**
 * Both APIs authenticate solely with the access code, so a 4xx whose body names the access code —
 * how WSF answers an unregistered one — is a credential problem rather than a bad request, as is
 * any 401/403.
 *
 * @param body - The *scrubbed* body: an echoed request query string must not read as the upstream
 *   naming the credential as the fault.
 */
function rejectsAccessCode(status: number, body: string): boolean {
  if (status === 401 || status === 403) return true;
  return status >= 400 && status < 500 && NAMES_ACCESS_CODE.test(body);
}

function matchesJsonShape(value: unknown, expected: ExpectedJsonShape): boolean {
  switch (expected) {
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'string':
      return typeof value === 'string';
  }
}

function jsonTypeLabel(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Fetch `url` and read its response body as text under a single timeout/cancellation boundary.
 *
 * Network and body-read rejections are re-thrown as classified `McpError`s carrying only
 * `endpoint`: Bun and Node attach the requested URL — access code and all — to network and
 * socket-drop errors as `error.path`, so the raw rejection is never re-thrown, chained as `cause`,
 * or logged. Only its message survives, scrubbed.
 */
async function fetchAndReadText(
  url: string,
  endpoint: string,
  service: string,
  timeoutMs: number,
  ctx: Context,
  retrySignal: AbortSignal,
): Promise<{ body: string; response: Response }> {
  const signal = retrySignal.aborted
    ? retrySignal
    : AbortSignal.any([retrySignal, AbortSignal.timeout(timeoutMs)]);
  try {
    const response = await fetch(url, { signal });
    const body = await response.text();
    return { body, response };
  } catch (cause) {
    if (ctx.signal.aborted) {
      throw timeout(`${service} request cancelled.`, { url: endpoint });
    }
    const name = cause instanceof Error ? cause.name : '';
    if (signal.aborted || name === 'TimeoutError' || name === 'AbortError') {
      throw timeout(`${service} request timed out after ${timeoutMs}ms.`, {
        url: endpoint,
        timeoutMs,
      });
    }
    const detail = scrubCredentials(cause instanceof Error ? cause.message : String(cause));
    throw serviceUnavailable(`${service} request failed: ${detail}`, {
      url: endpoint,
      reason: 'api_unavailable',
    });
  }
}

/**
 * Fetch, read, classify, parse, and root-shape-validate a JSON response from WSDOT/WSF under
 * {@link CALL_BUDGET_MS} (or a caller-supplied shared `deadlineAt`).
 *
 * Transient failures — network errors, mid-body timeouts/drops, HTTP 408/429 and 5xx responses,
 * and empty or truncated/malformed JSON bodies — are retried by `withRetry` within the remaining
 * deadline. Deterministic failures — caller cancellation, `invalid_access_code`, other non-auth
 * 4xx responses, WSF validation rejections, and valid JSON whose root type mismatches
 * `expectedShape` (including `null`) — fail immediately without retrying.
 */
export function fetchUpstreamJson<T>(request: UpstreamJsonRequest): Promise<T> {
  const {
    url,
    service,
    expectedShape,
    ctx,
    deadlineAt = callDeadline(),
    timeoutMs = UPSTREAM_TIMEOUT_MS,
    baseDelayMs = 1000,
    onNonOkBody,
    onParsed,
  } = request;
  const endpoint = redactUrl(url);
  const deadlineMs = Math.max(0, deadlineAt - Date.now());

  return withRetry(
    async ({ signal: retrySignal, remainingMs }) => {
      const attemptTimeoutMs = Math.min(timeoutMs, Math.max(0, remainingMs));
      const { body, response } = await fetchAndReadText(
        url,
        endpoint,
        service,
        attemptTimeoutMs,
        ctx,
        retrySignal,
      );

      // The body is read before any status check: an unregistered access code or rejected trip
      // date comes back in the body of a 400, which a status-first throw would discard unread.
      if (!response.ok) {
        onNonOkBody?.({ body, endpoint, response, service });
      }
      assertUpstreamJson({ body, endpoint, response, service });

      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch (err) {
        const trimmed = body.trim();
        const snippet = cap(scrubCredentials(body).trim());
        const detail = scrubCredentials(err instanceof Error ? err.message : String(err));
        throw serviceUnavailable(
          trimmed === ''
            ? `${service} returned an empty response body.`
            : `${service} returned malformed JSON: ${detail}`,
          {
            url: endpoint,
            status: response.status,
            ...(snippet !== '' && { body: snippet }),
            reason: 'api_unavailable',
          },
        );
      }

      onParsed?.(parsed, { endpoint, status: response.status });

      if (!matchesJsonShape(parsed, expectedShape)) {
        throw serviceUnavailable(
          `${service} returned an unexpected JSON response (${jsonTypeLabel(parsed)}; expected ${expectedShape}).`,
          {
            url: endpoint,
            status: response.status,
            reason: 'api_unavailable',
            retryable: false,
          },
        );
      }

      return parsed as T;
    },
    {
      // Caller-visible: opens the deadline-exceeded message and rides an exhausted error's
      // data.operation, so it names the request, never an internal class or method.
      operation: `${service} request`,
      baseDelayMs,
      signal: ctx.signal,
      deadlineMs,
    },
  );
}

/**
 * Throw unless the response is a JSON success.
 *
 * The body is inspected *before* any status check, because both APIs explain an unregistered
 * access code in the body of a 400: WSDOT Traffic answers `Content-Type: text/html` with
 * `Bad Request`, WSF answers JSON naming the access code. Those become `invalid_access_code`
 * (a server configuration fault, non-retryable); every other non-2xx becomes `api_unavailable`.
 */
export function assertUpstreamJson({ body, endpoint, response, service }: UpstreamCheck): void {
  const contentType = response.headers.get('content-type') ?? '';
  const htmlPage = contentType.includes('text/html');
  const htmlBody = HTML_DOCUMENT.test(body);
  // Success bodies are the hot path and can be large — nothing below touches them.
  if (response.ok && !htmlPage && !htmlBody) return;

  const scrubbed = scrubCredentials(body).trim();
  const snippet = cap(scrubbed);
  const upstream = htmlBody || snippet === '' ? '' : ` Upstream: "${snippet}".`;

  // HTML is how both APIs answer an unregistered access code — WSDOT Traffic pairs it with a 400,
  // and a 2xx login page carries the same meaning. A 5xx HTML page is an outage page: reporting it
  // as a credential fault would blame the operator's config and skip the retry it deserves.
  const htmlAuthPage = response.status < 500 && (htmlPage || htmlBody);

  if (htmlAuthPage || rejectsAccessCode(response.status, scrubbed)) {
    const detail = htmlPage
      ? 'returned an HTML page instead of JSON'
      : htmlBody
        ? 'returned HTML content instead of JSON'
        : `rejected the request with HTTP ${response.status}`;
    throw configurationError(
      `${service} ${detail} — ${ACCESS_CODE_ENV} is missing, invalid, or not registered.${upstream} Register an access code at ${REGISTRATION_URL} and set ${ACCESS_CODE_ENV}.`,
      {
        url: endpoint,
        status: response.status,
        body: snippet,
        reason: 'invalid_access_code',
      },
    );
  }

  if (!response.ok) {
    throw serviceUnavailable(`${service} returned HTTP ${response.status}.${upstream}`, {
      url: endpoint,
      status: response.status,
      body: snippet,
      reason: 'api_unavailable',
      // Most 4xx statuses are deterministic client errors that won't succeed on retry — mark
      // non-retryable so withRetry fails fast (the data.retryable === false opt-out), while
      // leaving transient 408 Request Timeout and 429 Too Many Requests retryable.
      ...(response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429 && { retryable: false }),
    });
  }
}

/**
 * A server-authored phrase naming why a secondary upstream request failed, for degraded notices
 * (e.g. `"WSF answered HTTP 503"`, `"the request timed out"`, `"the request failed"`).
 */
export function upstreamFailureDetail(err: unknown, upstream: string): string {
  if (!(err instanceof McpError)) return 'the request failed';
  if (err.code === JsonRpcErrorCode.Timeout) return 'the request timed out';
  const status = err.data?.status;
  return typeof status === 'number' && status >= 400
    ? `${upstream} answered HTTP ${status}`
    : 'the request failed';
}

/**
 * Rethrow failures on a secondary upstream read that must never degrade silently: caller
 * cancellation, unclassified defects (non-`McpError`), and `invalid_access_code` (server config).
 */
export function assertDegradableUpstreamError(err: unknown, ctx: Context): void {
  if (
    ctx.signal.aborted ||
    !(err instanceof McpError) ||
    err.data?.reason === 'invalid_access_code'
  ) {
    throw err;
  }
}
