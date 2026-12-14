/**
 * @fileoverview Shared test harness for tool-level integration tests. Wires
 * every service on the real implementations with a dependency-injected
 * fetcher so handlers can be exercised end-to-end against scripted
 * responses. Canvas is wired with an in-memory `FakeDataCanvas` so the
 * dataframe spillover path runs without pulling in DuckDB.
 *
 * @module tests/tools/_tool-test-helpers
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { timeout } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { resetServerConfig } from '@/config/server-config.js';
import { brapiConnect } from '@/mcp-server/tools/definitions/brapi-connect.tool.js';
import type { BrapiPagination, Fetcher } from '@/services/brapi-client/index.js';
import {
  CALL_DEADLINE_MS,
  initBrapiClient,
  resetBrapiClient,
} from '@/services/brapi-client/index.js';
import {
  initBrapiDialectRegistry,
  resetBrapiDialectRegistry,
} from '@/services/brapi-dialect/index.js';
import { initCanvasBridge, resetCanvasBridge } from '@/services/canvas-bridge/index.js';
import {
  initCapabilityRegistry,
  resetCapabilityRegistry,
} from '@/services/capability-registry/index.js';
import {
  initReferenceDataCache,
  resetReferenceDataCache,
} from '@/services/reference-data-cache/index.js';
import { initServerRegistry, resetServerRegistry } from '@/services/server-registry/index.js';
import { FakeDataCanvas } from '../services/_fake-canvas.js';

export const BASE_URL = 'https://brapi.example.org/brapi/v2';

/** Send aliases and intentionally invalid arguments through validation before canonical input types apply. */
export const runWireContract = runToolContract<Parameters<typeof runToolContract>[0]>;

export const TEST_CONFIG: ServerConfig = {
  defaultApiKeyHeader: 'Authorization',
  datasetTtlSeconds: 86_400,
  loadLimit: 10,
  pageSize: 10,
  maxConcurrentRequests: 4,
  retryMaxAttempts: 0,
  retryBaseDelayMs: 1,
  referenceCacheTtlSeconds: 3_600,
  requestTimeoutMs: 1_000,
  callDeadlineMs: 50_000,
  companionTimeoutMs: 500,
  searchPollTimeoutMs: 5_000,
  searchPollIntervalMs: 1,
  allowPrivateIps: false,
  enableWrites: false,
  genotypeCallsMaxPull: 100_000,
  genotypeMatrixMaxColumns: 10_000,
  canvasDropEnabled: false,
  canvasMaxRows: 10_000,
  canvasQueryTimeoutMs: 30_000,
  sessionIsolation: true,
};

/** Register in the caller's state using the connect tool's own error contract. */
export function connectTestServer(
  ctx: Context,
  input: z.input<typeof brapiConnect.input> = { baseUrl: BASE_URL },
) {
  const { fail, recoveryFor } = createMockContext({ errors: brapiConnect.errors });
  return brapiConnect.handler(brapiConnect.input.parse(input), { ...ctx, fail, recoveryFor });
}

/** Narrow the untyped enrichment bag before inspecting individual warnings. */
export function warningsOf(ctx: Context) {
  return z.array(z.string()).parse(getEnrichment(ctx).warnings);
}

/** Assert a formatter emitted a leading text block before inspecting it. */
export function firstText(blocks: readonly unknown[] | undefined): string {
  return z.object({ type: z.literal('text'), text: z.string() }).parse(blocks?.[0]).text;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function envelope<T>(result: T, pagination?: Partial<BrapiPagination>) {
  return {
    metadata: pagination ? { pagination } : {},
    result,
  };
}

/** BrapiClient dispatches absolute URL strings with request options on every call. */
type ScriptedFetch = (
  url: string,
  timeoutMs: number,
  ctx: Context,
  options: NonNullable<Parameters<Fetcher>[3]>,
) => Promise<Response>;
export type MockFetcher = ReturnType<typeof vi.fn<ScriptedFetch>>;

export function initTestServices(config: ServerConfig = TEST_CONFIG): MockFetcher {
  const fetcher = vi.fn<ScriptedFetch>();
  // Seed BRAPI_PAGE_SIZE in the getServerConfig() singleton so spillToCanvas
  // uses the test-friendly small pageSize rather than the 1000-row production
  // default. Reset first so the lazy cache re-reads from the stubbed env.
  resetServerConfig();
  vi.stubEnv('BRAPI_PAGE_SIZE', String(config.pageSize));
  initBrapiClient(config, (url, timeoutMs, ctx, options) => {
    if (!options) throw new Error('Missing BrAPI request options');
    return fetcher(String(url), timeoutMs, ctx, options);
  });
  initCapabilityRegistry(config);
  initBrapiDialectRegistry();
  initReferenceDataCache(config);
  // Canvas is mandatory at runtime — wire the in-memory fake here so the
  // spillover path runs without pulling in real DuckDB.
  initCanvasBridge(new FakeDataCanvas() as unknown as DataCanvas, config);
  initServerRegistry(config);
  return fetcher;
}

export function resetTestServices(): void {
  resetServerConfig();
  vi.unstubAllEnvs();
  resetBrapiClient();
  resetCapabilityRegistry();
  resetBrapiDialectRegistry();
  resetReferenceDataCache();
  resetServerRegistry();
  resetCanvasBridge();
}

/** Extracts the pathname of a URL passed to the fetcher, without query. */
export function pathnameOf(url: unknown): string {
  return new URL(String(url)).pathname;
}

/**
 * A host that accepts the request and never answers: like `fetchWithTimeout`,
 * settles only by rejecting with `Timeout` at `timeoutMs` or when `signal`
 * aborts. Use as `fetcher.mockImplementation((url, timeoutMs, _ctx, init) => stalledResponse(timeoutMs, init?.signal))`.
 */
export function stalledResponse(timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  return new Promise((_, reject) => {
    const timer = setTimeout(
      () =>
        reject(timeout(`Fetch timed out after ${timeoutMs}ms`, { errorSource: 'FetchTimeout' })),
      timeoutMs,
    );
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/**
 * `ctx` (same state, signal, and logger) as if its call had started long
 * enough ago to leave `remainingMs` of the call deadline.
 */
export function withCallRemaining<T extends { timestamp: string }>(ctx: T, remainingMs: number): T {
  return {
    ...ctx,
    timestamp: new Date(Date.now() - (CALL_DEADLINE_MS - remainingMs)).toISOString(),
  };
}
