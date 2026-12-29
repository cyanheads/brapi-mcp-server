/**
 * @fileoverview Field design and study pooling across phenotype collection routes.
 * @module tests/tools/phenotype-design.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { brapiBuildPhenotypeMatrix as matrix } from '@/mcp-server/tools/definitions/brapi-build-phenotype-matrix.tool.js';
import { brapiFindObservations as find } from '@/mcp-server/tools/definitions/brapi-find-observations.tool.js';
import { brapiGermplasmPerformance as performanceTool } from '@/mcp-server/tools/definitions/brapi-germplasm-performance.tool.js';
import { registerDialect, specDialect } from '@/services/brapi-dialect/index.js';
import { getCanvasBridge } from '@/services/canvas-bridge/index.js';
import {
  connectTestServer,
  envelope,
  firstText,
  initTestServices,
  jsonResponse,
  resetTestServices,
  runWireContract,
  TEST_CONFIG,
} from './_tool-test-helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetTestServices();
});

const pooling = 'Wide cells pool observations across requested studies by germplasm and variable.';
const observation = (studyDbId = 's', observationUnitDbId = 'u') => ({
  studyDbId,
  observationUnitDbId,
  germplasmDbId: 'g',
  observationVariableDbId: 'v',
  value: '0',
});
const unit = (studyDbId = 's', observationUnitDbId = 'u', x: number | string = 0) => ({
  studyDbId,
  observationUnitDbId,
  germplasmDbId: 'g',
  observationUnitPosition: {
    positionCoordinateX: x,
    positionCoordinateXType: 'GRID_COL',
    observationLevelRelationships: [{ levelName: 'block', levelCode: 'b1' }],
  },
});
const page = (data: unknown[], totalCount = data.length) =>
  jsonResponse(envelope({ data }, { totalCount }));

async function setup(serverName = 'Test', units = true) {
  const fetcher = initTestServices({ ...TEST_CONFIG, pageSize: 2 });
  const ctx = createMockContext({ errors: matrix.errors });
  const services = units ? ['observations', 'observationunits', 'germplasm'] : ['observations'];
  fetcher.mockImplementation(async (url) =>
    new URL(url).pathname.endsWith('/serverinfo')
      ? jsonResponse(
          envelope({
            serverName,
            calls: services.map((service) => ({ service, methods: ['GET'], versions: ['2.1'] })),
          }),
        )
      : page([]),
  );
  await connectTestServer(ctx);
  fetcher.mockReset();
  const register = vi.spyOn(getCanvasBridge(), 'registerDataframe');
  const definition = {
    ...matrix,
    handler: (parsed, contractCtx) => matrix.handler(parsed, { ...contractCtx, state: ctx.state }),
  } satisfies typeof matrix;
  return { fetcher, ctx, register, definition };
}

it('pools observations from two contributing studies with counts and no unit request', async () => {
  const { fetcher, definition, register } = await setup();
  fetcher.mockImplementation(async (url) =>
    page([observation(new URL(url).searchParams.get('studyDbId') ?? '')]),
  );
  const run = await runToolContract(definition, { studies: ['s', 't'] });
  expect(run.structuredContent).toMatchObject({ warnings: [pooling], countLegend: { v: 'n_v' } });
  expect(firstText(run.content)).toContain(pooling);
  expect(register.mock.calls[0]?.[1].rows).toMatchObject([{ v: 0, n_v: 2 }]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([['s'], ['s', 'empty'], ['s', 's']])(
  'skips the pooling warning with only one contributing study (%s)',
  async (...studies: string[]) => {
    const { fetcher, definition } = await setup();
    fetcher.mockImplementation(async () => page([observation()]));
    const run = await runToolContract(definition, { studies });
    expect(matrix.output.parse(run.structuredContent).warnings).not.toContain(pooling);
    expect(firstText(run.content)).not.toContain(pooling);
  },
);

it('collects each distinct study once before joining by study and unit', async () => {
  const { fetcher, definition, register } = await setup();
  fetcher.mockImplementation(async (url) => {
    const u = new URL(url);
    const id = u.searchParams.get('studyDbId') ?? '';
    if (u.pathname.endsWith('/observations')) return page([observation(id), observation(id, 'v')]);
    if (u.searchParams.get('page') === '0') return page([unit('wrong'), unit(id, 'v', '07')], 3);
    return page([unit(id, 'u', id === 's' ? 0 : 2)], 3);
  });
  const run = await runToolContract(definition, {
    studies: ['s', 't', 's'],
    shape: 'wide',
    aggregate: 'all',
  });
  expect(run.structuredContent).toMatchObject({
    designLegend: { block: 'block' },
    coverage: { partial: false },
  });
  expect(firstText(run.content)).toContain('`block` → block');
  expect(register.mock.calls[0]?.[1].rows).toMatchObject(
    ['s', 't'].flatMap((studyDbId) => [
      {
        studyDbId,
        observationUnitDbId: 'u',
        block: 'b1',
        positionCoordinateX: studyDbId === 's' ? 0 : 2,
      },
      {
        studyDbId,
        observationUnitDbId: 'v',
        positionCoordinateX: '07',
        positionCoordinateXType: 'GRID_COL',
      },
    ]),
  );
  expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname.split('/').at(-1))).toEqual([
    'observations',
    'observations',
    'observationunits',
    'observationunits',
    'observationunits',
    'observationunits',
  ]);
});

it('deduplicates alias inputs and failed pulls in order, including provenance', async () => {
  const { fetcher, definition, register } = await setup('Test', false);
  fetcher.mockImplementation(async (url) => {
    const params = new URL(url).searchParams;
    const study = params.get('studyDbId') ?? params.get('studyDbIds') ?? '';
    return study === 'bad'
      ? jsonResponse({}, 503)
      : page([observation(study), { ...observation(study), value: study === 's' ? '10' : '2' }]);
  });
  const run = await runWireContract(definition, { studyDbIds: ['s', 'bad', 't', 's', 'bad'] });
  const studies = ['s', 'bad', 't'];
  expect(run.structuredContent).toMatchObject({
    studies,
    observationCount: 4,
    coverage: { partial: true, studies: studies.map((studyDbId) => ({ studyDbId })) },
  });
  expect(firstText(run.content).match(/observation pull failed/g)).toHaveLength(1);
  expect(register.mock.calls[0]?.[1]).toMatchObject({
    query: { studies },
    rows: [{ v: 3, n_v: 4 }],
  });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it.each(['mean', 'median', 'first'] as const)(
  'excludes blanks from the wide %s including all-blank cells',
  async (aggregate) => {
    const { fetcher, definition, register } = await setup();
    fetcher.mockImplementation(async () =>
      page(
        ['', '10', ' \t'].map((value, i) => ({
          ...observation(),
          observationVariableDbId: i === 2 ? 'empty' : 'v',
          value,
        })),
      ),
    );
    const run = await runToolContract(definition, { studies: ['s'], aggregate });
    expect(register.mock.calls[0]?.[1].rows).toMatchObject([
      { v: aggregate === 'first' ? '10' : 10, n_v: 1, empty: null, n_empty: 0 },
    ]);
    expect(run.structuredContent).toMatchObject({
      observationCount: 3,
      warnings: [expect.stringContaining('Excluded 2 blank')],
    });
    expect(firstText(run.content)).toContain('Excluded 2 blank');
  },
);

it('keeps resolved design without a scan warning when later units remain unseen', async () => {
  const { fetcher, definition, register } = await setup();
  fetcher
    .mockImplementationOnce(async () => page([observation(), observation('s', 'v')]))
    .mockImplementationOnce(async () => page([unit(), unit('s', 'v')], 10));
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long', loadLimit: 2 });
  expect(run.structuredContent).toMatchObject({ coverage: { partial: false }, warnings: [] });
  expect(firstText(run.content)).not.toContain('lookup stopped');
  expect(register.mock.calls[0]?.[1].rows).toMatchObject([{ block: 'b1' }, { block: 'b1' }]);
});

it.each(['long', 'all'] as const)(
  'uses raw variable IDs and nullable labels for %s',
  async (mode) => {
    const { fetcher, definition, register } = await setup();
    const base = { ...observation(), observationVariableDbId: '77223' };
    fetcher.mockImplementation(async () =>
      page([
        {
          ...base,
          value: '',
          observationVariableName: 'Height',
          studyName: 'Trial',
          locationDbId: 'A',
          locationName: 'Farm',
          observationUnitPosition: {
            observationLevelRelationships: [{ levelName: 'studyName', levelCode: 1 }],
          },
        },
        base,
      ]),
    );
    const run = await runToolContract(definition, {
      studies: ['s'],
      ...(mode === 'long' ? { shape: 'long' as const } : { aggregate: 'all' as const }),
    });
    expect(run.structuredContent).toMatchObject({
      variableLegend: { '77223': 'Height' },
      designLegend: { studyName_2: 'studyName' },
    });
    expect(firstText(run.content)).toContain('`77223` → Height');
    expect(register.mock.calls[0]?.[1].rows).toMatchObject([
      {
        replicateIndex: 0,
        value: '',
        studyName: 'Trial',
        locationDbId: 'A',
        locationName: 'Farm',
        observationVariableName: 'Height',
        studyName_2: 1,
      },
      {
        replicateIndex: 1,
        value: '0',
        studyName: null,
        locationDbId: null,
        locationName: null,
        observationVariableName: null,
      },
    ]);
  },
);

it('keeps direct positions and nulls for sparse or conflicting levels without a lookup', async () => {
  const { fetcher, definition, register } = await setup();
  fetcher.mockImplementation(async () =>
    page([
      {
        ...observation(),
        observationUnitPosition: {
          positionCoordinateX: 0,
          positionCoordinateY: '03',
          entryType: 'test',
          observationLevelRelationships: [
            { levelName: 'value', levelCode: 0 },
            { levelName: 'VALUE', levelCode: '04' },
            { levelName: 'block', levelCode: '1' },
            { levelName: 'block', levelCode: '2' },
            { levelName: 'empty' },
            null,
          ],
        },
      },
    ]),
  );
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(run.structuredContent).toMatchObject({
    designLegend: { value_2: 'value', VALUE_3: 'VALUE', block: 'block', empty: 'empty' },
  });
  expect(firstText(run.content)).toContain('`value_2` → value');
  expect(register.mock.calls[0]?.[1].rows).toMatchObject([
    {
      positionCoordinateX: 0,
      positionCoordinateY: '03',
      value_2: 0,
      VALUE_3: '04',
      block: null,
      empty: null,
    },
  ]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('keeps SGN positions and zeros without transferring parent metadata to an inconsistent child', async () => {
  const { fetcher, definition, register } = await setup('Breedbase');
  fetcher.mockImplementation(async () =>
    page([
      {
        ...unit(),
        observations: [
          { ...observation(), value: 0, observationDbId: 'zero' },
          { ...observation('s', 'other'), observationDbId: 'other' },
        ],
      },
    ]),
  );
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(run.structuredContent).toMatchObject({ designLegend: { block: 'block' } });
  expect(register.mock.calls[0]?.[1].rows).toMatchObject([
    { replicateIndex: 0, observationDbId: 'zero', value: '0', positionCoordinateX: 0, block: 'b1' },
    { replicateIndex: 1, observationUnitDbId: 'other', positionCoordinateX: null, block: null },
  ]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(new URL(fetcher.mock.calls[0]?.[0] ?? '').searchParams.get('includeObservations')).toBe(
    'true',
  );
});

it('uses the germplasm fallback units exactly once, leaving unmatched plots unresolved', async () => {
  const { fetcher, definition, register } = await setup();
  fetcher
    .mockImplementationOnce(async () => page([]))
    .mockImplementationOnce(async () => page([unit()]))
    .mockImplementationOnce(async () => page([observation(), observation('s', 'other')]));
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(register.mock.calls[0]?.[1].rows).toMatchObject([{ block: 'b1' }, { block: null }]);
  expect(firstText(run.content)).toContain('unknown');
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('does not join blank, absent, conflicting or foreign unit identities', async () => {
  const { fetcher, definition, register } = await setup();
  fetcher
    .mockImplementationOnce(async () =>
      page([observation(), observation('s', ' '), observation('s', 'a'), observation('s', 'b')]),
    )
    .mockImplementationOnce(async () => page([unit(), unit('s', 'u', 1)], 5))
    .mockImplementationOnce(async () => page([unit('s', ' '), unit('other', 'a')], 5))
    .mockImplementationOnce(async () => page([{ ...unit('s', 'b'), studyDbId: null }], 5));
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(register.mock.calls[0]?.[1].rows).toMatchObject(
    Array(4).fill({ positionCoordinateX: null }),
  );
  expect(firstText(run.content)).toContain('unknown');
});

it.each(['failed', 'repeated', 'empty', 'loadLimit', 'deadline'])(
  'retains page one and observation coverage on a %s stop',
  async (stop) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { fetcher, definition, register } = await setup();
    fetcher
      .mockImplementationOnce(async () => page([observation(), observation('s', 'v')]))
      .mockImplementationOnce(async () => {
        if (stop === 'deadline') vi.advanceTimersByTime(60000);
        return page([unit(), unit('s', 'x')], 4);
      })
      .mockImplementationOnce(async () =>
        stop === 'failed'
          ? jsonResponse({}, 503)
          : page(stop === 'empty' ? [] : [unit(), unit('s', 'x')], 4),
      );
    const run = await runToolContract(definition, {
      studies: ['s'],
      shape: 'long',
      loadLimit: stop === 'loadLimit' ? 2 : 4,
    });
    expect(run.structuredContent).toMatchObject({
      coverage: { partial: false },
      observationCount: 2,
    });
    expect(matrix.output.parse(run.structuredContent).warnings).toEqual([
      expect.stringContaining('unknown for 1 observation'),
    ]);
    expect(firstText(run.content)).toContain(stop);
    expect(register.mock.calls[0]?.[1].rows).toMatchObject([{ block: 'b1' }, { block: null }]);
    expect(fetcher).toHaveBeenCalledTimes(['deadline', 'loadLimit'].includes(stop) ? 2 : 3);
  },
);

it('warns without a request when unit GET is unsupported', async () => {
  const { fetcher, definition } = await setup('Test', false);
  fetcher.mockImplementation(async () => page([observation()]));
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(firstText(run.content)).toContain('does not advertise');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('propagates cancellation during enrichment', async () => {
  const { fetcher, ctx, register } = await setup();
  const controller = new AbortController();
  fetcher
    .mockImplementationOnce(async () => page([observation()]))
    .mockImplementationOnce(async () => {
      controller.abort();
      return page([unit()]);
    });
  await expect(
    matrix.handler(matrix.input.parse({ studies: ['s'], shape: 'long' }), {
      ...ctx,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  expect(register).not.toHaveBeenCalled();
});

it('never broadens a dialect-dropped study filter to all units', async () => {
  const { fetcher, definition } = await setup();
  registerDialect({
    ...specDialect,
    id: 'no-unit-scope',
    adaptGetFilters: (endpoint, filters) =>
      endpoint === 'observationunits'
        ? { filters: {}, dropped: Object.keys(filters), warnings: [] }
        : specDialect.adaptGetFilters(endpoint, filters),
  });
  vi.stubEnv('BRAPI_DEFAULT_DIALECT', 'no-unit-scope');
  fetcher.mockImplementation(async () => page([observation()]));
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(firstText(run.content)).toContain('cannot scope');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('does not add unit lookups to finders or performance summaries', async () => {
  const { fetcher, ctx } = await setup();
  fetcher.mockImplementation(async (url) =>
    new URL(url).pathname.endsWith('/germplasm/g')
      ? jsonResponse(envelope({ germplasmDbId: 'g', germplasmName: 'G' }))
      : page([observation()]),
  );
  const found = await runToolContract<typeof find>(
    { ...find, handler: (input, c) => find.handler(input, { ...c, state: ctx.state }) },
    { studies: ['s'] },
  );
  expect(found.structuredContent).toMatchObject({ results: [{ observationUnitDbId: 'u' }] });
  const result = await runToolContract<typeof performanceTool>(
    {
      ...performanceTool,
      handler: (input, c) => performanceTool.handler(input, { ...c, state: ctx.state }),
    },
    { studyDbIds: ['s'], germplasmDbId: 'g' },
  );
  expect(result.structuredContent).toMatchObject({ studyCount: 1 });
  expect(
    fetcher.mock.calls.some(([url]) => new URL(url).pathname.endsWith('/observationunits')),
  ).toBe(false);
});

it('warns when the shorter final page overlaps earlier unit identities', async () => {
  const { fetcher, definition, register } = await setup();
  fetcher
    .mockImplementationOnce(async () => page([observation(), observation('s', 'missing')]))
    .mockImplementationOnce(async () =>
      jsonResponse(envelope({ data: [unit(), unit('s', 'x')] }, { totalCount: 3, pageSize: 2 })),
    )
    .mockImplementationOnce(async () =>
      jsonResponse(envelope({ data: [unit('s', 'x')] }, { totalCount: 3, pageSize: 1 })),
    );
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(register.mock.calls[0]?.[1].rows).toMatchObject([{ block: 'b1' }, { block: null }]);
  expect(firstText(run.content)).toContain('overlap');
});

it('treats malformed unit pages as unavailable while keeping observations', async () => {
  const { fetcher, definition } = await setup();
  fetcher
    .mockImplementationOnce(async () => page([observation()]))
    .mockImplementationOnce(async () => page([null]));
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(run.structuredContent).toMatchObject({
    observationCount: 1,
    coverage: { partial: false },
  });
  expect(firstText(run.content)).toContain('invalid unit page');
});

it('clips remaining companion time across pages and honors a short final page', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('BRAPI_COMPANION_TIMEOUT_MS', '1000');
  const { fetcher, definition, register } = await setup();
  fetcher
    .mockImplementationOnce(async () => page([observation()]))
    .mockImplementationOnce(async () => {
      vi.advanceTimersByTime(400);
      return jsonResponse(
        envelope({ data: [unit('s', 'x'), unit('s', 'y')] }, { totalCount: 3, pageSize: 2 }),
      );
    })
    .mockImplementationOnce(async () =>
      jsonResponse(envelope({ data: [unit()] }, { totalCount: 3, pageSize: 1 })),
    );
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(register.mock.calls[0]?.[1].rows).toMatchObject([{ block: 'b1' }]);
  expect(matrix.output.parse(run.structuredContent).warnings).toEqual([]);
  expect(fetcher.mock.calls.slice(1).map((call) => call[1])).toEqual([1000, 600]);
});

it('warns on invalid pagination before joining a wrong unit page', async () => {
  const { fetcher, definition, register } = await setup();
  fetcher
    .mockImplementationOnce(async () => page([observation()]))
    .mockImplementationOnce(async () =>
      jsonResponse(envelope({ data: [unit()] }, { currentPage: 1, totalCount: 1 })),
    );
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(register.mock.calls[0]?.[1].rows).toMatchObject([{ positionCoordinateX: null }]);
  expect(firstText(run.content)).toContain('inconsistent unit pagination');
});

it('ends a full unknown-total walk at the page cap', async () => {
  const { fetcher, definition } = await setup();
  fetcher
    .mockImplementationOnce(async () => page([observation()]))
    .mockImplementation(async (url) => {
      const id = new URL(url).searchParams.get('page');
      return page([unit('s', `${id}a`), unit('s', `${id}b`)], -1);
    });
  const run = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(fetcher).toHaveBeenCalledTimes(51);
  expect(firstText(run.content)).toContain('50-page cap');
});

it('rejects invalid matrix input before collection and skips empty long results', async () => {
  const { fetcher, definition, register } = await setup();
  const invalid = await runToolContract(definition, { studies: [], loadLimit: 0 });
  expect(invalid.isError).toBe(true);
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockImplementation(async () => page([]));
  const empty = await runToolContract(definition, { studies: ['s'], shape: 'long' });
  expect(empty.structuredContent).toMatchObject({ observationCount: 0 });
  expect(firstText(empty.content)).toContain('No observations found');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(register).not.toHaveBeenCalled();
});
