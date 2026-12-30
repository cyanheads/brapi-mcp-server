/**
 * @fileoverview End-to-end tests for `brapi_find_observations` — capability
 * gate, distribution computation, dataframe spillover, sparse upstream payloads.
 *
 * @module tests/tools/brapi-find-observations.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, timeout } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brapiFindObservations } from '@/mcp-server/tools/definitions/brapi-find-observations.tool.js';
import { getCanvasBridge } from '@/services/canvas-bridge/index.js';
import {
  connectTestServer,
  envelope,
  initTestServices,
  jsonResponse,
  type MockFetcher,
  pathnameOf,
  resetTestServices,
  warningsOf,
} from './_tool-test-helpers.js';

function obsRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    observationDbId: 'obs-1',
    observationUnitDbId: 'ou-1',
    observationVariableDbId: 'var-1',
    observationVariableName: 'Dry Matter %',
    studyDbId: 's-1',
    studyName: 'Cassava 2022',
    germplasmDbId: 'g-1',
    germplasmName: 'TME419',
    observationLevel: 'plot',
    season: '2022',
    value: '32.4',
    ...extra,
  };
}

async function connect(fetcher: MockFetcher, calls = ['observations'], serverName = 'Test') {
  fetcher.mockImplementation(async (url: string) => {
    const path = pathnameOf(url);
    if (path.endsWith('/serverinfo')) {
      return jsonResponse(
        envelope({
          serverName,
          calls: calls.map((service) => ({ service, methods: ['GET'], versions: ['2.1'] })),
        }),
      );
    }
    if (path.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
    return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
  });
  const ctx = createMockContext({ tenantId: 't1', errors: brapiFindObservations.errors });
  await connectTestServer(ctx);
  fetcher.mockReset();
  return ctx;
}

describe('brapi_find_observations tool', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  it('returns rows + distributions and forwards filters as query params', async () => {
    const ctx = await connect(fetcher);
    const rows = [
      obsRow(),
      obsRow({ observationDbId: 'obs-2', value: '30.1', observationLevel: 'plant' }),
      obsRow({ observationDbId: 'obs-3', germplasmName: 'IITA-CG-25' }),
    ];
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: rows }, { totalCount: rows.length })));

    const result = await brapiFindObservations.handler(
      brapiFindObservations.input.parse({
        studies: ['s-1'],
        variables: ['var-1'],
        germplasm: ['g-1', 'g-2'],
      }),
      ctx,
    );

    expect(getEnrichment(ctx).returnedCount).toBe(3);
    expect(getEnrichment(ctx).totalCount).toBe(3);
    expect(result.distributions.observationVariableName).toEqual({ 'Dry Matter %': 3 });
    expect(result.distributions.observationLevel).toEqual({ plot: 2, plant: 1 });

    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.getAll('studyDbId')).toEqual(['s-1']);
    expect(url.searchParams.getAll('observationVariableDbId')).toEqual(['var-1']);
    expect(fetcher.mock.calls.map(([u]) => new URL(u).searchParams.get('germplasmDbId'))).toEqual([
      'g-1',
      'g-2',
    ]);
  });

  it('handles sparse upstream rows without inventing values', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(
      jsonResponse(envelope({ data: [{ observationDbId: 'obs-only-id' }] }, { totalCount: 1 })),
    );

    const result = await brapiFindObservations.handler(
      brapiFindObservations.input.parse({ studies: ['s-1'] }),
      ctx,
    );

    expect(getEnrichment(ctx).returnedCount).toBe(1);
    expect(result.results[0]?.observationDbId).toBe('obs-only-id');
    // The distribution map is empty because every other field is missing.
    expect(Object.keys(result.distributions.observationVariableName)).toHaveLength(0);
  });

  it('accepts upstream rows with explicit null fields (CassavaBase shape)', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(
      jsonResponse(
        envelope(
          {
            data: [
              {
                observationDbId: 'obs-1',
                observationUnitDbId: null,
                observationVariableDbId: 'var-1',
                observationVariableName: 'Dry Matter %',
                studyDbId: 's-1',
                studyName: null,
                germplasmDbId: 'g-1',
                germplasmName: null,
                observationLevel: null,
                season: null,
                value: '32.4',
                observationTimeStamp: null,
                collector: null,
                uploadedBy: null,
              },
            ],
          },
          { totalCount: 1 },
        ),
      ),
    );

    const result = await brapiFindObservations.handler(
      brapiFindObservations.input.parse({ studies: ['s-1'] }),
      ctx,
    );

    expect(getEnrichment(ctx).returnedCount).toBe(1);
    expect(result.results[0]?.observationTimeStamp).toBeNull();
    expect(result.results[0]?.season).toBeNull();
  });

  it('spills to a canvas dataframe when totalCount exceeds loadLimit', async () => {
    const ctx = await connect(fetcher);
    const all = Array.from({ length: 25 }, (_, i) =>
      obsRow({ observationDbId: `obs-${i + 1}`, value: String(i) }),
    );
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      const page = Number.parseInt(u.searchParams.get('page') ?? '0', 10);
      const pageSize = Number.parseInt(u.searchParams.get('pageSize') ?? '10', 10);
      const slice = all.slice(page * pageSize, page * pageSize + pageSize);
      return jsonResponse(envelope({ data: slice }, { totalCount: all.length }));
    });

    const result = await brapiFindObservations.handler(
      brapiFindObservations.input.parse({ loadLimit: 10 }),
      ctx,
    );

    expect(result.hasMore).toBe(true);
    expect(result.dataframe?.rowCount).toBe(25);
    expect(getEnrichment(ctx).refinementHint).toMatch(
      /^All 25 matched rows are in dataframe `df_[^`]+`: narrow them there with brapi_dataframe_query/,
    );
  });

  it('throws ValidationError when /observations is not advertised', async () => {
    const ctx = await connect(fetcher, ['studies']);
    await expect(
      brapiFindObservations.handler(brapiFindObservations.input.parse({}), ctx),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError });
  });

  it('downcasts plural filters to singular when connected to a CassavaBase server', async () => {
    const ctx = await connect(fetcher, ['observations'], 'CassavaBase');
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [] }, { totalCount: 0 })));

    await brapiFindObservations.handler(
      brapiFindObservations.input.parse({
        studies: ['s-1'],
        germplasm: ['g-1'],
        variables: ['var-1'],
      }),
      ctx,
    );

    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.getAll('studyDbId')).toEqual(['s-1']);
    expect(url.searchParams.getAll('germplasmDbId')).toEqual(['g-1']);
    expect(url.searchParams.getAll('observationVariableDbId')).toEqual(['var-1']);
    expect(url.searchParams.has('studyDbIds')).toBe(false);
    expect(url.searchParams.has('germplasmDbIds')).toBe(false);
    expect(url.searchParams.has('observationVariableDbIds')).toBe(false);
  });

  // The BrAPI Community Test Server's GET /observations honors only the v2.0
  // singular filter names for germplasm / variable / observationUnit; the
  // v2.1 plurals are silently ignored. studyDbId(s) is broken in BOTH forms
  // (singular returns 0 unconditionally, plural is ignored), so the dialect
  // drops it entirely. Locks in the Issue 1 fix.
  it('downcasts germplasm/variable/unit plurals to singular and drops studies on the BrAPI Test Server', async () => {
    const ctx = await connect(fetcher, ['observations'], 'BrAPI Community Test Server');
    fetcher.mockImplementation(async () => jsonResponse(envelope({ data: [] }, { totalCount: 0 })));

    await brapiFindObservations.handler(
      brapiFindObservations.input.parse({
        studies: ['study2'],
        germplasm: ['germplasm1'],
        variables: ['variable1'],
      }),
      ctx,
    );

    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.get('pageSize')).toBe('1'); // The dropped study is not a wire anchor.
    expect(url.searchParams.getAll('germplasmDbId')).toEqual(['germplasm1']);
    expect(url.searchParams.getAll('observationVariableDbId')).toEqual(['variable1']);
    expect(url.searchParams.has('studyDbId')).toBe(false);
    expect(url.searchParams.has('studyDbIds')).toBe(false);
    expect(url.searchParams.has('germplasmDbIds')).toBe(false);
    expect(url.searchParams.has('observationVariableDbIds')).toBe(false);
    expect(warningsOf(ctx).some((w) => /dropped filter 'studyDbIds'/.test(w))).toBe(true);
  });

  // Issue 1 follow-up: when *all* agent-provided filters get dropped by the
  // dialect, fail with `all_filters_dropped` rather than silently widening
  // the query to the unfiltered baseline. The agent gets a typed error with
  // a recovery hint instead of an unfiltered result + warning that's easy
  // to miss.
  it('preflights every unanchored scalar branch before pulling bulk observations', async () => {
    const ctx = await connect(fetcher, ['observations'], 'BrAPI Community Test Server');
    const calls: string[] = [];
    fetcher.mockImplementation(async (url: string) => {
      const params = new URL(url).searchParams;
      const id = params.get('observationVariableDbId');
      calls.push(`${id}/${params.get('pageSize')}`);
      return jsonResponse(
        envelope(
          { data: [{ observationDbId: id }] },
          {
            totalCount: id === 'large' ? 6000 : 1,
          },
        ),
      );
    });
    const result = await brapiFindObservations.handler(
      brapiFindObservations.input.parse({ variables: ['large', 'small'] }),
      ctx,
    );
    expect(calls).toEqual(['large/1', 'small/1', 'small/10']);
    expect(result.results.map((row) => row.observationDbId)).toEqual(['large', 'small']);
    expect(result.hasMore).toBe(true);
    expect(getEnrichment(ctx).warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('exceeded the 5000-row preflight limit')]),
    );
  });

  it('throws all_filters_dropped when every agent filter is dropped by the dialect', async () => {
    const ctx = await connect(fetcher, ['observations'], 'BrAPI Community Test Server');
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [] }, { totalCount: 0 })));

    await expect(
      brapiFindObservations.handler(
        brapiFindObservations.input.parse({ studies: ['study2'] }),
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'all_filters_dropped', dropped: ['studyDbIds'], dialect: 'brapi-test' },
    });
  });

  it('drops observationLevels on the BrAPI Test Server (server silently ignores it)', async () => {
    const ctx = await connect(fetcher, ['observations'], 'BrAPI Community Test Server');
    // Anchor with observationUnits so the preflight skip path is taken (a
    // bare germplasm scope triggers the unscoped-query preflight which
    // double-fetches).
    fetcher.mockImplementation(async () => jsonResponse(envelope({ data: [] }, { totalCount: 0 })));

    await brapiFindObservations.handler(
      brapiFindObservations.input.parse({
        observationUnits: ['observation_unit1'],
        observationLevels: ['plot'],
      }),
      ctx,
    );

    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.getAll('observationUnitDbId')).toEqual(['observation_unit1']);
    expect(url.searchParams.has('observationLevels')).toBe(false);
    expect(url.searchParams.has('observationLevel')).toBe(false);
    expect(warningsOf(ctx).some((w) => /dropped filter 'observationLevels'/.test(w))).toBe(true);
  });

  // An unanchored query (no study / trial / observationUnit / observation) is
  // probed with pageSize=1; above the threshold the bulk pull is skipped and the
  // probe's one row comes back inline, untrimmed, with hasMore for the rest.
  it.each([
    ['germplasm-only', { germplasm: ['g-1'] }, 50_000],
    ['variable-only', { variables: ['var-1'] }, 80_000],
    ['bare', { loadLimit: 200 }, 1_000_000],
  ] as const)(
    'preflights an unscoped %s query and skips the bulk pull above the threshold',
    async (_label, input, total) => {
      const ctx = await connect(fetcher);
      fetcher.mockImplementation(async (url: string) => {
        const u = new URL(String(url));
        const pageSize = Number.parseInt(u.searchParams.get('pageSize') ?? '0', 10);
        if (pageSize === 1) {
          return jsonResponse(envelope({ data: [obsRow()] }, { totalCount: total }));
        }
        throw new Error(`Bulk pull should have been skipped; got pageSize=${pageSize}`);
      });

      const result = await brapiFindObservations.handler(
        brapiFindObservations.input.parse(input),
        ctx,
      );

      expect(fetcher.mock.calls.length).toBe(1);
      expect(result.hasMore).toBe(true);
      expect(result.dataframe).toBeUndefined();
      const enrichment = getEnrichment(ctx);
      expect(enrichment).toMatchObject({
        returnedCount: 1,
        totalCount: 'germplasm' in input ? 1 : total,
      });
      for (const key of ['truncated', 'shown', 'cap']) expect(enrichment).not.toHaveProperty(key);
      const preflight = (enrichment.warnings as string[]).find((w) => w.startsWith('Preflight'));
      expect(preflight).toMatch(new RegExp(`^Preflight detected ${total} observations`));
      expect(preflight).toContain('Bulk pull skipped');
      expect(preflight).toContain('Returning only the 1 row(s) the preflight request returned.');
    },
  );

  it('skips bulk pull and warns when the preflight count probe stalls/fails', async () => {
    const ctx = await connect(fetcher);
    let calls = 0;
    fetcher.mockImplementation(async () => {
      calls += 1;
      throw new Error('upstream stalled');
    });

    const result = await brapiFindObservations.handler(
      brapiFindObservations.input.parse({ variables: ['var-1'] }),
      ctx,
    );

    expect(calls).toBe(1);
    expect(result.hasMore).toBe(true);
    expect(getEnrichment(ctx).returnedCount).toBe(0);
    expect(getEnrichment(ctx).totalCount).toBe(0);
    expect(warningsOf(ctx).some((w) => /Observations preflight count probe stalled/.test(w))).toBe(
      true,
    );
    expect(warningsOf(ctx).join('\n')).toContain('brapi_germplasm_performance');
  });

  it('skips preflight when the query has a study scope', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [obsRow()] }, { totalCount: 1 })));

    await brapiFindObservations.handler(
      brapiFindObservations.input.parse({ studies: ['s-1'], germplasm: ['g-1'] }),
      ctx,
    );

    // Only one HTTP call — the bulk pull, no preflight.
    expect(fetcher.mock.calls.length).toBe(1);
    const url = new URL(String(fetcher.mock.calls[0]![0]));
    // Confirms it was the bulk pull (loadLimit) and not a pageSize=1 preflight.
    expect(url.searchParams.get('pageSize')).not.toBe('1');
    expect(getEnrichment(ctx).returnedCount).toBe(1);
  });

  it('preflights and proceeds when the upstream total fits under the threshold', async () => {
    const ctx = await connect(fetcher);
    let calls = 0;
    fetcher.mockImplementation(async (url: string) => {
      calls += 1;
      const u = new URL(String(url));
      const pageSize = Number.parseInt(u.searchParams.get('pageSize') ?? '0', 10);
      // Preflight returns small total → bulk pull should follow.
      if (pageSize === 1) {
        return jsonResponse(envelope({ data: [obsRow()] }, { totalCount: 50 }));
      }
      const rows = Array.from({ length: 50 }, (_, i) =>
        obsRow({ observationDbId: `obs-${i + 1}` }),
      );
      return jsonResponse(envelope({ data: rows }, { totalCount: 50 }));
    });

    await brapiFindObservations.handler(
      brapiFindObservations.input.parse({ germplasm: ['g-1'] }),
      ctx,
    );

    expect(calls).toBe(2);
    expect(getEnrichment(ctx).returnedCount).toBe(50);
    expect(getEnrichment(ctx).totalCount).toBe(50);
  });

  it('format() renders observation IDs and study/variable names', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [obsRow()] }, { totalCount: 1 })));
    const result = await brapiFindObservations.handler(
      brapiFindObservations.input.parse({ studies: ['s-1'] }),
      ctx,
    );
    const text = (brapiFindObservations.format!(result)[0] as { text: string }).text;
    expect(text).toContain('obs-1');
    expect(text).toContain('Dry Matter %');
    expect(text).toContain('Cassava 2022');
    expect(text).toContain('TME419');
  });
});

describe('brapi_find_observations inline budget (#66)', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetTestServices();
  });

  interface ServeOptions {
    /** Fail with HTTP 500 for walk pages at or past this index. */
    failFromPage?: number;
    /** Serve every row on one page, whatever pageSize or page was asked for. */
    ignorePaging?: boolean;
    /** totalCount to report, when it differs from the rows served. */
    reportedTotal?: number;
  }

  /** Serve a paged /observations list; any other host fails the call. */
  function serve(rows: Record<string, unknown>[], options: ServeOptions = {}): void {
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      if (u.hostname !== 'brapi.example.org' || u.pathname !== '/brapi/v2/observations') {
        throw new Error(`unmocked fetch: ${u.href}`);
      }
      const page = Number.parseInt(u.searchParams.get('page') ?? '0', 10);
      const pageSize = Number.parseInt(u.searchParams.get('pageSize') ?? '10', 10);
      if (options.failFromPage !== undefined && page >= options.failFromPage) {
        return jsonResponse({ error: 'upstream down' }, 500);
      }
      const data = options.ignorePaging
        ? rows
        : rows.slice(page * pageSize, page * pageSize + pageSize);
      return jsonResponse(envelope({ data }, { totalCount: options.reportedTotal ?? rows.length }));
    });
  }

  async function call(ctx: Context, input: Record<string, unknown>) {
    const definition = {
      ...brapiFindObservations,
      handler: (parsed, contractCtx) =>
        brapiFindObservations.handler(parsed, { ...contractCtx, state: ctx.state }),
    } satisfies typeof brapiFindObservations;
    const result = await runToolContract(definition, input, { context: { tenantId: 't1' } });
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    return { result, structured: result.structuredContent as Record<string, unknown>, text };
  }

  /** Observation rows whose JSON runs ~5 KB each: four fit the 24,000-byte budget. */
  const wideRows = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      obsRow({ observationDbId: `obs-${i + 1}`, value: 'v'.repeat(4_800) }),
    );
  const smallRows = (n: number) =>
    Array.from({ length: n }, (_, i) => obsRow({ observationDbId: `obs-${i + 1}` }));
  const resultsBytes = (s: Record<string, unknown>) =>
    Buffer.byteLength(JSON.stringify(s.results), 'utf8');
  const truncationKeys = ['truncated', 'shown', 'cap'] as const;

  it('renders a flat filter trailer with its existing labels and value order', async () => {
    const ctx = await connect(fetcher);
    serve([obsRow()]);
    const { text } = await call(ctx, { studies: ['s-1', 's-2'] });
    expect(text).toContain('**Applied Filters:**\n- **studies:** s-1, s-2');
  });

  it.each(['studies', 'germplasm'])(
    'preserves partial %s results and names the failed anchor',
    async (field) => {
      const ctx = await connect(fetcher, ['observations', 'observationunits'], 'CassavaBase');
      const key = field === 'studies' ? 'studyDbId' : 'germplasmDbId';
      fetcher.mockImplementation(async (url) => {
        const id = new URL(String(url)).searchParams.get(key);
        if (id === 'bad') throw timeout('unavailable');
        const data = [{ [key]: id, observations: [obsRow({ [key]: id, observationDbId: id })] }];
        return jsonResponse(envelope({ data }, { totalCount: 1 }));
      });
      const { result, structured, text } = await call(ctx, { [field]: ['a', 'bad', 'b', 'a'] });
      expect(result.isError).toBeFalsy();
      expect(structured).toMatchObject({
        results: [{ observationDbId: 'a' }, { observationDbId: 'b' }],
        hasMore: true,
        dataframe: { rowCount: 2, truncated: true },
        warnings: expect.arrayContaining([expect.stringContaining('bad')]),
      });
      expect(text).toContain('bad');
      expect(text).toContain('brapi_dataframe_query');
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect((await call(ctx, { [field]: ['bad'] })).result.isError).toBe(true);
    },
  );

  it('bounds simultaneous embedded requests and names every undispatched study at the page ceiling', async () => {
    const ctx = await connect(fetcher, ['observationunits'], 'CassavaBase');
    let active = 0;
    let peak = 0;
    fetcher.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });
    const studies = Array.from({ length: 55 }, (_, i) => `s-${i}`);
    const { structured } = await call(ctx, { studies });
    expect(peak).toBe(4);
    expect(fetcher).toHaveBeenCalledTimes(50);
    expect(structured).toMatchObject({ hasMore: true, results: [] });
    const warnings = (structured.warnings as string[]).join('\n');
    for (const id of studies.slice(50)) expect(warnings).toContain(id);
    expect(warnings).not.toContain('s-49');
  });

  it('rejects invalid dates before contacting the server and validates raw timestamp keys', async () => {
    const ctx = await connect(fetcher);
    for (const args of [
      { timestampFrom: 'not-a-date' },
      { timestampTo: '2025-02-29' },
      { timestampFrom: '2023-04-31T14:00Z' },
      { extraFilters: { observationTimeStampRangeEnd: '2024-10-20T25:00Z' } },
    ]) {
      const { result, text } = await call(ctx, { studies: ['s-1'], ...args });
      expect(result.isError).toBe(true);
      expect(text).toMatch(/ISO 8601/);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  /** One instant, 2020-03-31T11:00:00Z, in each accepted spelling. */
  const sameInstant = [
    '2020-03-31T11:00:00Z',
    '2020-03-31T11:00:00',
    '2020-03-31T11:00:00.000Z',
    '2020-03-31T11:00Z',
    '2020-03-31T11:00',
    '2020-03-31T13:00:00+02:00',
    '2020-03-31T13:00:00+0200',
    '2020-03-31T13:00:00+02',
    '2020-03-31T13:00+0200',
    '2020-03-31T11:00:00+0000',
    '2020-03-31T06:00:00-0500',
    '2020-03-31 11:00:00',
    '2020-03-31 13:00+02',
    '2020-03-31t11:00:00z',
    '2020-03-31 11:00z',
    // SGN appends Z to a stamp that already names its zone.
    '2020-03-31T06:00:00-0500Z',
  ];

  it.each(sameInstant)('reads %s alike as a bound and as a row timestamp', async (stamp) => {
    const ctx = await connect(fetcher, ['observationunits'], 'CassavaBase');
    const stamps = [stamp, '2020-03-31T10:59:59Z', '2020-03-31T11:00:01Z'];
    fetcher.mockImplementation(async () =>
      jsonResponse(
        envelope(
          {
            data: [
              {
                studyDbId: 's-1',
                observations: stamps.map((observationTimeStamp, i) =>
                  obsRow({ observationDbId: String(i), observationTimeStamp }),
                ),
              },
            ],
          },
          { totalCount: 1 },
        ),
      ),
    );
    const { structured, text } = await call(ctx, {
      studies: ['s-1'],
      timestampFrom: stamp,
      timestampTo: stamp,
    });
    expect(structured).toMatchObject({ totalCount: 1, results: [{ observationDbId: '0' }] });
    expect(text).not.toContain('unusable timestamps');
  });

  it.each([
    '2020',
    '2020-03',
    '2020-3-31',
    '20200331',
    '2020-03-31T24:00:00Z',
    '2020-02-30 11:00',
    '2020-03-31T11',
    '2020-03-31T11:00:00+2',
    '2020-03-31T11:00:00+25:00',
    '2020-03-31T11:00:00 UTC',
  ])('rejects %s and names the accepted forms', async (stamp) => {
    const ctx = await connect(fetcher);
    for (const args of [
      { timestampFrom: stamp },
      { extraFilters: { observationTimeStampRangeEnd: stamp } },
    ]) {
      const { result, text } = await call(ctx, { studies: ['s-1'], ...args });
      expect(result.isError).toBe(true);
      expect(text).toContain('2024-02-29T10:30:00Z');
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('includes the whole UTC day and counts only otherwise eligible rows with unverifiable dates', async () => {
    const ctx = await connect(fetcher, ['observationunits'], 'CassavaBase');
    const measurements = [
      '2024-02-29T00:00:00Z',
      '2024-03-01T01:30:00+02:00',
      '2024-03-01T00:00:00Z',
      null,
      '2024-02-30',
      null,
    ];
    fetcher.mockImplementation(async () =>
      jsonResponse(
        envelope(
          {
            data: [
              {
                studyDbId: 's-1',
                observations: measurements.map((observationTimeStamp, i) =>
                  obsRow({
                    observationDbId: String(i),
                    observationTimeStamp,
                    observationVariableDbId: i === 5 ? 'other' : 'v',
                  }),
                ),
              },
            ],
          },
          { totalCount: 1 },
        ),
      ),
    );
    const input = { studies: ['s-1'], variables: ['v'] };
    const { structured, text } = await call(ctx, {
      ...input,
      timestampFrom: '2024-02-29',
      timestampTo: '2024-02-29',
    });
    expect(structured).toMatchObject({
      results: [{ observationDbId: '0' }, { observationDbId: '1' }],
      warnings: expect.arrayContaining([expect.stringMatching(/2 observation.*timestamp/)]),
    });
    expect(text).toContain('2 observation');
    const empty = await call(ctx, { ...input, timestampTo: '2023-01-01' });
    expect(empty.structured.notice).toMatch(/dates.*seasons/i);
    expect(empty.text).not.toContain('No observations matched');
    const control = await call(ctx, input);
    expect(control.structured.results).toHaveLength(5);
    expect(control.text).not.toContain('unusable timestamp');
  });

  /** SGN compares calendar days, reads the bounds only as a pair, and fails on a date-time. */
  it.each([
    [
      'both bounds',
      { timestampFrom: '2024-02-29', timestampTo: '2024-02-29' },
      ['2024-02-28', '2024-03-01'],
      ['start', 'offset'],
    ],
    [
      'a lower bound alone',
      { timestampFrom: '2024-02-29T12:00:00Z' },
      ['2024-02-28', '9999-12-31'],
      ['offset', 'after'],
    ],
    [
      'an upper bound alone',
      { timestampTo: '2024-02-29T12:00:00Z' },
      ['0001-01-01', '2024-03-01'],
      ['before', 'start'],
    ],
    [
      'bounds at the ends of the calendar',
      { timestampFrom: '0001-01-01', timestampTo: '9999-12-31' },
      ['0001-01-01', '9999-12-31'],
      ['before', 'start', 'offset', 'after'],
    ],
  ])(
    'sends SGN whole days for %s and checks the exact times itself',
    async (_l, args, sent, ids) => {
      const ctx = await connect(fetcher, ['observations'], 'CassavaBase');
      const stamps = {
        before: '2024-02-28T23:59:59Z',
        start: '2024-02-29T00:00:00Z',
        offset: '2024-03-01T01:30:00+0200Z',
        after: '2024-03-01T00:00:00Z',
        none: null,
      };
      fetcher.mockImplementation(async () =>
        jsonResponse(
          envelope(
            {
              data: Object.entries(stamps).map(([observationDbId, observationTimeStamp]) =>
                obsRow({ observationDbId, observationTimeStamp }),
              ),
            },
            { totalCount: 5 },
          ),
        ),
      );
      const { structured, text } = await call(ctx, { trials: ['t-1'], ...args });
      const params = new URL(fetcher.mock.calls[0]![0]).searchParams;
      expect([
        params.get('observationTimeStampRangeStart'),
        params.get('observationTimeStampRangeEnd'),
      ]).toEqual(sent);
      expect(
        (structured.results as { observationDbId: string }[]).map((r) => r.observationDbId),
      ).toEqual(ids);
      expect(structured).toMatchObject({
        totalCount: ids.length,
        appliedFilters: {
          upstreamRequests: [
            {
              trialDbId: 't-1',
              observationTimeStampRangeStart: sent[0],
              observationTimeStampRangeEnd: sent[1],
            },
          ],
        },
      });
      const { clientSide } = structured.appliedFilters as { clientSide: Record<string, string> };
      expect(Object.keys(clientSide)).toHaveLength(Object.keys(args).length);
      for (const value of Object.values(clientSide))
        expect(value).toMatch(/T\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(text).toContain('Excluded 1 observation(s) with missing or unusable timestamps');
      for (const id of ids) expect(text).toContain(`id=\`${id}\``);
    },
  );

  it('checks SGN germplasm and times together on every page scanned', async () => {
    const ctx = await connect(fetcher, ['observations'], 'CassavaBase');
    const rows = Array.from({ length: 6 }, (_, i) =>
      obsRow({
        observationDbId: String(i),
        germplasmDbId: i < 4 ? 'g-1' : 'other',
        observationTimeStamp: `2024-02-29T${i % 2 ? '08' : '20'}:00:00Z`,
      }),
    );
    fetcher.mockImplementation(async (url: string) => {
      const params = new URL(url).searchParams;
      const size = Number(params.get('pageSize'));
      const page = Number(params.get('page') ?? 0);
      return jsonResponse(
        envelope({ data: rows.slice(page * size, (page + 1) * size) }, { totalCount: rows.length }),
      );
    });
    const { structured, text } = await call(ctx, {
      trials: ['t-1'],
      germplasm: ['g-1'],
      timestampTo: '2024-02-29T12:00:00Z',
      loadLimit: 2,
    });
    expect(structured).toMatchObject({
      totalCount: 2,
      results: [{ observationDbId: '1' }, { observationDbId: '3' }],
    });
    expect(text).toContain('Germplasm and times checked client-side: 2 matched among 6 of 6');
  });

  it('sends the embedded units request whole days and every other dialect the exact instants', async () => {
    const range = { timestampFrom: '2024-02-29', timestampTo: '2024-02-29' };
    const sentBounds = () => {
      const params = new URL(fetcher.mock.calls[0]![0]).searchParams;
      return [
        params.get('observationTimeStampRangeStart'),
        params.get('observationTimeStampRangeEnd'),
      ];
    };
    const sgn = await connect(fetcher, ['observationunits'], 'CassavaBase');
    fetcher.mockImplementation(async () => jsonResponse(envelope({ data: [] }, { totalCount: 0 })));
    await call(sgn, { studies: ['s-1'], ...range });
    expect(sentBounds()).toEqual(['2024-02-28', '2024-03-01']);

    const spec = await connect(fetcher);
    fetcher.mockImplementation(async () => jsonResponse(envelope({ data: [] }, { totalCount: 0 })));
    const { structured } = await call(spec, { studies: ['s-1'], ...range });
    expect(sentBounds()).toEqual(['2024-02-29T00:00:00.000Z', '2024-02-29T23:59:59.999Z']);
    expect(structured.appliedFilters).toMatchObject({
      observationTimeStampRangeStart: '2024-02-29T00:00:00.000Z',
    });
  });

  it('walks one scoped SGN unit list per germplasm, retaining matching distinct observations', async () => {
    const ctx = await connect(fetcher, ['observations', 'observationunits'], 'CassavaBase');
    const requested: string[][] = [];
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(url);
      const id = u.searchParams.get('germplasmDbId') ?? '';
      const page = u.searchParams.get('page') ?? '';
      requested.push([u.pathname, id, page]);
      const rows =
        id === 'g-1' && page === '0'
          ? Array.from({ length: 10 }, (_, i) => ({
              observationUnitDbId: `empty-${i}`,
              germplasmDbId: id,
              observations: [],
            }))
          : [
              {
                observationUnitDbId: 'ou-1',
                germplasmDbId: id,
                studyDbId: 's-1',
                observations: [
                  { observationDbId: 'obs-0', observationVariableDbId: 'var-1', value: 0 },
                  { observationDbId: 'obs-0', observationVariableDbId: 'var-1', value: 0 },
                  { observationDbId: `obs-${id}`, observationVariableDbId: 'var-1', value: 0 },
                  { observationDbId: 'other', observationVariableDbId: 'var-2', value: 1 },
                ],
              },
            ];
      return jsonResponse(envelope({ data: rows }, { totalCount: id === 'g-1' ? 11 : 1 }));
    });

    const { result, structured, text } = await call(ctx, {
      germplasm: ['g-1', 'g-2', 'g-1'],
      variables: ['var-1'],
      loadLimit: 2,
    });
    expect(result.isError).toBeFalsy();
    expect(requested).toEqual([
      ['/brapi/v2/observationunits', 'g-1', '0'],
      ['/brapi/v2/observationunits', 'g-2', '0'],
      ['/brapi/v2/observationunits', 'g-1', '1'],
    ]);
    expect(structured).toMatchObject({
      totalCount: 3,
      returnedCount: 2,
      hasMore: true,
      results: [
        { observationDbId: 'obs-0', value: '0' },
        { observationDbId: 'obs-g-1', value: '0' },
      ],
      dataframe: { rowCount: 3, totalCount: 3 },
    });
    expect(text).toContain('obs-0');
  });

  it.each([false, true])(
    'follows the reported unit page count (empty last page: %s)',
    async (emptyLastPage) => {
      const ctx = await connect(fetcher, ['observations', 'observationunits'], 'CassavaBase');
      const pages: number[] = [];
      fetcher.mockImplementation(async (url: string) => {
        const page = Number(new URL(url).searchParams.get('page'));
        pages.push(page);
        return jsonResponse({
          metadata: { pagination: { currentPage: page, pageSize: 1, totalPages: 2 } },
          result: {
            data:
              page === 1 && emptyLastPage
                ? []
                : [
                    {
                      observationUnitDbId: `unit-${page}`,
                      germplasmDbId: 'g-1',
                      observations: [{ observationDbId: `obs-${page}`, value: page }],
                    },
                  ],
          },
        });
      });

      const { structured, text } = await call(ctx, { germplasm: ['g-1'] });
      expect(pages).toEqual([0, 1]);
      expect(structured).toMatchObject({
        totalCount: emptyLastPage ? 1 : 2,
        hasMore: emptyLastPage,
        results: emptyLastPage
          ? [{ observationDbId: 'obs-0' }]
          : [{ observationDbId: 'obs-0' }, { observationDbId: 'obs-1' }],
      });
      if (emptyLastPage) expect(text).toContain('page 2 came back empty');
    },
  );

  it('reports nested filters as JSON values and broadens a complete zero-match scan', async () => {
    const ctx = await connect(fetcher, ['observations', 'observationunits'], 'CassavaBase');
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [] }, { totalCount: 0 })));
    const { structured, text } = await call(ctx, {
      studies: ['s-1'],
      observationLevels: ['plant'],
    });
    expect(structured.appliedFilters).toMatchObject({
      upstreamRequests: [{ studyDbId: 's-1', includeObservations: true }],
      clientSide: { studyDbIds: ['s-1'], observationLevels: ['plant'] },
    });
    expect(text).toContain('"studyDbId":"s-1"');
    expect(text).toContain('"includeObservations":true');
    expect(text).toContain('"observationLevels":["plant"]');
    expect(structured.notice).toMatch(/broaden/i);
    expect(text).toMatch(/broaden/i);
  });

  it('matches germplasm before counting, distributing, or staging fallback pages', async () => {
    const ctx = await connect(fetcher);
    serve([
      obsRow({ germplasmDbId: 'other', germplasmName: 'Other' }),
      obsRow({ germplasmDbId: null, germplasmName: 'Unknown' }),
      ...smallRows(2),
    ]);
    const { structured, text } = await call(ctx, {
      studies: ['s-1'],
      germplasm: ['g-1'],
      loadLimit: 1,
    });
    expect(structured).toMatchObject({
      totalCount: 2,
      returnedCount: 1,
      dataframe: { rowCount: 2, totalCount: 2 },
      distributions: { germplasmName: { TME419: 2 } },
    });
    expect(structured.distributions).not.toHaveProperty('germplasmName.Other');
    expect(text).toContain('TME419');
  });

  it('propagates cancellation during the preflight probe', async () => {
    const ctx = await connect(fetcher);
    const controller = new AbortController();
    fetcher.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    await expect(
      brapiFindObservations.handler(brapiFindObservations.input.parse({ germplasm: ['g-1'] }), {
        ...ctx,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('trims results[] to the byte budget and stages every row from the in-memory page', async () => {
    const ctx = await connect(fetcher);
    serve(wideRows(8));
    const register = vi.spyOn(getCanvasBridge(), 'registerDataframe');

    const { result, structured, text } = await call(ctx, { studies: ['s-1'] });

    expect(result.isError).toBeFalsy();
    expect(fetcher.mock.calls.length).toBe(1);
    expect(resultsBytes(structured)).toBeLessThanOrEqual(24_000);
    expect(structured).toMatchObject({
      returnedCount: 4,
      totalCount: 8,
      hasMore: true,
      truncated: true,
      shown: 4,
      cap: 1_000,
      dataframe: { rowCount: 8 },
    });
    const staged = register.mock.calls[0]![1].rows as Record<string, unknown>[];
    expect(new Set(staged.map((r) => r.observationDbId)).size).toBe(8);
    expect(text).toContain('24,000-byte inline budget');
    expect(text).toContain((structured.dataframe as { tableName: string }).tableName);
  });

  it('sets no truncation fields on an empty result', async () => {
    const ctx = await connect(fetcher);
    serve([]);

    const { result, structured } = await call(ctx, { studies: ['s-1'] });

    expect(result.isError).toBeFalsy();
    expect(structured).toMatchObject({ returnedCount: 0, hasMore: false, results: [] });
    expect(structured.notice).toMatch(/No observations matched/);
    for (const key of [...truncationKeys, 'dataframe']) {
      expect(structured).not.toHaveProperty(key);
    }
  });

  it('surfaces a failed walk page as a warning on both surfaces, staging what was fetched', async () => {
    const ctx = await connect(fetcher);
    serve(smallRows(25), { failFromPage: 1 });

    const { structured, text } = await call(ctx, { studies: ['s-1'], loadLimit: 5 });

    expect(structured).toMatchObject({
      returnedCount: 5,
      totalCount: 25,
      hasMore: true,
      dataframe: { rowCount: 10, truncated: true, totalCount: 25 },
    });
    expect((structured.warnings as string[]).join('\n')).toContain(
      'Dataframe walk stopped after 10 of 25 upstream row(s)',
    );
    expect(text).toContain('Dataframe walk stopped after 10 of 25 upstream row(s)');
  });

  it('budgets a skipped-pull preflight page whose upstream ignored pageSize=1, staging it truncated', async () => {
    const ctx = await connect(fetcher);
    serve(wideRows(8), { ignorePaging: true, reportedTotal: 50_000 });

    const { structured, text } = await call(ctx, { germplasm: ['g-1'] });

    expect(fetcher.mock.calls.length).toBe(1);
    expect(resultsBytes(structured)).toBeLessThanOrEqual(24_000);
    expect(structured).toMatchObject({
      returnedCount: 4,
      totalCount: 8,
      hasMore: true,
      truncated: true,
      shown: 4,
      dataframe: { rowCount: 8, truncated: true },
    });
    const preflight = (structured.warnings as string[]).find((w) => w.startsWith('Preflight'));
    expect(preflight).toContain('Returning only the 8 row(s) the preflight request returned.');
    expect(structured.dataframe).not.toHaveProperty('totalCount');
    expect(preflight).not.toContain('1-row preflight');
    expect(text).toContain('Returning only the 8 row(s) the preflight request returned.');
  });
});

describe('brapi_find_observations season labels', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  async function call(ctx: Context, input: Record<string, unknown>) {
    const definition = {
      ...brapiFindObservations,
      handler: (parsed, contractCtx) =>
        brapiFindObservations.handler(parsed, { ...contractCtx, state: ctx.state }),
    } satisfies typeof brapiFindObservations;
    const result = await runToolContract(definition, input, { context: { tenantId: 't1' } });
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    return { structured: result.structuredContent as Record<string, unknown>, text };
  }

  it('labels the distribution and rendered rows by seasonDbId, including a flat row seasonDbId', async () => {
    const ctx = await connect(fetcher);
    const rows = [
      obsRow({ season: { seasonDbId: 'spring_2013', seasonName: 'spring', year: 2013 } }),
      obsRow({ observationDbId: 'obs-2', season: undefined, seasonDbId: 's1' }),
      obsRow({ observationDbId: 'obs-3', season: { seasonDbId: null, year: null } }),
    ];
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: rows }, { totalCount: rows.length })));

    const { structured, text } = await call(ctx, { studies: ['s-1'], seasons: ['spring_2013'] });

    expect(structured.distributions).toMatchObject({ season: { spring_2013: 1, s1: 1 } });
    expect(text).toContain('season=spring_2013');
    expect(text).toContain('season=s1');
    expect((structured.warnings as string[]).join('\n')).not.toMatch(/seasons/);
  });

  it('matches the embedded seasons filter against SGN year-only seasons', async () => {
    const ctx = await connect(fetcher, ['observations', 'observationunits'], 'Sweetpotatobase');
    const child = (id: string, year: string) => ({
      observationDbId: id,
      observationVariableDbId: '77038',
      value: '1',
      season: { season: null, seasonDbId: null, year },
    });
    fetcher.mockResolvedValue(
      jsonResponse(
        envelope(
          {
            data: [
              {
                observationUnitDbId: 'u1',
                studyDbId: '1436',
                germplasmDbId: '43045',
                season: null,
                seasonDbId: null,
                observations: [child('o2009', '2009'), child('o2010', '2010')],
              },
            ],
          },
          { totalCount: 1 },
        ),
      ),
    );

    const { structured, text } = await call(ctx, { studies: ['1436'], seasons: ['2009'] });

    expect(structured).toMatchObject({
      results: [{ observationDbId: 'o2009' }],
      distributions: { season: { '2009': 1 } },
    });
    expect(text).toContain('season=2009');
    expect((structured.warnings as string[]).join('\n')).not.toMatch(/seasons/);
  });
});
