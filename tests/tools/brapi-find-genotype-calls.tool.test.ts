/**
 * @fileoverview End-to-end tests for `brapi_find_genotype_calls` — capability
 * gate, sync POST /search/calls happy path, distribution + dataframe spillover,
 * input validation when no filter is supplied, truncation at the deployment
 * pull limit (BRAPI_GENOTYPE_CALLS_MAX_PULL).
 *
 * @module tests/tools/brapi-find-genotype-calls.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brapiFindGenotypeCalls } from '@/mcp-server/tools/definitions/brapi-find-genotype-calls.tool.js';
import type { CallRow } from '@/mcp-server/tools/shared/genotype-calls.js';
import { registerDialect } from '@/services/brapi-dialect/registry.js';
import { getCanvasBridge } from '@/services/canvas-bridge/index.js';
import {
  connectTestServer,
  envelope,
  initTestServices,
  jsonResponse,
  type MockFetcher,
  pathnameOf,
  resetTestServices,
} from './_tool-test-helpers.js';

function call(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    callSetDbId: 'cs-1',
    callSetName: 'TME419',
    variantDbId: 'v-1',
    variantName: 'rs1',
    variantSetDbId: 'vset-1',
    genotype: { values: ['A', 'G'] },
    ...extra,
  };
}

async function connect(fetcher: MockFetcher, calls = ['search/calls']) {
  fetcher.mockImplementation(async (url: string) => {
    const path = pathnameOf(url);
    if (path.endsWith('/serverinfo')) {
      return jsonResponse(
        envelope({
          serverName: 'Test',
          calls: calls.map((service) => ({ service, methods: ['POST'], versions: ['2.1'] })),
        }),
      );
    }
    if (path.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
    return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
  });
  const ctx = createMockContext({ tenantId: 't1', errors: brapiFindGenotypeCalls.errors });
  await connectTestServer(ctx);
  fetcher.mockReset();
  return ctx;
}

describe('brapi_find_genotype_calls tool', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
    vi.unstubAllEnvs();
  });

  it('rejects unfiltered pulls with ValidationError', async () => {
    const ctx = await connect(fetcher);
    await expect(
      brapiFindGenotypeCalls.handler(brapiFindGenotypeCalls.input.parse({}), ctx),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError });
  });

  it('returns rows + distributions for a sync /search/calls response', async () => {
    const ctx = await connect(fetcher);
    const rows = [
      call(),
      call({ variantDbId: 'v-2', variantName: 'rs2' }),
      call({ callSetDbId: 'cs-2', callSetName: 'TMS-30572' }),
    ];
    fetcher.mockResolvedValueOnce(
      jsonResponse(
        envelope({
          data: rows,
          expandHomozygotes: false,
          unknownString: '.',
          sepPhased: '|',
          sepUnphased: '/',
        }),
      ),
    );

    const result = await brapiFindGenotypeCalls.handler(
      brapiFindGenotypeCalls.input.parse({
        variantSetDbId: 'vset-1',
      }),
      ctx,
    );

    expect(getEnrichment(ctx).totalCount).toBe(3);
    expect(getEnrichment(ctx).returnedCount).toBe(3);
    expect(result.distributions.callSetName).toEqual({ TME419: 2, 'TMS-30572': 1 });
    expect(result.distributions.variantName).toEqual({ rs1: 2, rs2: 1 });
    expect(result.callFormatting.unknownString).toBe('.');
    expect(result.callFormatting.sepPhased).toBe('|');
    expect(getEnrichment(ctx).appliedFilters).toHaveProperty('variantSetDbIds', ['vset-1']);
    expect(getEnrichment(ctx).appliedFilters).not.toHaveProperty('germplasmDbIds');
  });

  it('throws ValidationError when the active dialect disables /search/calls', async () => {
    // Register a one-off test dialect that disables `calls`, then pin it via
    // env override. CassavaBase intentionally leaves `calls` enabled, so we
    // need a dedicated dialect to exercise this code path.
    registerDialect({
      id: 'test-disabled-calls',
      disabledSearchEndpoints: new Set(['calls']),
      adaptGetFilters: (_endpoint, filters) => ({
        filters: { ...filters },
        warnings: [],
        dropped: [],
      }),
    });
    vi.stubEnv('BRAPI_DEFAULT_DIALECT', 'test-disabled-calls');
    const ctx = await connect(fetcher);
    await expect(
      brapiFindGenotypeCalls.handler(
        brapiFindGenotypeCalls.input.parse({ variantSetDbId: 'vset-1' }),
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'search_endpoint_disabled', dialectId: 'test-disabled-calls' },
    });
  });

  it('throws ValidationError when /search/calls is not advertised', async () => {
    const ctx = await connect(fetcher, ['studies']);
    await expect(
      brapiFindGenotypeCalls.handler(
        brapiFindGenotypeCalls.input.parse({ variantSetDbId: 'vset-1' }),
        ctx,
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError });
  });
});

describe('brapi_find_genotype_calls inline budget (#66)', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetTestServices();
    vi.unstubAllEnvs();
  });

  /** Answer POST /search/calls synchronously with `rows` on one page; any other host fails the call. */
  function serve(rows: Record<string, unknown>[]): void {
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      if (u.hostname !== 'brapi.example.org' || u.pathname !== '/brapi/v2/search/calls') {
        throw new Error(`unmocked fetch: ${u.href}`);
      }
      return jsonResponse(envelope({ data: rows, unknownString: '.' }));
    });
  }

  async function run(ctx: Context, input: Record<string, unknown>) {
    const definition = {
      ...brapiFindGenotypeCalls,
      handler: (parsed, contractCtx) =>
        brapiFindGenotypeCalls.handler(parsed, { ...contractCtx, state: ctx.state }),
    } satisfies typeof brapiFindGenotypeCalls;
    const result = await runToolContract(definition, input, { context: { tenantId: 't1' } });
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    return { result, structured: result.structuredContent as Record<string, unknown>, text };
  }

  const calls = (n: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, (_, i) =>
      call({ callSetDbId: `cs-${i + 1}`, variantDbId: `v-${i + 1}`, ...extra }),
    );
  /** ~5 KB per call: four fit the 24,000-byte budget. */
  const wide = { genotype: { values: ['A', 'G'], depth: 'd'.repeat(4_800) } };

  const locked = {
    metadata: { status: [{ messageType: 'ERROR', message: 'Variant set is locked' }] },
    result: null,
  };

  it.each(['sync', 'async'])('fails a %s first page with ERROR and no list', async (mode) => {
    const ctx = await connect(fetcher);
    if (mode === 'async')
      fetcher.mockResolvedValueOnce(jsonResponse(envelope({ searchResultsDbId: 'job' }), 202));
    fetcher.mockResolvedValueOnce(jsonResponse(locked));
    const { result, structured, text } = await run(ctx, { variantSetDbIds: ['vset-1'] });
    expect(result.isError).toBe(true);
    expect(structured).toMatchObject({
      error: {
        data: {
          reason: 'upstream_error_status',
          upstreamMessage: 'Variant set is locked',
          recovery: { hint: expect.stringContaining('check access') },
        },
      },
    });
    expect(text).toContain('Variant set is locked');
    expect(text).toContain('check access');
    expect(fetcher).toHaveBeenCalledTimes(mode === 'async' ? 2 : 1);
  });

  it('keeps both lists, warns once for their shared status and identifies the failed poll', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValueOnce(jsonResponse(envelope({ searchResultsDbId: 'job' }), 202));
    for (const page of [0, 1]) {
      fetcher.mockResolvedValueOnce(
        jsonResponse({
          metadata: {
            status: [{ messageType: 'error', message: 'Partial list' }],
            pagination: { currentPage: page, pageSize: 1, totalCount: 3 },
          },
          result: { data: [call({ variantDbId: `v${page}` })] },
        }),
      );
    }
    fetcher.mockResolvedValueOnce(jsonResponse(locked));
    const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1', loadLimit: 1 });
    expect(structured).toMatchObject({
      hasMore: true,
      dataframe: { truncated: true, rowCount: 2 },
      warnings: [
        expect.stringContaining('Partial list'),
        expect.stringMatching(/page 2.*Variant set is locked/),
      ],
    });
    expect(text.match(/Partial list/g)).toHaveLength(1);
    expect(text).toMatch(/page 2.*Variant set is locked/);
  });

  it('does not infer absence from a reported error with an empty list', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValueOnce(jsonResponse({ ...locked, result: { data: [] } }));
    const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });
    expect(structured.warnings).toContainEqual(expect.stringContaining('Variant set is locked'));
    expect(text).not.toContain('No calls matched');
  });

  it('keeps the warning for a malformed page without a reported error', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValueOnce(jsonResponse(envelope(null)));
    const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });
    expect(structured).toMatchObject({ results: [], hasMore: true });
    expect(text).toContain('page 0 did not return a list of calls');
    expect(text).not.toContain('No calls matched');
  });

  it('trims results[] to the byte budget, stages every collected call, and keeps truncated for the pull cap', async () => {
    const ctx = await connect(fetcher);
    serve(calls(8, wide));
    const register = vi.spyOn(getCanvasBridge(), 'registerDataframe');

    const { result, structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });

    expect(result.isError).toBeFalsy();
    expect(Buffer.byteLength(JSON.stringify(structured.results), 'utf8')).toBeLessThanOrEqual(
      24_000,
    );
    expect(structured).toMatchObject({
      returnedCount: 4,
      totalCount: 8,
      shown: 4,
      cap: 1_000,
      truncated: false,
      hasMore: false,
      dataframe: { rowCount: 8 },
    });
    expect(structured.dataframe).not.toHaveProperty('truncated');
    const staged = register.mock.calls[0]![1].rows as Record<string, unknown>[];
    expect(new Set(staged.map((r) => r.callSetDbId)).size).toBe(8);
    expect(structured.notice).toContain('24,000-byte inline budget');
    expect(structured.notice).toContain((structured.dataframe as { tableName: string }).tableName);
    expect(text).toContain('24,000-byte inline budget');
  });

  it('spills to a dataframe, naming loadLimit, when collected calls exceed it before the budget', async () => {
    const ctx = await connect(fetcher);
    serve(calls(25));

    const { structured } = await run(ctx, { variantSetDbId: 'vset-1', loadLimit: 10 });

    expect(structured).toMatchObject({
      totalCount: 25,
      returnedCount: 10,
      shown: 10,
      cap: 10,
      truncated: false,
      dataframe: { rowCount: 25 },
    });
    expect(structured.notice).toContain('loadLimit (10) bound');
  });

  it('sets no shown, cap, or notice and stages nothing inside both bounds', async () => {
    const ctx = await connect(fetcher);
    serve(calls(3));

    const { structured } = await run(ctx, { variantSetDbId: 'vset-1' });

    expect(structured).toMatchObject({ returnedCount: 3, truncated: false, hasMore: false });
    for (const key of ['shown', 'cap', 'notice', 'dataframe']) {
      expect(structured).not.toHaveProperty(key);
    }
  });

  it('keeps truncated and hasMore for the pull cap when every collected call fits inline', async () => {
    vi.stubEnv('BRAPI_GENOTYPE_CALLS_MAX_PULL', '3');
    const ctx = await connect(fetcher);
    serve(calls(5));

    const { structured } = await run(ctx, { variantSetDbId: 'vset-1' });

    expect(structured).toMatchObject({
      returnedCount: 3,
      totalCount: 3,
      truncated: true,
      hasMore: true,
    });
    for (const key of ['shown', 'cap', 'dataframe']) {
      expect(structured).not.toHaveProperty(key);
    }
    // Nothing was staged, so the pull-cap warning names no dataframe.
    const capWarning = (structured.warnings as string[]).find((w) => w.includes('pull limit'));
    expect(capWarning).toBe(
      'Truncated at the pull limit (3 calls): the calls collected up to it are kept. Narrow the filters and re-pull to reach the rest.',
    );
  });

  it('names the truncated dataframe and both dataframe tools when a pull-capped set is staged', async () => {
    vi.stubEnv('BRAPI_GENOTYPE_CALLS_MAX_PULL', '20');
    const ctx = await connect(fetcher);
    serve(calls(25));

    const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1', loadLimit: 5 });

    const tableName = (structured.dataframe as { tableName: string }).tableName;
    expect(structured).toMatchObject({
      truncated: true,
      dataframe: { rowCount: 20, truncated: true },
    });
    expect(structured.notice).toBe(
      `results[] holds the first 5 matched row(s): loadLimit (5) bound. Staged dataframe \`${tableName}\` (20 rows, truncated — warnings says why): list its columns with brapi_dataframe_describe, then query it with brapi_dataframe_query (SQL).`,
    );
    expect(text).toContain(`> ${structured.notice as string}`);
  });

  it.each(['sync', 'async', 'unknown', 'repeat', 'cap', 'short'])(
    'walks server-sized calls pages under %s pagination',
    async (mode) => {
      if (mode === 'cap') vi.stubEnv('BRAPI_GENOTYPE_CALLS_MAX_PULL', '3');
      const ctx = await connect(fetcher);
      const pages: number[] = [];
      fetcher.mockImplementation(async (url, _timeout, _context, init) => {
        if (mode === 'async' && pathnameOf(url).endsWith('/search/calls'))
          return jsonResponse(envelope({ searchResultsDbId: 'job' }), 202);
        const page = Number(
          mode === 'async'
            ? new URL(url).searchParams.get('page')
            : JSON.parse(String(init.body)).page,
        );
        pages.push(page);
        const count = mode === 'short' ? 5 : 6;
        const data = Array.from({ length: Math.min(2, count - page * 2) }, (_, i) =>
          call({ variantDbId: `v${(mode === 'repeat' ? 0 : page) * 2 + i}` }),
        );
        return jsonResponse(
          envelope(
            { data },
            {
              currentPage: page,
              pageSize: mode === 'short' ? data.length : 2,
              ...(mode !== 'unknown' && page === 0 && { totalCount: count }),
            },
          ),
        );
      });
      const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });
      if (mode === 'repeat') {
        expect(structured).toMatchObject({ totalCount: 2, hasMore: true, truncated: false });
        expect(text).toContain('repeated');
      } else if (mode === 'cap') {
        expect(structured).toMatchObject({ totalCount: 3, upstreamTotalCount: 6, truncated: true });
        expect(text).toContain('Upstream total');
      } else {
        expect(pages).toEqual(mode === 'unknown' ? [0, 1, 2, 3] : [0, 1, 2]);
        expect(structured).toMatchObject({ totalCount: mode === 'short' ? 5 : 6, hasMore: false });
        expect(text).toContain('v4');
      }
    },
  );

  /** Two calls a page; `bounds` is what the server claims about each page. */
  const contradicting = {
    'a total below the rows served': {
      pages: 1,
      bounds: () => ({ currentPage: 0, totalCount: 1 }),
    },
    'pages counted from one': {
      pages: 1,
      bounds: (page: number) => ({ currentPage: page + 1, totalCount: 2 }),
    },
    'an unusable page size': { pages: 1, bounds: () => ({ currentPage: 0, pageSize: 0 }) },
    'a second page past the total': {
      pages: 2,
      bounds: (page: number) => ({ currentPage: page, pageSize: 2, totalCount: 3 }),
    },
    'a total that shrinks': {
      pages: 2,
      bounds: (page: number) => ({ currentPage: page, pageSize: 2, totalCount: 6 - page }),
    },
    'a page size that changes': {
      pages: 2,
      bounds: (page: number) => ({ currentPage: page, pageSize: 2 + page, totalCount: 9 }),
    },
  };
  it.each(Object.entries(contradicting))(
    'keeps the calls of a page that reports %s, then stops with a warning',
    async (_label, { pages, bounds }) => {
      const ctx = await connect(fetcher);
      const served: number[] = [];
      fetcher.mockImplementation(async (_url, _timeout, _context, init) => {
        const { page } = JSON.parse(String(init.body)) as { page: number };
        served.push(page);
        const data = [0, 1].map((i) => call({ variantDbId: `v${page * 2 + i}` }));
        return jsonResponse(envelope({ data }, bounds(page)));
      });
      const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });
      expect(served).toHaveLength(pages);
      expect((structured.results as CallRow[]).map((row) => row.variantDbId)).toEqual(
        ['v0', 'v1', 'v2', 'v3'].slice(0, pages * 2),
      );
      expect(structured).toMatchObject({ totalCount: pages * 2, hasMore: true, truncated: false });
      expect(text).toContain(`Genotype-call pull stopped after ${pages * 2} call(s)`);
    },
  );

  it.each([
    ['past the total', { currentPage: 1, pageSize: 2, totalCount: 3 }],
    ['on a shorter last page', { currentPage: 1, pageSize: 1, totalCount: 3 }],
    ['under the first page number', { currentPage: 0, pageSize: 2, totalCount: 6 }],
  ])('counts no call twice when a page repeats an earlier one %s', async (_label, second) => {
    const ctx = await connect(fetcher);
    fetcher.mockImplementation(async (_url, _timeout, _context, init) => {
      const { page } = JSON.parse(String(init.body)) as { page: number };
      const data = [0, 1].map((i) => call({ variantDbId: `v${i}` }));
      return jsonResponse(
        envelope(
          { data: page === 0 ? data : data.slice(0, second.pageSize) },
          page === 0 ? { ...second, currentPage: 0, pageSize: 2 } : second,
        ),
      );
    });
    const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });
    expect((structured.results as CallRow[]).map((row) => row.variantDbId)).toEqual(['v0', 'v1']);
    expect(text).toContain('Genotype-call pull stopped after 2 call(s)');
  });

  it('counts no call twice when a repeated page names neither samples nor variants', async () => {
    const ctx = await connect(fetcher);
    const data = ['0/1', '1/1'].map((genotypeValue) => ({ genotypeValue }));
    fetcher.mockImplementation(async (_url, _timeout, _context, init) => {
      const { page } = JSON.parse(String(init.body)) as { page: number };
      return jsonResponse(envelope({ data }, { currentPage: page, pageSize: 2, totalCount: 3 }));
    });
    const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });
    expect(structured).toMatchObject({ totalCount: 2, results: data });
    expect(text).toContain('Genotype-call pull stopped after 2 call(s)');
  });

  it('warns when the pull cap stops the page walk on a page boundary', async () => {
    vi.stubEnv('BRAPI_GENOTYPE_CALLS_MAX_PULL', '8');
    const ctx = await connect(fetcher);
    fetcher.mockImplementation(async (url: string, _t: number, _c: unknown, init) => {
      const u = new URL(String(url));
      if (u.hostname !== 'brapi.example.org' || u.pathname !== '/brapi/v2/search/calls') {
        throw new Error(`unmocked fetch: ${u.href}`);
      }
      const { page = 0 } = JSON.parse(String((init as RequestInit).body)) as { page?: number };
      return jsonResponse({
        metadata: { pagination: { currentPage: page, totalPages: 3 } },
        result: {
          data: Array.from({ length: 4 }, (_, i) =>
            call({ callSetDbId: `cs-${page}-${i}`, variantDbId: `v-${page}-${i}` }),
          ),
        },
      });
    });

    const { structured } = await run(ctx, { variantSetDbId: 'vset-1' });

    expect(structured).toMatchObject({ totalCount: 8, truncated: true, hasMore: true });
    expect(structured.warnings).toContain(
      'Truncated at the pull limit (8 calls): the calls collected up to it are kept. Narrow the filters and re-pull to reach the rest.',
    );
  });

  it('returns the empty-result notice with no shown or cap', async () => {
    const ctx = await connect(fetcher);
    serve([]);

    const { result, structured } = await run(ctx, { variantSetDbId: 'vset-1' });

    expect(result.isError).toBeFalsy();
    expect(structured).toMatchObject({ returnedCount: 0, results: [] });
    expect(structured.notice).toMatch(/No calls matched/);
    for (const key of ['shown', 'cap', 'dataframe']) {
      expect(structured).not.toHaveProperty(key);
    }
  });

  it.each(['async', 'sync-then-async'])(
    'uses explicit result pagination for a %s search',
    async (mode) => {
      const ctx = await connect(fetcher);
      const queries: string[] = [];
      fetcher.mockImplementation(
        async (url: string, _timeout: number, _context: unknown, init: RequestInit) => {
          const parsed = new URL(url);
          if (parsed.pathname.endsWith('/search/calls')) {
            const { page } = JSON.parse(String(init.body)) as { page: number };
            if (mode === 'sync-then-async' && page === 0) {
              return jsonResponse({
                metadata: { pagination: { currentPage: 0, totalPages: 2 } },
                result: { data: [call({ variantDbId: 'v-0' })] },
              });
            }
            return jsonResponse(envelope({ searchResultsDbId: 'calls-job' }), 202);
          }
          queries.push(parsed.search);
          const page = Number(parsed.searchParams.get('page'));
          return jsonResponse({
            metadata: { pagination: { currentPage: page, totalPages: 2 } },
            result: { data: [call({ variantDbId: `v-${page}` })] },
          });
        },
      );
      const { structured } = await run(ctx, { variantSetDbId: 'vset-1' });
      expect(queries).toEqual(
        mode === 'async'
          ? ['?page=0&pageSize=10000', '?page=1&pageSize=10000']
          : ['?page=1&pageSize=10000'],
      );
      expect(structured.results).toMatchObject([{ variantDbId: 'v-0' }, { variantDbId: 'v-1' }]);
    },
  );

  it('returns scalar values as singleton arrays in both the preview and staged finder rows', async () => {
    const ctx = await connect(fetcher);
    const register = vi.spyOn(getCanvasBridge(), 'registerDataframe');
    serve([
      call({ genotype: { values: '0', depth: '2' } }),
      call({ genotype: { values: '0.5' } }),
      call({ genotype: { values: '0/1' } }),
    ]);
    const { result, structured, text } = await run(ctx, { variantSetDbId: 'vset-1', loadLimit: 1 });
    expect(result.isError).toBeFalsy();
    expect(structured.results).toMatchObject([{ genotype: { values: ['0'], depth: '2' } }]);
    expect(text).toContain(String.raw`genotype={"values":\["0"\],"depth":"2"}`);
    expect(register.mock.calls[0]?.[1].rows).toMatchObject([
      { genotype: { values: ['0'], depth: '2' } },
      { genotype: { values: ['0.5'] } },
      { genotype: { values: ['0/1'] } },
    ]);
  });

  it('retains formatting hints across omitted pages and applies explicit field updates', async () => {
    const ctx = await connect(fetcher);
    const hints = [
      { sepUnphased: '::', sepPhased: '||', unknownString: 'NA', expandHomozygotes: true },
      { sepPhased: '|', expandHomozygotes: false },
      {},
    ];
    fetcher.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/search/calls')) {
        return jsonResponse(envelope({ searchResultsDbId: 'calls-job' }), 202);
      }
      const page = Number(parsed.searchParams.get('page'));
      return jsonResponse({
        metadata: { pagination: { currentPage: page, totalPages: 3 } },
        result: { ...hints[page], data: [call({ variantDbId: `v-${page}` })] },
      });
    });

    const { structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });
    expect(structured.callFormatting).toEqual({
      sepUnphased: '::',
      sepPhased: '|',
      unknownString: 'NA',
      expandHomozygotes: false,
    });
    expect(structured.totalCount).toBe(3);
    expect(text).toContain('sepUnphased: ::');
    expect(text).toContain('unknownString: NA');
    expect(text).toContain('expandHomozygotes: false');
  });

  describe('page walk under the call deadline', () => {
    /**
     * Answer POST /search/calls synchronously, one page per request out of
     * `totalPages`, each page holding `perPage` calls; `onPage` runs before
     * each response.
     */
    function servePages(
      totalPages: number,
      perPage: (page: number) => Record<string, unknown>[],
      onPage: (page: number) => void = () => {},
    ): number[] {
      const served: number[] = [];
      fetcher.mockImplementation(async (url: string, _t: number, _c: unknown, init) => {
        const u = new URL(String(url));
        if (u.hostname !== 'brapi.example.org' || u.pathname !== '/brapi/v2/search/calls') {
          throw new Error(`unmocked fetch: ${u.href}`);
        }
        const { page = 0 } = JSON.parse(String((init as RequestInit).body)) as { page?: number };
        served.push(page);
        onPage(page);
        return jsonResponse({
          metadata: { pagination: { currentPage: page, totalPages } },
          result: { data: perPage(page), unknownString: '.' },
        });
      });
      return served;
    }

    const pageOf = (page: number) =>
      Array.from({ length: 4 }, (_, i) =>
        call({ callSetDbId: `cs-${page}-${i}`, variantDbId: `v-${page}-${i}`, ...wide }),
      );

    it('returns and stages the calls collected before the deadline, marked truncated, with a warning', async () => {
      const ctx = await connect(fetcher);
      let clock = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      // Each page takes 26 s: pages 0 and 1 land, page 2 would start past the 50 s deadline.
      const served = servePages(5, pageOf, () => {
        clock += 26_000;
      });
      const register = vi.spyOn(getCanvasBridge(), 'registerDataframe');

      const { result, structured, text } = await run(ctx, { variantSetDbId: 'vset-1' });

      expect(result.isError).toBeFalsy();
      expect(served).toEqual([0, 1]);
      expect(structured).toMatchObject({
        totalCount: 8,
        returnedCount: 4,
        truncated: false,
        hasMore: true,
        dataframe: { rowCount: 8, truncated: true },
      });
      expect(structured.dataframe).not.toHaveProperty('maxRows');
      const staged = register.mock.calls[0]![1].rows as Record<string, unknown>[];
      expect(new Set(staged.map((r) => r.callSetDbId)).size).toBe(8);
      const warning = (structured.warnings as string[]).find((w) => w.includes('deadline'));
      expect(warning).toMatch(
        /Genotype-call pull stopped after 8 call\(s\): this call's 50 s deadline for upstream requests ran out before page 2/,
      );
      expect(text).toContain('Genotype-call pull stopped after 8 call(s)');
    });

    it('still fails the call when the deadline passes before the first page, with nothing collected', async () => {
      const ctx = await connect(fetcher);
      const served = servePages(5, pageOf);
      const late = new Date(Date.now() + 60_000).getTime();
      vi.spyOn(Date, 'now').mockImplementation(() => late);

      const { result } = await run(ctx, { variantSetDbId: 'vset-1' });

      expect(result.isError).toBe(true);
      expect(served).toEqual([]);
      const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      expect(text).toContain('call_deadline_exceeded');
    });

    it('rejects when the caller cancels between pages instead of returning a partial pull', async () => {
      const ctx = await connect(fetcher);
      const controller = new AbortController();
      servePages(5, pageOf, (page) => {
        if (page === 0) controller.abort();
      });

      await expect(
        brapiFindGenotypeCalls.handler(
          brapiFindGenotypeCalls.input.parse({ variantSetDbId: 'vset-1' }),
          { ...ctx, signal: controller.signal },
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    });
  });
});

describe('brapi_find_genotype_calls variant-set discovery', () => {
  it('names where a variantSetDbId comes from', () => {
    const description = brapiFindGenotypeCalls.input.shape.variantSetDbId.description ?? '';
    expect(description).toContain('brapi_raw_get({ path: "/variantsets" })');
    expect(description).toContain('params.studyDbId');
  });
});
