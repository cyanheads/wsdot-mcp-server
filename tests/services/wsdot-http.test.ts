/**
 * @fileoverview Loopback HTTP integration tests for the shared WSDOT/WSF upstream fetch boundary:
 * mid-body stalls, mid-body TCP drops (secret containment), empty/truncated JSON retries,
 * root-shape validation, caller cancellation, WSF HTTP 200 error preservation, and shared 50 s
 * call-budget deadline enforcement across TrafficApiService and FerryApiService.
 * @module tests/services/wsdot-http.test
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_ACCESS_CODE = 'TEST_LOOPBACK_SECRET_81';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ accessCode: TEST_ACCESS_CODE }),
}));

import { FerryApiService } from '@/services/ferry/ferry-service.js';
import { TrafficApiService } from '@/services/traffic/traffic-service.js';
import {
  CALL_BUDGET_MS,
  type ExpectedJsonShape,
  fetchUpstreamJson,
} from '@/services/wsdot-http.js';

type RouteHandler = (req: IncomingMessage, res: ServerResponse, hit: number) => void;

let server: Server;
let baseUrl: string;
let routeHandler: RouteHandler = (_req, res) => {
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Not configured');
};
let requestCount = 0;
const openResponses = new Set<ServerResponse>();

const realFetch = globalThis.fetch;

/** Collect every string representation a log sink, error serializer, or client could see. */
function fullErrorText(err: unknown): string {
  const parts: string[] = [inspect(err, { depth: null, showHidden: true })];
  if (err instanceof Error) {
    parts.push(err.name, err.message, err.stack ?? '');
    if (err.cause !== undefined) {
      parts.push(inspect(err.cause, { depth: null, showHidden: true }));
    }
  }
  try {
    parts.push(JSON.stringify(err));
  } catch {
    // Circular/non-serializable properties already covered by inspect().
  }
  return parts.join('\n');
}

beforeAll(async () => {
  server = createServer((req, res) => {
    requestCount += 1;
    openResponses.add(res);
    res.on('close', () => openResponses.delete(res));
    routeHandler(req, res, requestCount);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  for (const res of openResponses) res.destroy();
  openResponses.clear();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

beforeEach(() => {
  requestCount = 0;
  // Redirect WSDOT host to the local loopback server while keeping the real fetch, real TCP
  // transport, real AbortSignal, and real query string intact.
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const target = rawUrl.replace(/^https:\/\/www\.wsdot\.wa\.gov/, baseUrl);
    return realFetch(target, init);
  });
});

afterEach(() => {
  for (const res of openResponses) res.destroy();
  openResponses.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('fetchUpstreamJson — real loopback HTTP fault injection', () => {
  const endpointUrl = (path = '/Traffic/api/test/GetAsJson') =>
    `${baseUrl}${path}?AccessCode=${TEST_ACCESS_CODE}`;

  it('classifies a mid-body stall under timeoutMs and normalizes deadline expiry to retry_deadline_exceeded', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('[{"MountainPassId": 1');
      // Intentionally stall forever mid-body; afterEach cleans up open responses.
    };

    const err = await fetchUpstreamJson({
      url: endpointUrl(),
      service: 'WSDOT Traffic API',
      expectedShape: 'array',
      ctx: createMockContext(),
      timeoutMs: 80,
      baseDelayMs: 10,
      deadlineAt: Date.now() + 180,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect((err as McpError).data).toMatchObject({ reason: 'retry_deadline_exceeded' });
    expect(requestCount).toBeGreaterThanOrEqual(2);
    expect(fullErrorText(err)).not.toContain(TEST_ACCESS_CODE);
  });

  it('retries a transient mid-body stall and succeeds when the next attempt delivers valid JSON', async () => {
    routeHandler = (_req, res, hit) => {
      if (hit === 1) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
        res.write('[{"MountainPassId": 1');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[{"ok":true}]');
    };

    const data = await fetchUpstreamJson<Array<{ ok: boolean }>>({
      url: endpointUrl(),
      service: 'WSDOT Traffic API',
      expectedShape: 'array',
      ctx: createMockContext(),
      timeoutMs: 80,
      baseDelayMs: 10,
      deadlineAt: Date.now() + 2_000,
    });
    expect(data).toEqual([{ ok: true }]);
    expect(requestCount).toBe(2);
  });

  it('retries a mid-body TCP drop 4x, fails as api_unavailable, and never leaks WSDOT_ACCESS_CODE', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('[{"MountainPassId": 1');
      res.socket?.destroy();
    };

    const err = await fetchUpstreamJson({
      url: endpointUrl(),
      service: 'WSDOT Traffic API',
      expectedShape: 'array',
      ctx: createMockContext(),
      baseDelayMs: 5,
      deadlineAt: Date.now() + 2_000,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data).toMatchObject({
      reason: 'api_unavailable',
      retryAttempts: 4,
      url: `${baseUrl}/Traffic/api/test/GetAsJson`,
    });
    expect(requestCount).toBe(4);
    expect(fullErrorText(err)).not.toContain(TEST_ACCESS_CODE);
  });

  it.each([
    ['empty body', ''],
    ['whitespace-only body', '   \n\t  '],
    ['truncated JSON', '[{"MountainPassId": 1'],
    ['malformed text echoing credential', `not json ?AccessCode=${TEST_ACCESS_CODE}`],
  ])(
    'retries %s 4x and fails as classified api_unavailable without leaking secrets',
    async (_label, body) => {
      routeHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      };

      const err = await fetchUpstreamJson({
        url: endpointUrl(),
        service: 'WSDOT Traffic API',
        expectedShape: 'array',
        ctx: createMockContext(),
        baseDelayMs: 5,
        deadlineAt: Date.now() + 2_000,
      }).catch((e) => e);

      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({
        reason: 'api_unavailable',
        retryAttempts: 4,
        status: 200,
      });
      expect(requestCount).toBe(4);
      expect(fullErrorText(err)).not.toContain(TEST_ACCESS_CODE);
    },
  );

  it('recovers when a truncated JSON body is followed by valid JSON on retry', async () => {
    routeHandler = (_req, res, hit) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(hit === 1 ? '[{"id":' : '[{"id":1}]');
    };

    const data = await fetchUpstreamJson<Array<{ id: number }>>({
      url: endpointUrl(),
      service: 'WSDOT Traffic API',
      expectedShape: 'array',
      ctx: createMockContext(),
      baseDelayMs: 5,
      deadlineAt: Date.now() + 2_000,
    });
    expect(data).toEqual([{ id: 1 }]);
    expect(requestCount).toBe(2);
  });

  it.each<[ExpectedJsonShape, string]>([
    ['array', 'null'],
    ['array', '{}'],
    ['array', '"hello"'],
    ['array', '42'],
    ['object', 'null'],
    ['object', '[]'],
    ['object', '"hello"'],
    ['object', 'true'],
    ['string', 'null'],
    ['string', '{}'],
    ['string', '[]'],
    ['string', '123'],
  ])(
    'rejects valid JSON wrong root shape (expected %s, got %s) without retrying',
    async (expectedShape, body) => {
      routeHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      };

      const err = await fetchUpstreamJson({
        url: endpointUrl(),
        service: 'WSDOT Traffic API',
        expectedShape,
        ctx: createMockContext(),
        baseDelayMs: 5,
        deadlineAt: Date.now() + 2_000,
      }).catch((e) => e);

      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({
        reason: 'api_unavailable',
        retryable: false,
        status: 200,
      });
      expect(requestCount).toBe(1);
    },
  );

  it.each<[ExpectedJsonShape, string, unknown]>([
    ['array', '[]', []],
    ['object', '{}', {}],
    ['string', '"/Date(1790284800913-0700)/"', '/Date(1790284800913-0700)/'],
  ])('accepts valid root shape %s (%s)', async (expectedShape, body, expected) => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    };

    const result = await fetchUpstreamJson({
      url: endpointUrl(),
      service: 'WSDOT Traffic API',
      expectedShape,
      ctx: createMockContext(),
      deadlineAt: Date.now() + 2_000,
    });
    expect(result).toEqual(expected);
  });

  it('preserves caller cancellation mid-body instead of relabelling it as retry_deadline_exceeded', async () => {
    const controller = new AbortController();
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('[{"MountainPassId": 1');
      setTimeout(() => controller.abort(), 30);
    };

    const err = await fetchUpstreamJson({
      url: endpointUrl(),
      service: 'WSDOT Traffic API',
      expectedShape: 'array',
      ctx: createMockContext({ signal: controller.signal }),
      timeoutMs: 2_000,
      deadlineAt: Date.now() + 5_000,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect((err as McpError).message).toBe('WSDOT Traffic API request cancelled.');
    expect((err as McpError).data?.reason).not.toBe('retry_deadline_exceeded');
    expect(requestCount).toBe(1);
  });

  it.each([
    [408, 'Request Timeout'],
    [429, 'Too Many Requests'],
  ])(
    'retries transient HTTP %i and succeeds when the next attempt delivers valid JSON',
    async (status, body) => {
      routeHandler = (_req, res, hit) => {
        if (hit === 1) {
          res.writeHead(status, { 'content-type': 'text/plain' });
          res.end(body);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('[{"ok":true}]');
      };

      const data = await fetchUpstreamJson<Array<{ ok: boolean }>>({
        url: endpointUrl(),
        service: 'WSDOT Traffic API',
        expectedShape: 'array',
        ctx: createMockContext(),
        baseDelayMs: 5,
        deadlineAt: Date.now() + 2_000,
      });
      expect(data).toEqual([{ ok: true }]);
      expect(requestCount).toBe(2);
    },
  );

  it.each([
    [408, 'Request Timeout'],
    [429, 'Too Many Requests'],
  ])(
    'exhausts 4 attempts on persistent HTTP %i as api_unavailable without retryable: false',
    async (status, body) => {
      routeHandler = (_req, res) => {
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(body);
      };

      const err = await fetchUpstreamJson({
        url: endpointUrl(),
        service: 'WSDOT Traffic API',
        expectedShape: 'array',
        ctx: createMockContext(),
        baseDelayMs: 5,
        deadlineAt: Date.now() + 2_000,
      }).catch((e) => e);

      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({
        reason: 'api_unavailable',
        status,
        retryAttempts: 4,
      });
      expect((err as McpError).data?.retryable).not.toBe(false);
      expect(requestCount).toBe(4);
    },
  );

  it.each([
    [400, 'Bad Request'],
    [404, 'Not Found'],
    [422, 'Unprocessable Entity'],
  ])('fails fast in 1 attempt on HTTP %i with retryable: false', async (status, body) => {
    routeHandler = (_req, res) => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(body);
    };

    const err = await fetchUpstreamJson({
      url: endpointUrl(),
      service: 'WSDOT Traffic API',
      expectedShape: 'array',
      ctx: createMockContext(),
      baseDelayMs: 5,
      deadlineAt: Date.now() + 2_000,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data).toMatchObject({
      reason: 'api_unavailable',
      status,
      retryable: false,
    });
    expect(requestCount).toBe(1);
  });

  it('bounds persistent HTTP 429 retries under CALL_BUDGET_MS as retry_deadline_exceeded', async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal('fetch', () => {
      calls += 1;
      vi.setSystemTime(Date.now() + 15_000);
      return Promise.resolve(new Response('Too Many Requests', { status: 429 }));
    });

    const pending = fetchUpstreamJson({
      url: endpointUrl(),
      service: 'WSDOT Traffic API',
      expectedShape: 'array',
      ctx: createMockContext(),
    }).catch((e) => e);
    await vi.runAllTimersAsync();
    const err = await pending;

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect((err as McpError).data).toMatchObject({
      reason: 'retry_deadline_exceeded',
      deadlineMs: CALL_BUDGET_MS,
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(calls).toBeLessThanOrEqual(3);
  });
});

describe('wsdot-http loopback boundary — services end-to-end', () => {
  const traffic = new TrafficApiService({} as never, {} as never);
  const ferry = new FerryApiService({} as never, {} as never);

  it('retries a mid-body TCP drop on TrafficApiService and succeeds on attempt 2', async () => {
    routeHandler = (_req, res, hit) => {
      if (hit === 1) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
        res.write('[{"MountainPassId": 1');
        res.socket?.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ MountainPassId: 1, MountainPassName: 'Snoqualmie Pass' }]));
    };

    const passes = await traffic.getMountainPasses(createMockContext());
    expect(passes).toHaveLength(1);
    expect(requestCount).toBe(2);
  });

  it('never leaks WSDOT_ACCESS_CODE in message, data, cause, or inspect on mid-body TCP drop failure', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"TerminalCombos":[');
      res.socket?.destroy();
    };

    const err = await ferry
      .getSchedule(7, 3, '2026-11-12', false, createMockContext(), Date.now() + 150)
      .catch((e) => e);

    expect(err).toBeInstanceOf(McpError);
    expect(fullErrorText(err)).not.toContain(TEST_ACCESS_CODE);
  });

  it('rejects null on TrafficApiService.getMountainPasses as non-retryable api_unavailable', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('null');
    };

    const err = await traffic.getMountainPasses(createMockContext()).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable', retryable: false });
    expect(requestCount).toBe(1);
  });

  it('rejects {} on TrafficApiService.getMountainPasses as non-retryable api_unavailable', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    };

    const err = await traffic.getMountainPasses(createMockContext()).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable', retryable: false });
    expect(requestCount).toBe(1);
  });

  it('rejects null on FerryApiService.getTerminals and getVesselLocations instead of returning []', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('null');
    };

    const termErr = await ferry.getTerminals(createMockContext()).catch((e) => e);
    expect(termErr).toBeInstanceOf(McpError);
    expect((termErr as McpError).data).toMatchObject({
      reason: 'api_unavailable',
      retryable: false,
    });

    const vesselErr = await ferry.getVesselLocations(createMockContext()).catch((e) => e);
    expect(vesselErr).toBeInstanceOf(McpError);
    expect((vesselErr as McpError).data).toMatchObject({
      reason: 'api_unavailable',
      retryable: false,
    });
    expect(requestCount).toBe(2);
  });

  it('rejects null on FerryApiService.getSchedule as non-retryable api_unavailable', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('null');
    };

    const err = await ferry
      .getSchedule(7, 3, '2026-11-12', false, createMockContext())
      .catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data).toMatchObject({ reason: 'api_unavailable', retryable: false });
    expect(requestCount).toBe(1);
  });

  it('preserves WSF HTTP 200 {"Message"} TripDate rejection even on array endpoints', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          Message:
            "The TripDate 1/1/2099 is not valid. The valid range begins with today's date (9/24/2026).",
        }),
      );
    };

    const err = await ferry.getRoutes('2099-01-01', createMockContext()).catch((e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err as McpError).data).toMatchObject({
      reason: 'invalid_date',
      retryable: false,
      status: 200,
    });
    expect(requestCount).toBe(1);
  });

  it('degrades null terminalcombo in FerryApiService.getFares as unavailable', async () => {
    routeHandler = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url?.includes('/farelineitems/')) {
        res.end(JSON.stringify([{ FareLineItemID: 1, FareLineItem: 'Adult', Amount: 10 }]));
      } else {
        res.end('null');
      }
    };

    const result = await ferry.getFares(
      7,
      3,
      '2026-11-12',
      false,
      createMockContext(),
      Date.now() + CALL_BUDGET_MS,
    );
    expect(result.fares).toHaveLength(1);
    expect(result.combo).toEqual({ kind: 'unavailable', detail: 'the request failed' });
    expect(requestCount).toBe(2);
  });

  it('keeps [] valid on array endpoints', async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    };

    expect(await traffic.getMountainPasses(createMockContext())).toEqual([]);
    expect(await ferry.getTerminals(createMockContext())).toEqual([]);
  });
});

describe('CALL_BUDGET_MS (50 s) enforcement on the ten previously unbounded tools', () => {
  const traffic = new TrafficApiService({} as never, {} as never);
  const ferry = new FerryApiService({} as never, {} as never);

  it('bounds TrafficApiService.getMountainPasses to 50 s and settles as retry_deadline_exceeded', async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal('fetch', () => {
      calls += 1;
      vi.setSystemTime(Date.now() + 15_000);
      return Promise.resolve(new Response('Service Unavailable', { status: 503 }));
    });

    const pending = traffic.getMountainPasses(createMockContext()).catch((e) => e);
    await vi.runAllTimersAsync();
    const err = await pending;

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect((err as McpError).data).toMatchObject({
      reason: 'retry_deadline_exceeded',
      deadlineMs: CALL_BUDGET_MS,
    });
    // Must not run all 4 x 15 s + backoff (~67 s); stops before 4th attempt once 50 s is spent.
    expect(calls).toBeLessThanOrEqual(3);
  });

  it('bounds FerryApiService.getTerminals to 50 s and settles as retry_deadline_exceeded', async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal('fetch', () => {
      calls += 1;
      vi.setSystemTime(Date.now() + 15_000);
      return Promise.resolve(new Response('Service Unavailable', { status: 503 }));
    });

    const pending = ferry.getTerminals(createMockContext()).catch((e) => e);
    await vi.runAllTimersAsync();
    const err = await pending;

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect((err as McpError).data).toMatchObject({
      reason: 'retry_deadline_exceeded',
      deadlineMs: CALL_BUDGET_MS,
    });
    expect(calls).toBeLessThanOrEqual(3);
  });
});
