/**
 * @fileoverview Tests for brapi_germplasm_performance — germplasm existence,
 * study discovery with the dialect-honor cross-check, the study-anchored →
 * germplasm-anchored observation fallback (mirroring the BrAPI test server,
 * which ignores the studyDbId filter on /observations), per-variable
 * aggregation, and the typed error contract.
 *
 * @module tests/tools/brapi-germplasm-performance.tool.test
 */

import { tmpdir } from 'node:os';
import { CanvasRegistry, DataCanvas, DuckdbProvider } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError, timeout } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { brapiDataframeQuery } from '@/mcp-server/tools/definitions/brapi-dataframe-query.tool.js';
import { brapiGermplasmPerformance } from '@/mcp-server/tools/definitions/brapi-germplasm-performance.tool.js';
import { initCanvasBridge } from '@/services/canvas-bridge/index.js';
import {
  connectTestServer,
  envelope,
  firstText,
  initTestServices,
  jsonResponse,
  type MockFetcher,
  pathnameOf,
  resetTestServices,
  stalledResponse,
  TEST_CONFIG,
  withCallRemaining,
} from './_tool-test-helpers.js';

const SERVER_CALLS = [
  { service: 'germplasm', methods: ['GET'], versions: ['2.1'] },
  { service: 'studies', methods: ['GET'], versions: ['2.1'] },
  { service: 'observations', methods: ['GET'], versions: ['2.1'] },
  { service: 'observationunits', methods: ['GET'], versions: ['2.1'] },
];

async function connect(fetcher: MockFetcher) {
  fetcher.mockImplementation(async (url: string) => {
    const path = pathnameOf(url);
    if (path.endsWith('/serverinfo')) {
      return jsonResponse(envelope({ serverName: 'Test', calls: SERVER_CALLS }));
    }
    if (path.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
    return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
  });
  const ctx = createMockContext({ tenantId: 't1', errors: brapiGermplasmPerformance.errors });
  await connectTestServer(ctx);
  fetcher.mockReset();
  return ctx;
}

/** Germplasm1's two replicate observations of variable1 (values 10, 20). */
const GERMPLASM1_OBS = [
  {
    observationDbId: 'o1',
    observationVariableDbId: 'variable1',
    observationVariableName: 'Corn Stalk Height',
    germplasmDbId: 'germplasm1',
    studyDbId: 'study1',
    value: '10',
    season: { seasonName: 'spring', year: 2013, seasonDbId: 'spring_2013' },
  },
  {
    observationDbId: 'o2',
    observationVariableDbId: 'variable1',
    observationVariableName: 'Corn Stalk Height',
    germplasmDbId: 'germplasm1',
    studyDbId: 'study1',
    value: '20',
    season: { seasonName: 'spring', year: 2013, seasonDbId: 'spring_2013' },
  },
];

/**
 * Mock a test-server-like deployment: /studies honors the germplasm filter,
 * /observations ignores studyDbId (returns empty when anchored), and germplasm-
 * anchored /observations returns the rows. `filteredStudiesTotal`/`baselineTotal`
 * drive the dialect-honor cross-check.
 */
function mockServer(
  fetcher: MockFetcher,
  opts: {
    germplasmMissing?: boolean;
    filteredStudiesTotal?: number;
    baselineStudiesTotal?: number;
    obs?: Record<string, unknown>[];
  } = {},
) {
  const obs = opts.obs ?? GERMPLASM1_OBS;
  fetcher.mockImplementation(async (url: string) => {
    const u = new URL(String(url));
    const path = pathnameOf(url);
    if (path.endsWith('/serverinfo')) {
      return jsonResponse(envelope({ serverName: 'Test', calls: SERVER_CALLS }));
    }
    if (path.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
    if (path.includes('/germplasm/')) {
      if (opts.germplasmMissing) return jsonResponse(envelope({}), 404);
      return jsonResponse(envelope({ germplasmDbId: 'germplasm1', germplasmName: 'Germ One' }));
    }
    if (path.endsWith('/studies')) {
      const filtered = u.searchParams.has('germplasmDbIds') || u.searchParams.has('germplasmDbId');
      const total = filtered ? (opts.filteredStudiesTotal ?? 1) : (opts.baselineStudiesTotal ?? 3);
      return jsonResponse(envelope({ data: [{ studyDbId: 'study1' }] }, { totalCount: total }));
    }
    if (path.endsWith('/observationunits')) {
      return jsonResponse(
        envelope(
          {
            data: [
              {
                observationUnitDbId: 'ou1',
                germplasmDbId: 'germplasm1',
                germplasmName: 'Germ One',
                studyDbId: 'study1',
                observations: [],
              },
            ],
          },
          { totalCount: 1 },
        ),
      );
    }
    if (path.endsWith('/observations')) {
      const anchored = u.searchParams.has('studyDbIds') || u.searchParams.has('studyDbId');
      if (anchored) return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
      return jsonResponse(envelope({ data: obs }, { totalCount: obs.length }));
    }
    return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
  });
}

describe('brapi_germplasm_performance tool', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  it('throws germplasm_not_found when the germplasm record is absent (404)', async () => {
    const ctx = await connect(fetcher);
    mockServer(fetcher, { germplasmMissing: true });
    await expect(
      brapiGermplasmPerformance.handler(
        brapiGermplasmPerformance.input.parse({ germplasmDbId: 'germplasm1' }),
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'germplasm_not_found' },
    });
  });

  it('excludes blanks from counts and extrema while preserving raw coverage', async () => {
    const ctx = await connect(fetcher);
    mockServer(fetcher, {
      obs: ['', '10', ' \t', 'red', ' ', ' '].map((value, index) => ({
        ...GERMPLASM1_OBS[0],
        observationDbId: String(index),
        value,
        observationVariableDbId: ['a', 'a', 'a', 'b', 'b', 'c'][index],
      })),
    });
    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({
        germplasmDbId: 'germplasm1',
        studyDbIds: ['study1'],
      }),
      ctx,
    );
    expect(result.perVariable).toMatchObject([
      { n: 1, mean: 10, median: 10, min: '10', max: '10' },
      { n: 1, min: 'red', max: 'red' },
    ]);
    expect(result.perVariable[0]).not.toHaveProperty('sd');
    expect(result.coverage.studies).toMatchObject([{ observationCount: 6 }]);
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toContain('Excluded 4 blank');
  });

  it('keeps finite statistics when sums or squared deviations exceed the numeric range', async () => {
    const ctx = await connect(fetcher);
    mockServer(fetcher, {
      obs: ['1e308', '1e308', '-1e308', '1e308', '-1.5e308', '1.5e308', '-1e-200', '1e-200'].map(
        (value, index) => ({
          ...GERMPLASM1_OBS[0],
          observationDbId: String(index),
          value,
          observationVariableDbId: ['a', 'b', 'c', 'd'][Math.floor(index / 2)],
        }),
      ),
    });
    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({
        germplasmDbId: 'germplasm1',
        studyDbIds: ['study1'],
      }),
      ctx,
    );
    expect(result.perVariable).toMatchObject([
      { mean: 1e308, median: 1e308, sd: 0 },
      { mean: 0, median: 0 },
      { mean: 0, median: 0 },
      { mean: 0, median: 0 },
    ]);
    const [, large, outsideRange, small] = result.perVariable;
    expect.assert(large?.sd !== undefined && small?.sd !== undefined);
    expect(large.sd / 1e308).toBeCloseTo(Math.SQRT2, 12);
    expect(small.sd / 1e-200).toBeCloseTo(Math.SQRT2, 12);
    expect(outsideRange).not.toHaveProperty('sd');
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toContain('standard deviation');
  });

  it('counts the numeric values behind the statistics when text is mixed in', async () => {
    const ctx = await connect(fetcher);
    mockServer(fetcher, {
      obs: ['10', 'NR', '20', '5Orange', 'red', '3'].map((value, index) => ({
        ...GERMPLASM1_OBS[0],
        observationDbId: String(index),
        value,
        observationVariableDbId: ['a', 'a', 'a', 'a', 'b', 'c'][index],
      })),
    });
    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({
        germplasmDbId: 'germplasm1',
        studyDbIds: ['study1'],
      }),
      ctx,
    );
    expect(result.perVariable).toMatchObject([
      { n: 4, numericCount: 2, mean: 15, min: '10', max: '20' },
      { n: 1, min: 'red' },
      { n: 1, mean: 3 },
    ]);
    for (const uniform of result.perVariable.slice(1))
      expect(uniform).not.toHaveProperty('numericCount');
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toContain('n=4 · numericCount=2');
  });

  it('aggregates per-variable stats via the study-anchored → germplasm fallback', async () => {
    const ctx = await connect(fetcher);
    mockServer(fetcher);

    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({ germplasmDbId: 'germplasm1' }),
      ctx,
    );

    expect(result.germplasmName).toBe('Germ One');
    expect(result.studyDbIds).toEqual(['study1']);
    expect(result.studyCount).toBe(1);
    expect(result.perVariable).toHaveLength(1);

    const v = result.perVariable[0]!;
    expect(v.observationVariableDbId).toBe('variable1');
    expect(v.observationVariableName).toBe('Corn Stalk Height');
    expect(v.n).toBe(2);
    expect(v.mean).toBe(15);
    expect(v.median).toBe(15);
    expect(v.min).toBe('10');
    expect(v.max).toBe('20');
    expect(v.sd).toBeCloseTo(7.071, 2); // sample sd of [10,20] = sqrt(50)
    expect(v.studyCount).toBe(1);
    expect(v.studyDbIds).toEqual(['study1']);
    // The seasonDbId, matching brapi_find_observations and the study's own seasons.
    expect(v.seasons).toEqual(['spring_2013']);
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toContain('seasons=spring_2013');
  });

  it('warns when /studies ignores the germplasm filter (filtered total === baseline)', async () => {
    const ctx = await connect(fetcher);
    mockServer(fetcher, { filteredStudiesTotal: 3, baselineStudiesTotal: 3 });

    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({ germplasmDbId: 'germplasm1' }),
      ctx,
    );

    const warning = result.warnings.find((w) => /ignore the germplasm filter on \/studies/.test(w));
    expect(warning).toBeDefined();
    // The pulls are filtered client-side; the warning must not claim they are germplasm-scoped upstream.
    expect(warning).not.toMatch(/germplasm-scoped/);
    // Still aggregates from the per-study pull, filtered to the germplasm.
    expect(result.perVariable).toHaveLength(1);
    expect(result.perVariable[0]?.mean).toBe(15);
  });

  it('restricts aggregation to the requested variables', async () => {
    const ctx = await connect(fetcher);
    mockServer(fetcher, {
      obs: [
        ...GERMPLASM1_OBS,
        {
          observationDbId: 'o3',
          observationVariableDbId: 'variable2',
          observationVariableName: 'Leaf Width',
          germplasmDbId: 'germplasm1',
          studyDbId: 'study1',
          value: '5',
        },
      ],
    });

    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({
        germplasmDbId: 'germplasm1',
        variables: ['variable1'],
      }),
      ctx,
    );

    expect(result.perVariable).toHaveLength(1);
    expect(result.perVariable[0]?.observationVariableDbId).toBe('variable1');
  });

  it('bypasses study discovery (and its cap) when explicit studyDbIds are supplied', async () => {
    const ctx = await connect(fetcher);
    mockServer(fetcher);

    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({
        germplasmDbId: 'germplasm1',
        studyDbIds: ['study1'],
      }),
      ctx,
    );

    // Discovery is skipped entirely — /studies is never queried.
    const studiesCalls = fetcher.mock.calls.filter((c) => pathnameOf(c[0]).endsWith('/studies'));
    expect(studiesCalls).toHaveLength(0);
    // Still aggregates from the supplied study.
    expect(result.studyDbIds).toEqual(['study1']);
    expect(result.perVariable).toHaveLength(1);
    expect(result.perVariable[0]?.observationVariableDbId).toBe('variable1');
  });

  it('names the brapi_find_studies retrieval path when study discovery hits the cap', async () => {
    const ctx = await connect(fetcher);
    // /studies (germplasm-filtered) returns more than STUDY_DISCOVERY_CAP (200)
    // distinct studies in one page, tripping the cap. Observations stay empty so
    // the per-study pulls are cheap — the capped warning text is what we assert.
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      const path = pathnameOf(url);
      if (path.endsWith('/serverinfo')) {
        return jsonResponse(envelope({ serverName: 'Test', calls: SERVER_CALLS }));
      }
      if (path.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
      if (path.includes('/germplasm/')) {
        return jsonResponse(envelope({ germplasmDbId: 'germplasm1', germplasmName: 'Germ One' }));
      }
      if (path.endsWith('/studies')) {
        const filtered =
          u.searchParams.has('germplasmDbIds') || u.searchParams.has('germplasmDbId');
        if (filtered) {
          const data = Array.from({ length: 250 }, (_, i) => ({ studyDbId: `study-${i}` }));
          return jsonResponse(envelope({ data }, { totalCount: 250 }));
        }
        return jsonResponse(envelope({ data: [{ studyDbId: 'study-0' }] }, { totalCount: 999 }));
      }
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });

    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({ germplasmDbId: 'germplasm1' }),
      ctx,
    );

    const warnings = result.warnings.join('\n');
    expect(warnings).toContain('Study discovery capped at 200');
    expect(warnings).toContain('brapi_find_studies');
    expect(warnings).toContain('extraFilters.germplasmDbIds');
    expect(warnings).toContain('studyDbIds');
  });

  it('aggregates across multiple studies under concurrent fetch — deterministic across runs', async () => {
    const ctx = await connect(fetcher);
    // germplasm1 observed for variable1 in two studies (values 10, 20). The
    // germplasm-anchored /observations pull returns both rows; each study
    // iteration filters to its own studyDbId, so the aggregate combines both.
    mockServer(fetcher, {
      obs: [
        {
          observationDbId: 'o1',
          observationVariableDbId: 'variable1',
          observationVariableName: 'Corn Stalk Height',
          germplasmDbId: 'germplasm1',
          studyDbId: 'study1',
          value: '10',
        },
        {
          observationDbId: 'o2',
          observationVariableDbId: 'variable1',
          observationVariableName: 'Corn Stalk Height',
          germplasmDbId: 'germplasm1',
          studyDbId: 'study2',
          value: '20',
        },
      ],
    });

    const run = () =>
      brapiGermplasmPerformance.handler(
        brapiGermplasmPerformance.input.parse({
          germplasmDbId: 'germplasm1',
          studyDbIds: ['study1', 'study2'],
        }),
        ctx,
      );
    const a = await run();
    const b = await run();

    expect(a.studyDbIds).toEqual(['study1', 'study2']);
    expect(a.studyCount).toBe(2);
    expect(a.perVariable).toHaveLength(1);
    expect(a.perVariable[0]?.n).toBe(2);
    expect(a.perVariable[0]?.mean).toBe(15);
    expect(a.perVariable[0]?.studyDbIds).toEqual(['study1', 'study2']);
    // Each call registers a fresh table. Its schema and the complete summary remain deterministic.
    expect(a.dataframe?.rowCount).toBe(2);
    expect(b.dataframe?.columns).toEqual(a.dataframe?.columns);
    expect(b.dataframe?.rowCount).toBe(2);
    expect(b.dataframe?.tableName).not.toBe(a.dataframe?.tableName);
    expect({ ...b, dataframe: undefined }).toEqual({ ...a, dataframe: undefined });
  });
});

// ---------------------------------------------------------------------------
// Observation pull — page walk (#61) and failure contract (#62)
// ---------------------------------------------------------------------------

const HOST = 'brapi.example.org';

/**
 * Study 139 as Breedbase serves it: 1,427 observations whose `/observations`
 * endpoint ignores `germplasmDbId`; germplasm 38884's three rows sit at 1-based
 * positions 1,392–1,394, on the second 1,000-row page.
 */
function study139Rows(): Record<string, unknown>[] {
  const target = [
    ['70666', 'dry matter content percentage', '28.2'],
    ['70773', 'fresh shoot weight', '1.5'],
    ['70741', 'fresh root weight', '1.94'],
  ] as const;
  return Array.from({ length: 1427 }, (_, i) => {
    const t = target[i + 1 - 1392];
    return {
      observationDbId: `o${i}`,
      observationVariableDbId: t ? t[0] : '70666',
      observationVariableName: t ? t[1] : 'dry matter content percentage',
      germplasmDbId: t ? '38884' : `g${i % 300}`,
      studyDbId: '139',
      value: t ? t[2] : '1',
    };
  });
}

/**
 * An upstream holding germplasm 38884 whose `/observations` honors only
 * `page` / `pageSize`. `onObservations` may throw to simulate a failure; it
 * receives the request URL.
 */
function mockPagedServer(
  fetcher: MockFetcher,
  rows: Record<string, unknown>[],
  onObservations?: (u: URL) => void,
) {
  fetcher.mockImplementation(async (url: string) => {
    const u = new URL(String(url));
    if (u.hostname !== HOST) throw new Error(`Unmocked request: ${u.toString()}`);
    if (u.pathname.includes('/germplasm/')) {
      return jsonResponse(envelope({ germplasmDbId: '38884', germplasmName: 'TMEB419' }));
    }
    if (u.pathname.endsWith('/observations')) {
      onObservations?.(u);
      const pageSize = Number(u.searchParams.get('pageSize'));
      const page = Number(u.searchParams.get('page') ?? '0');
      return jsonResponse(
        envelope(
          { data: rows.slice(page * pageSize, (page + 1) * pageSize) },
          { totalCount: rows.length },
        ),
      );
    }
    return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
  });
}

describe('brapi_germplasm_performance observation pull', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices({ ...TEST_CONFIG, pageSize: 1000 });
  });

  afterEach(() => {
    resetTestServices();
  });

  describe('DuckDB study summaries', () => {
    let ctx: Awaited<ReturnType<typeof connect>>;
    let canvas: DataCanvas;
    beforeEach(async () => {
      ctx = await connect(fetcher);
      const provider = new DuckdbProvider({
        exportRootPath: tmpdir(),
        tempRootPath: tmpdir(),
        memoryLimitMb: 256,
        defaultRowLimit: 10000,
        schemaSniffRows: 100,
      });
      canvas = new DataCanvas(
        provider,
        new CanvasRegistry(provider, {
          absoluteCapMs: 600000,
          maxCanvasesPerTenant: 10,
          sweeperIntervalMs: 0,
          ttlMs: 600000,
        }),
      );
      const bridge = initCanvasBridge(canvas, TEST_CONFIG);
      await bridge.getInstance(ctx);
    });
    afterEach(async () => {
      await canvas.shutdown(ctx);
    });
    it.each([
      ['8', '10', 8, 10],
      ['8.8394', '10.2427', 8.8394, 10.2427],
      ['red', 'blue', null, null],
    ] as const)('stages DOUBLE extrema for %s and %s', async (a, b, min, max) => {
      mockPagedServer(
        fetcher,
        [a, b].map((value, i) => ({
          germplasmDbId: '38884',
          observationVariableDbId: 'v',
          studyDbId: String(i),
          value,
        })),
      );
      const result = await brapiGermplasmPerformance.handler(
        brapiGermplasmPerformance.input.parse({
          germplasmDbId: '38884',
          studyDbIds: ['0', '1'],
        }),
        ctx,
      );
      expect.assert(result.dataframe);
      const table = result.dataframe.tableName;
      const sql = `SELECT typeof(min) AS tmin, typeof(max) AS tmax, min(min) OVER () AS lo, max(max) OVER () AS hi, studyDbId FROM ${table} ORDER BY max DESC, studyDbId LIMIT 1`;
      const query = await brapiDataframeQuery.handler(brapiDataframeQuery.input.parse({ sql }), {
        ...createMockContext({ tenantId: 't1', errors: brapiDataframeQuery.errors }),
        state: ctx.state,
      });
      expect(query.rows).toEqual([
        { tmin: 'DOUBLE', tmax: 'DOUBLE', lo: min, hi: max, studyDbId: max === null ? '0' : '1' },
      ]);
    });

    it('retrieves study IDs, multiple seasons and per-site statistics through DuckDB', async () => {
      const ids = Array.from({ length: 11 }, (_, i) => String(i + 10));
      const base = {
        germplasmDbId: '38884',
        observationVariableName: 'Height',
        observationVariableDbId: 'height',
        locationName: 'Farm',
        locationDbId: 'site',
        studyName: 'Trial',
        season: 'Spring',
        value: '0',
      };
      mockPagedServer(fetcher, [
        ...ids.map((studyDbId) => ({ ...base, studyDbId })),
        ...ids.slice(0, 10).map((studyDbId) => ({
          ...base,
          studyDbId,
          observationVariableDbId: 'color',
          observationVariableName: null,
          value: 'red',
        })),
        { ...base, studyDbId: '10', value: 12, locationName: 'Other', season: 'Fall' },
        { ...base, studyDbId: '10', value: ' ' },
      ]);
      const run = await runToolContract<typeof brapiGermplasmPerformance>(
        {
          ...brapiGermplasmPerformance,
          handler: (input, c) =>
            brapiGermplasmPerformance.handler(input, { ...c, state: ctx.state }),
        },
        { germplasmDbId: '38884', studyDbIds: [...ids, 'missing'] },
        { context: { tenantId: 't1' } },
      );
      const output = brapiGermplasmPerformance.output.parse(run.structuredContent);
      expect(output).toMatchObject({
        studyDbIds: ids,
        coverage: {
          partial: false,
          counts: { contributed: 11, empty: 1, partial: 0, failed: 0, unprocessed: 0 },
          studies: [{ studyDbId: 'missing', status: 'empty' }],
        },
        perVariable: [
          { studyDbIds: ids.slice(0, 10), n: 10, min: 'red' },
          { n: 12, mean: 1, median: 0, studyCount: 11 },
        ],
        dataframe: { rowCount: 21 },
      });
      expect(output.perVariable[1]).not.toHaveProperty('studyDbIds');
      const table = output.dataframe!.tableName;
      const text = JSON.stringify(run.content);
      for (const token of [
        table,
        'contributed=11',
        'empty=1',
        '11 contributing / 12 known',
        'missing: empty',
        'SELECT studyDbId',
        'ORDER BY locationName',
        'n=12',
        'Excluded 1 blank',
      ])
        expect(text).toContain(token);
      expect(run.structuredContent).toHaveProperty(
        'notice',
        expect.stringContaining('SELECT studyDbId'),
      );
      const query = async (sql: string) =>
        (
          await brapiDataframeQuery.handler(brapiDataframeQuery.input.parse({ sql }), {
            ...createMockContext({ tenantId: 't1', errors: brapiDataframeQuery.errors }),
            state: ctx.state,
          })
        ).rows;
      const sql = `SELECT * FROM ${table} WHERE observationVariableDbId='height' ORDER BY studyDbId`;
      const rows = await query(sql);
      expect(rows.map((row) => row.studyDbId)).toEqual(ids);
      expect(rows[0]).toMatchObject({
        studyName: 'Trial',
        locationName: null,
        locationDbId: 'site',
        observationVariableName: 'Height',
        mean: '6',
        n: '2',
        numericCount: '2',
        median: '6',
        min: 0,
        max: 12,
        minText: null,
        maxText: null,
        seasons: '["Fall","Spring"]',
      });
      expect(Number(rows[0]?.sd)).toBeCloseTo(8.485);
      expect(rows[1]).toMatchObject({ mean: '0', sd: null, locationName: 'Farm' });
      expect(await query(`${sql} LIMIT 1 OFFSET 11`)).toEqual([]);
      expect(
        await query(
          `SELECT mean, min, minText, maxText, numericCount, observationVariableName FROM ${table} WHERE observationVariableDbId='color' LIMIT 1`,
        ),
      ).toEqual([
        {
          mean: null,
          min: null,
          minText: 'red',
          maxText: 'red',
          numericCount: '0',
          observationVariableName: null,
        },
      ]);
    });
  });

  it('reports partial coverage and counts repeated IDs only once', async () => {
    const ctx = await connect(fetcher);
    mockPagedServer(
      fetcher,
      ['a', 'b', 'b', 'c'].map((observationDbId, i) => ({
        observationDbId,
        germplasmDbId: '38884',
        observationVariableDbId: 'v',
        studyDbId: 's',
        value: String(i),
      })),
    );
    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({
        germplasmDbId: '38884',
        studyDbIds: ['s'],
      }),
      ctx,
    );
    expect(result.perVariable).toMatchObject([{ n: 3, mean: 4 / 3 }]);
    expect(result.dataframe?.truncated).toBe(true);
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toContain('repeated observation');
  });

  it('retains raw study membership without materializing all-blank measurements', async () => {
    const ctx = await connect(fetcher);
    mockPagedServer(fetcher, [
      { studyDbId: 's', germplasmDbId: '38884', observationVariableDbId: 'v', value: ' ' },
    ]);
    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({ germplasmDbId: '38884', studyDbIds: ['s'] }),
      ctx,
    );
    expect(result).toMatchObject({
      studyDbIds: ['s'],
      perVariable: [],
      coverage: { counts: { contributed: 1 } },
    });
    expect(result.dataframe).toBeUndefined();
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toContain(
      'No nonblank measurements collected',
    );
  });

  it('honors an explicit lower per-study limit in coverage and text', async () => {
    const ctx = await connect(fetcher);
    mockPagedServer(fetcher, study139Rows());
    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({
        germplasmDbId: '38884',
        studyDbIds: ['139'],
        loadLimit: 1,
      }),
      ctx,
    );
    expect(result.coverage).toMatchObject({
      partial: true,
      counts: { partial: 1, contributed: 0 },
      studies: [{ status: 'partial', observationCount: 1 }],
    });
    expect(result.dataframe).toMatchObject({ truncated: true, rowCount: 1 });
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toContain('partial=1');
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toContain('loadLimit (1)');
    expect(
      brapiGermplasmPerformance.input.safeParse({ germplasmDbId: '38884', loadLimit: 0 }).success,
    ).toBe(false);
  });

  it("aggregates rows past the first page, and only the requested study's, when /observations ignores every filter", async () => {
    const ctx = await connect(fetcher);
    const other = {
      observationDbId: 'oOther',
      observationVariableDbId: '70666',
      observationVariableName: 'dry matter content percentage',
      germplasmDbId: '38884',
      studyDbId: 'sOther',
      value: '99',
    };
    mockPagedServer(fetcher, [other, ...study139Rows()]);

    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({ germplasmDbId: '38884', studyDbIds: ['139'] }),
      ctx,
    );

    const parsed = brapiGermplasmPerformance.output.parse(result);
    expect(parsed.studyDbIds).toEqual(['139']);
    expect(
      parsed.perVariable.map((v) => [v.observationVariableDbId, v.n, v.mean, v.studyDbIds]),
    ).toEqual([
      ['70666', 1, 28.2, ['139']],
      ['70741', 1, 1.94, ['139']],
      ['70773', 1, 1.5, ['139']],
    ]);
    expect(parsed.warnings.some((w) => /stopped after/.test(w))).toBe(false);
    expect(firstText(brapiGermplasmPerformance.format?.(result))).toMatch(
      /studies: 1 · variables: 3/,
    );
  });

  it('warns with rows scanned vs totalCount when a later page fails', async () => {
    const ctx = await connect(fetcher);
    mockPagedServer(fetcher, study139Rows(), (u) => {
      if (u.searchParams.get('page') === '1') {
        throw new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Fetch failed. Status: 502', {
          status: 502,
          errorSource: 'FetchHttpError',
        });
      }
    });

    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({ germplasmDbId: '38884', studyDbIds: ['139'] }),
      ctx,
    );

    expect(result.perVariable).toHaveLength(0);
    const warning = result.warnings.find((w) => w.startsWith("Study '139'"));
    expect(warning).toMatch(/1000 of 1427 rows/);
    expect(warning).toMatch(/502/);
  });

  it('a first-page timeout is a per-study failure warning, not an empty study', async () => {
    const ctx = await connect(fetcher);
    mockPagedServer(fetcher, study139Rows(), (u) => {
      throw timeout(`Fetch GET ${u.toString()} timed out.`, { errorSource: 'FetchTimeout' });
    });

    const result = await brapiGermplasmPerformance.handler(
      brapiGermplasmPerformance.input.parse({ germplasmDbId: '38884', studyDbIds: ['139'] }),
      ctx,
    );

    expect(result.studyDbIds).toEqual([]);
    expect(result.warnings.some((w) => w.startsWith("Study '139': observation pull failed"))).toBe(
      true,
    );
    expect(result.warnings.some((w) => /No observations found/.test(w))).toBe(false);
  });

  it('a caller cancellation mid-pull rejects instead of returning a partial aggregate', async () => {
    const controller = new AbortController();
    const ctx = await connect(fetcher);
    const cancellable = createMockContext({
      tenantId: 't1',
      signal: controller.signal,
      errors: brapiGermplasmPerformance.errors,
    });
    // Reuse the registered connection: the registry reads it from tenant state.
    Object.assign(cancellable, { state: ctx.state });
    mockPagedServer(fetcher, study139Rows(), () => {
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });

    await expect(
      brapiGermplasmPerformance.handler(
        brapiGermplasmPerformance.input.parse({ germplasmDbId: '38884', studyDbIds: ['139'] }),
        cancellable,
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });
});

describe('brapi_germplasm_performance season labels on SGN embedded observations', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices({ ...TEST_CONFIG, pageSize: 1000 });
  });

  afterEach(() => {
    resetTestServices();
  });

  /** A Sweetpotatobase unit (germplasm 43045) whose embedded observation carries SGN's year-only season. */
  const sgnUnit = (studyDbId: string, year: string | null, value: string) => ({
    observationUnitDbId: `u-${studyDbId}`,
    studyDbId,
    germplasmDbId: '43045',
    germplasmName: 'Monaco',
    observations: [
      {
        observationDbId: `o-${studyDbId}`,
        observationUnitDbId: `u-${studyDbId}`,
        observationVariableDbId: '77038',
        observationVariableName: 'Total root weight per NET plot in kg|CO_331:0000237',
        germplasmDbId: '43045',
        studyDbId,
        value,
        season: { season: null, seasonDbId: null, year },
      },
    ],
  });

  async function run(units: Record<string, unknown>[]) {
    fetcher.mockImplementation(async (url: string) => {
      const path = pathnameOf(url);
      if (path.endsWith('/serverinfo')) {
        return jsonResponse(envelope({ serverName: 'Sweetpotatobase', calls: SERVER_CALLS }));
      }
      if (path.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });
    const ctx = createMockContext({ tenantId: 't1', errors: brapiGermplasmPerformance.errors });
    await connectTestServer(ctx);
    fetcher.mockReset();
    fetcher.mockImplementation(async (url: string) => {
      const path = pathnameOf(url);
      if (path.includes('/germplasm/')) {
        return jsonResponse(envelope({ germplasmDbId: '43045', germplasmName: 'Monaco' }));
      }
      if (path.endsWith('/observationunits')) {
        return jsonResponse(envelope({ data: units }, { totalCount: units.length }));
      }
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });
    const definition = {
      ...brapiGermplasmPerformance,
      handler: (parsed, contractCtx) =>
        brapiGermplasmPerformance.handler(parsed, { ...contractCtx, state: ctx.state }),
    } satisfies typeof brapiGermplasmPerformance;
    const result = await runToolContract(
      definition,
      { germplasmDbId: '43045', variables: ['77038'] },
      { context: { tenantId: 't1' } },
    );
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    return { structured: result.structuredContent as Record<string, unknown>, text };
  }

  it('labels each observation by its string year on both surfaces', async () => {
    const { structured, text } = await run([
      sgnUnit('1428', '2009', '58.91'),
      sgnUnit('1410', '2008', '52.2'),
      sgnUnit('4357', '2021', '2.07'),
    ]);
    expect(structured).toMatchObject({
      perVariable: [{ observationVariableDbId: '77038', n: 3, seasons: ['2008', '2009', '2021'] }],
    });
    expect(text).toContain('seasons=2008/2009/2021');
  });

  it('keeps seasons empty when no observation carries a season', async () => {
    const { structured, text } = await run([sgnUnit('1410', null, '52.2')]);
    expect(structured).toMatchObject({ perVariable: [{ n: 1, seasons: [] }] });
    expect(text).not.toContain('seasons=');
  });
});

describe('brapi_germplasm_performance against a stalled upstream', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    // Retries on, as in production: a timed-out attempt may only retry while
    // the call deadline still fits another.
    fetcher = initTestServices({ ...TEST_CONFIG, requestTimeoutMs: 1_000, retryMaxAttempts: 3 });
  });

  afterEach(() => {
    resetTestServices();
  });

  /** Serve `mockServer`, except requests whose path matches `stalls` never answer. */
  function stallOn(stalls: (path: string) => boolean) {
    mockServer(fetcher);
    const served = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url, timeoutMs, ctx, init) =>
      stalls(pathnameOf(url))
        ? stalledResponse(timeoutMs, init?.signal)
        : served(url, timeoutMs, ctx, init),
    );
  }

  async function run(
    ctx: Awaited<ReturnType<typeof connect>>,
    remainingMs: number,
    input: { germplasmDbId: string; studyDbIds?: string[] },
  ) {
    const definition = {
      ...brapiGermplasmPerformance,
      handler(parsed, contractCtx) {
        return brapiGermplasmPerformance.handler(
          parsed,
          withCallRemaining({ ...contractCtx, state: ctx.state }, remainingMs),
        );
      },
    } satisfies typeof brapiGermplasmPerformance;
    const startedAt = Date.now();
    const result = await runToolContract(definition, input, { context: { tenantId: 't1' } });
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    return { result, text, elapsedMs: Date.now() - startedAt };
  }

  it('a stalled /germplasm/{id} with studyDbIds supplied ends at the call deadline', async () => {
    const ctx = await connect(fetcher);
    stallOn((path) => path.includes('/germplasm/'));

    const { result, text, elapsedMs } = await run(ctx, 300, {
      germplasmDbId: 'germplasm1',
      studyDbIds: ['study1'],
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Timeout, data: { reason: 'call_deadline_exceeded' } },
    });
    expect(text).toContain("did not finish within this call's 50 s deadline");
    expect(text).toMatch(/Recovery: /);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
