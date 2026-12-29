/**
 * @fileoverview Missing and sentinel BrAPI bounds across raw and derived reads.
 * @module tests/tools/shared/pagination.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { brapiConnect } from '@/mcp-server/tools/definitions/brapi-connect.tool.js';
import { brapiFindGenotypeCalls } from '@/mcp-server/tools/definitions/brapi-find-genotype-calls.tool.js';
import { brapiFindStudies } from '@/mcp-server/tools/definitions/brapi-find-studies.tool.js';
import { brapiGetGermplasm } from '@/mcp-server/tools/definitions/brapi-get-germplasm.tool.js';
import { brapiRawGet } from '@/mcp-server/tools/definitions/brapi-raw-get.tool.js';
import { brapiRawSearch } from '@/mcp-server/tools/definitions/brapi-raw-search.tool.js';
import { resolveCallSetGermplasm } from '@/mcp-server/tools/shared/callset-germplasm.js';
import {
  collectFindRoutes,
  type FindRoute,
  probeScopeNarrowed,
} from '@/mcp-server/tools/shared/find-helpers.js';
import { pullStudyObservations } from '@/mcp-server/tools/shared/observations.js';
import { BrapiClient, getBrapiClient } from '@/services/brapi-client/index.js';
import { breedbaseDialect, specDialect } from '@/services/brapi-dialect/index.js';
import {
  BASE_URL,
  envelope,
  initTestServices,
  jsonResponse,
  resetTestServices,
  TEST_CONFIG,
} from '../_tool-test-helpers.js';

const config = { ...TEST_CONFIG, allowPrivateIps: true, pageSize: 1 };
const connection = {
  alias: 'test',
  baseUrl: BASE_URL,
  authMode: 'none',
  registeredAt: '2026-11-01',
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
  resetTestServices();
});

function serve(respond: (url: URL, page: number) => Response, serverName = 'Test') {
  vi.stubEnv('BRAPI_TEST_BASE_URL', BASE_URL);
  const fetcher = initTestServices({ ...TEST_CONFIG, pageSize: 3 });
  const calls = ['studies', 'germplasm', 'search/callsets', 'search/calls'].map((service) => ({
    service,
    methods: [service.startsWith('search/') ? 'POST' : 'GET'],
    versions: ['2.1'],
  }));
  fetcher.mockImplementation(
    async (url: string, _timeout: number, _ctx: unknown, init: RequestInit) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/serverinfo')) return jsonResponse(envelope({ serverName, calls }));
      return respond(
        u,
        Number(init?.body ? (JSON.parse(String(init.body)).page ?? 0) : u.searchParams.get('page')),
      );
    },
  );
  return fetcher;
}

it('omits sentinel orientation counts but prints zero', async () => {
  serve((url) =>
    jsonResponse(
      envelope({ data: [] }, { totalCount: url.pathname.endsWith('/studies') ? -1 : 0 }),
    ),
  );
  const out = await runToolContract(brapiConnect, { baseUrl: BASE_URL });
  expect(out.structuredContent).toMatchObject({ content: { germplasmCount: 0 } });
  expect(out.structuredContent).not.toHaveProperty('content.studyCount');
  expect(JSON.stringify(out.content)).not.toContain('Studies: -1');
});

it('walks through a full call-set page with a negative page bound', async () => {
  const fetcher = serve((_, page) =>
    jsonResponse({
      metadata: { pagination: { totalPages: -1 } },
      result: {
        data: (page === 0 ? ['a', 'b', 'c'] : ['d']).map((callSetDbId) => ({
          callSetDbId,
          germplasmDbId: 'g',
        })),
      },
    }),
  );
  const result = await resolveCallSetGermplasm({
    callSets: [{ callSetDbId: 'd' }],
    client: getBrapiClient(),
    connection,
    ctx: createMockContext(),
    dialect: specDialect,
    supported: { callsets: { service: 'callsets', methods: ['GET'] } },
    variantSetDbId: 'vs',
  });
  expect(result.germplasmByCallSet.get('d')).toBe('g');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([-1, 0.5, '4', 0])(
  'uses one verified study count probe with total %s',
  async (totalCount) => {
    const fetcher = serve(
      (u) =>
        u.pathname.endsWith('/germplasm/g')
          ? jsonResponse(envelope({ germplasmDbId: 'g' }))
          : jsonResponse({ metadata: { pagination: { totalCount } }, result: { data: [] } }),
      'Sweetpotatobase',
    );
    const out = await runToolContract(brapiGetGermplasm, { alias: 'test', germplasmDbId: 'g' });
    expect(out.structuredContent).toMatchObject({ germplasm: { germplasmDbId: 'g' } });
    expect(
      fetcher.mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith('/studies')),
    ).toHaveLength(1);
    if (totalCount === 0) {
      expect(out.structuredContent).toMatchObject({ studyCount: 0 });
      expect(JSON.stringify(out.content)).toContain('studyCount: 0');
    } else {
      expect(out.structuredContent).not.toHaveProperty('studyCount');
      expect(out.structuredContent).toMatchObject({
        warnings: expect.arrayContaining([expect.stringContaining('studyCount omitted')]),
      });
      expect(JSON.stringify(out.content)).toContain('studyCount omitted');
    }
  },
);

const get: FindRoute = {
  kind: 'get',
  path: '/studies',
  service: 'studies',
  filters: { trialDbId: 't' },
};
const search: FindRoute = {
  kind: 'search',
  noun: 'studies',
  service: 'search/studies',
  searchBody: {},
};

it('cannot prove filter narrowing from a sentinel count', async () => {
  const fetcher = serve(() => jsonResponse(envelope({ data: [] }, { totalCount: 8 })));
  expect(
    await probeScopeNarrowed(
      getBrapiClient(),
      connection,
      get,
      ['trialDbId'],
      -1,
      createMockContext(),
    ),
  ).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

function studies(page: number, ids: string[], pagination: Record<string, unknown>) {
  return jsonResponse({
    metadata: { pagination: { currentPage: page, pageSize: 3, ...pagination } },
    result: {
      data: ids.map((studyDbId) => ({ studyDbId, studyName: `Study ${studyDbId} on ${page}` })),
    },
  });
}

it('keeps zero scanned distinct from a sentinel on empty searches', async () => {
  serve(() => studies(0, [], { totalCount: -1, totalPages: 0 }));
  const out = await runToolContract(brapiFindStudies, { alias: 'test', loadLimit: 3 });
  expect(out.structuredContent).toMatchObject({ results: [], totalCount: 0, hasMore: false });
  expect(JSON.stringify(out.content)).not.toContain('-1');
});

it.each([true, false])(
  'preserves raw sentinels and walks only implicit pages (explicit=%s)',
  async (explicit) => {
    const fetcher = serve((_, page) =>
      studies(page, page === 0 ? ['a', 'b', 'c'] : ['d'], { totalCount: -1, totalPages: -1 }),
    );
    const out = await runToolContract(brapiRawGet, {
      alias: 'test',
      path: '/studies',
      loadLimit: 3,
      ...(explicit && { params: { page: 0 } }),
    });
    expect(out.structuredContent).toMatchObject({
      metadata: { pagination: { totalCount: -1, totalPages: -1 } },
    });
    expect(JSON.stringify(out.content)).toContain('totalCount=-1');
    if (explicit) expect(out.structuredContent).not.toHaveProperty('dataframe');
    else expect(out.structuredContent).toMatchObject({ dataframe: { rowCount: 4 } });
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/studies'))).toHaveLength(
      explicit ? 1 : 2,
    );
  },
);

it('uses the reported clamp when walking an implicit raw search', async () => {
  serve((_, page) =>
    studies(page, page === 0 ? ['a', 'b'] : ['c'], {
      totalCount: -1,
      totalPages: 2,
      pageSize: page === 0 ? 2 : 1,
    }),
  );
  const out = await runToolContract(brapiRawSearch, {
    alias: 'test',
    noun: 'studies',
    body: {},
    loadLimit: 3,
  });
  expect(out.structuredContent).toMatchObject({
    metadata: { pagination: { totalCount: -1 } },
    dataframe: { rowCount: 3 },
  });
  expect(out.structuredContent).not.toHaveProperty('dataframe.truncated');
  expect(JSON.stringify(out.content)).toContain('totalCount=-1');
});

it.each([
  { totalCount: 2, totalPages: 2 },
  { totalCount: 10, totalPages: 1 },
  { totalCount: 1, totalPages: 1 },
  { currentPage: 1, totalCount: 2 },
])('discloses an inconsistent first page inline %j', async (pagination) => {
  const fetcher = serve(() => studies(0, ['a', 'b'], pagination));
  const out = await runToolContract(brapiFindStudies, { alias: 'test', loadLimit: 3 });
  expect(out.structuredContent).toMatchObject({
    returnedCount: 2,
    hasMore: true,
    warnings: expect.arrayContaining([expect.stringContaining('Collection incomplete')]),
  });
  expect(JSON.stringify(out.content)).toContain('Collection incomplete');
  expect(out.structuredContent).not.toHaveProperty('dataframe');
  expect(
    fetcher.mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith('/studies')),
  ).toHaveLength(1);
});

it.each([
  { ids: ['d', 'a'], size: 3 },
  { ids: ['d', 'b'], size: 2 },
  { ids: ['d', ' '], size: 2 },
])('cannot vouch for complete coverage on an ambiguous last page %j', async ({ ids, size }) => {
  serve((_, page) =>
    studies(page, page === 0 ? ['a', 'b', 'c'] : ids, {
      totalCount: 5,
      pageSize: page === 0 ? 3 : size,
    }),
  );
  const out = await runToolContract(brapiFindStudies, { alias: 'test', loadLimit: 3 });
  expect(out.structuredContent).toMatchObject({ dataframe: { truncated: true } });
  expect(JSON.stringify(out.content)).toContain('marked truncated');
});

it('keeps capped coverage partial for full pages with sentinel totals', async () => {
  serve((_, page) =>
    studies(
      page,
      ['a', 'b', 'c'].map((id) => id + page),
      { totalCount: -1, totalPages: -1 },
    ),
  );
  const coverage = await collectFindRoutes({
    client: getBrapiClient(),
    connection,
    ctx: createMockContext(),
    routes: [{ id: 'a', route: get }],
    consume: () => {},
  });
  expect(coverage[0]).toMatchObject({
    pagesFetched: 50,
    rowsScanned: 150,
    status: 'partial',
    reason: 'page_cap',
  });
});

it('keeps the inline cut while completing a last page with its served row count', async () => {
  serve((_, page) =>
    studies(
      page,
      page === 0 ? ['a', 'b', 'c'] : ['d'],
      page === 0 ? { totalCount: 4, totalPages: 2 } : { pageSize: 1 },
    ),
  );
  const out = await runToolContract(brapiFindStudies, { alias: 'test', loadLimit: 3 });
  expect(out.structuredContent).toMatchObject({
    truncated: true,
    shown: 3,
    totalCount: 4,
    dataframe: { rowCount: 4 },
  });
  expect(out.structuredContent).not.toHaveProperty('dataframe.truncated');
  expect(JSON.stringify(out.content)).toContain('loadLimit');
  expect(JSON.stringify(out.content)).not.toContain('page size changed');
});

it.each([
  ['trials', 'trialDbId', false],
  ['programs', 'programDbId', false],
  ['people', 'personDbId', true],
  ['observationunits', 'observationUnitDbId', false],
  ['events', 'eventDbId', true],
  ['observationlevels', 'levelName', false],
  ['extension', 'rowNumber', false],
] as const)('verifies short last pages for raw %s', async (noun, key, overlap) => {
  for (const method of ['get', 'search']) {
    serve((_, page) => {
      const ids = page === 0 ? [1, 2, 3] : [overlap ? 2 : 4];
      const data = ids.map((id) => ({ [key]: String(id), source: page }));
      return jsonResponse(
        envelope(
          { data },
          { currentPage: page, pageSize: data.length, totalCount: 4, totalPages: 2 },
        ),
      );
    });
    const args = { alias: 'test', loadLimit: 3 };
    const out =
      method === 'get'
        ? await runToolContract(brapiRawGet, { ...args, path: `/${noun}` })
        : await runToolContract(brapiRawSearch, { ...args, noun, body: {} });
    expect(out.structuredContent).toMatchObject({ dataframe: { rowCount: 4 } });
    if (overlap) {
      expect(out.structuredContent).toHaveProperty('dataframe.truncated', true);
      expect(JSON.stringify(out.content)).toContain('page size changed');
    } else {
      expect(out.structuredContent).not.toHaveProperty('dataframe.truncated');
      expect(JSON.stringify(out.content)).not.toContain('page size changed');
    }
    resetTestServices();
  }
});

it.each([get, search])('checks every raw identity and retained bound on $kind', async (route) => {
  for (const [ids, metadata, status] of [
    [['g', 'h'], { pageSize: 2 }, 'complete'],
    [['g', 'a'], { pageSize: 2 }, 'partial'],
    [['g', 'a'], { pageSize: 3 }, 'partial'],
    [['g', 'h'], { pageSize: 2, totalPages: 4 }, 'partial'],
    [['g', 'h'], { pageSize: 2, currentPage: 1 }, 'partial'],
    [['g', 'h'], { pageSize: 1 }, 'partial'],
    [['g', 'h'], { pageSize: 0 }, 'partial'],
    [['g', 'h'], { pageSize: -1 }, 'partial'],
    [['g', 'h'], { pageSize: 2.5 }, 'partial'],
    [['g', 'h'], { pageSize: 2, totalCount: 7 }, 'partial'],
    [['g', 'h'], { pageSize: 2, totalCount: -1 }, 'complete'],
  ] as const) {
    let page = 0;
    serve(() => {
      const current = page++;
      if (current === 0) return studies(0, ['a', 'b', 'c'], { totalCount: 8, totalPages: 3 });
      if (current === 1) return studies(1, ['d', 'e', 'f'], {});
      return studies(current, [...ids], metadata);
    });
    const coverage = await collectFindRoutes({
      client: getBrapiClient(),
      connection,
      ctx: createMockContext(),
      routes: [{ id: 'a', route }],
      consume: () => {},
    });
    expect(coverage[0]).toMatchObject({ pagesFetched: 3, rowsScanned: 8, status });
    resetTestServices();
  }
});

it.each([
  [{ totalCount: 4 }, 'complete'],
  [{ totalPages: 2 }, 'complete'],
  [{ totalCount: -1, totalPages: -1 }, 'partial'],
  [{ totalCount: 6 }, 'partial'],
  [{ totalPages: 3 }, 'partial'],
] as const)(
  'requires a positive terminal bound for a final stride change %j',
  async (bounds, status) => {
    serve((_, page) =>
      studies(page, page === 0 ? ['a', 'b', 'c'] : ['d'], page === 0 ? bounds : { pageSize: 1 }),
    );
    const coverage = await collectFindRoutes({
      client: getBrapiClient(),
      connection,
      ctx: createMockContext(),
      routes: [{ id: 's', route: get }],
      consume: () => {},
    });
    expect(coverage[0]).toMatchObject({ pagesFetched: 2, rowsScanned: 4, status });
  },
);

it.each([false, true])('accepts only disjoint terminal callsets (overlap=%s)', async (overlap) => {
  serve((url, page) => {
    if (url.pathname.endsWith('/search/calls'))
      return jsonResponse(envelope({ data: [{ callSetDbId: 'd', variantDbId: 'v' }] }));
    const ids = page === 0 ? ['a', 'b', 'c'] : ['d', overlap ? 'b' : 'e'];
    return jsonResponse({
      metadata: {
        pagination: { currentPage: page, pageSize: ids.length, totalCount: 5, totalPages: 2 },
      },
      result: { data: ids.map((callSetDbId) => ({ callSetDbId, germplasmDbId: 'g' })) },
    });
  });
  const out = await runToolContract(brapiFindGenotypeCalls, {
    alias: 'test',
    germplasmDbIds: ['g'],
  });
  if (overlap) {
    expect(out.structuredContent).toMatchObject({
      error: { data: { reason: 'germplasm_scope_unavailable' } },
    });
    expect(JSON.stringify(out.content)).toContain('No genotype calls were requested');
  } else {
    expect(out.structuredContent).toMatchObject({ results: [{ callSetDbId: 'd' }] });
    expect(JSON.stringify(out.content)).toContain('callSetDbId');
  }
});

it.each([undefined, -1])(
  'walks full observation pages with totals %s until empty',
  async (bound) => {
    for (const dialect of [specDialect, breedbaseDialect]) {
      const fetcher = vi.fn(async (url: string) => {
        const page = Number(new URL(url).searchParams.get('page'));
        const row = {
          studyDbId: 's',
          germplasmDbId: 'g',
          observationVariableDbId: 'v',
          value: String(page),
        };
        return jsonResponse({
          metadata: {
            pagination: { currentPage: page, pageSize: 1, totalCount: bound, totalPages: bound },
          },
          result: {
            data: page > 1 ? [] : [dialect === specDialect ? row : { observations: [row] }],
          },
        });
      });
      vi.stubGlobal('fetch', fetcher);
      const result = await pullStudyObservations({
        client: new BrapiClient(config),
        config,
        connection,
        dialect,
        ctx: createMockContext(),
        input: {},
        loadLimit: 10,
        studyDbId: 's',
        warnings: [],
        profile: {
          observations: { service: 'observations', methods: ['GET'] },
          observationunits: { service: 'observationunits', methods: ['GET'] },
        },
      });
      expect(result?.observations.map((o) => o.value)).toEqual(['0', '1']);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(result?.truncation).toBeUndefined();
    }
  },
);
