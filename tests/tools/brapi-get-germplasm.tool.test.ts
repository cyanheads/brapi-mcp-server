/**
 * @fileoverview End-to-end tests for brapi_get_germplasm — direct-parent
 * extraction from /pedigree, attribute lookup, and companion counts
 * (studies, progeny).
 *
 * @module tests/tools/brapi-get-germplasm.tool.test
 */

import { JsonRpcErrorCode, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { brapiGetGermplasm } from '@/mcp-server/tools/definitions/brapi-get-germplasm.tool.js';
import {
  connectTestServer,
  envelope,
  initTestServices,
  jsonResponse,
  type MockFetcher,
  pathnameOf,
  resetTestServices,
  TEST_CONFIG,
} from './_tool-test-helpers.js';

/** The germplasm routes and companions brapi_get_germplasm reads, each advertised for GET. */
const GERMPLASM_CALLS: object[] = [
  { service: 'germplasm', methods: ['GET'], versions: ['2.1'] },
  { service: 'germplasm/{germplasmDbId}/pedigree', methods: ['GET'], versions: ['2.1'] },
  { service: 'germplasm/{germplasmDbId}/attributes', methods: ['GET'], versions: ['2.1'] },
  { service: 'germplasm/{germplasmDbId}/progeny', methods: ['GET'], versions: ['2.1'] },
  { service: 'studies', methods: ['GET'], versions: ['2.1'] },
];

async function connect(fetcher: MockFetcher, serverName?: string, calls = GERMPLASM_CALLS) {
  fetcher.mockImplementation(async (url: string) => {
    const path = pathnameOf(url);
    if (path.endsWith('/serverinfo')) {
      return jsonResponse(envelope({ ...(serverName ? { serverName } : {}), calls }));
    }
    if (path.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
    return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
  });
  const ctx = createMockContext({ tenantId: 't1', errors: brapiGetGermplasm.errors });
  await connectTestServer(ctx);
  fetcher.mockReset();
  return ctx;
}

describe('brapi_get_germplasm tool', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  it('returns the germplasm with parents, attributes, and counts', async () => {
    const ctx = await connect(fetcher);

    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      const path = u.pathname;
      if (path.endsWith('/germplasm/g1')) {
        return jsonResponse(
          envelope({
            germplasmDbId: 'g1',
            germplasmName: 'TME419',
            commonCropName: 'Cassava',
            genus: 'Manihot',
          }),
        );
      }
      if (path.endsWith('/germplasm/g1/pedigree')) {
        return jsonResponse(
          envelope({
            parents: [
              { germplasmDbId: 'p1', germplasmName: 'Parent A', parentType: 'FEMALE' },
              { germplasmDbId: 'p2', germplasmName: 'Parent B', parentType: 'MALE' },
            ],
          }),
        );
      }
      if (path.endsWith('/germplasm/g1/attributes')) {
        return jsonResponse(
          envelope({
            data: [
              { attributeName: 'Ploidy', attributeValue: '2n' },
              { attributeName: 'Flowering', attributeValue: 'Yes' },
            ],
          }),
        );
      }
      if (path.endsWith('/studies')) {
        // Filtered probe (germplasmDbId=g1) → 7; unfiltered baseline → 42.
        // Distinct totals confirm the upstream honored the germplasm filter.
        const isFiltered = u.searchParams.get('germplasmDbId') === 'g1';
        return jsonResponse(envelope({ data: [] }, { totalCount: isFiltered ? 7 : 42 }));
      }
      if (path.endsWith('/germplasm/g1/progeny')) {
        return jsonResponse(envelope({ data: [] }, { totalCount: 14 }));
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await brapiGetGermplasm.handler(
      brapiGetGermplasm.input.parse({ germplasmDbId: 'g1' }),
      ctx,
    );

    expect(result.germplasm.germplasmDbId).toBe('g1');
    expect(result.parents).toHaveLength(2);
    expect(result.directParentCount).toBe(2);
    expect(result.attributes).toHaveLength(2);
    expect(result.studyCount).toBe(7);
    expect(result.directDescendantCount).toBe(14);
    expect(result.warnings).toEqual([]);
  });

  it('reports studyCount when /studies is listed without methods', async () => {
    // A call listed without methods serves every method.
    const ctx = await connect(fetcher, undefined, [
      { service: 'germplasm', methods: ['GET'], versions: ['2.1'] },
      { service: 'studies', versions: ['2.1'] },
    ]);
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/germplasm/g1')) {
        return jsonResponse(envelope({ germplasmDbId: 'g1' }));
      }
      if (u.pathname.endsWith('/studies')) {
        const isFiltered = u.searchParams.get('germplasmDbId') === 'g1';
        return jsonResponse(envelope({ data: [] }, { totalCount: isFiltered ? 7 : 42 }));
      }
      throw new Error(`Unexpected path: ${u.pathname}`);
    });

    const result = await brapiGetGermplasm.handler(
      brapiGetGermplasm.input.parse({ germplasmDbId: 'g1' }),
      ctx,
    );

    expect(result.studyCount).toBe(7);
    expect(result.warnings).toEqual([
      expect.stringContaining('pedigree'),
      expect.stringContaining('attributes'),
    ]);
    expect(result).toMatchObject({ parentsStatus: 'unavailable', attributesStatus: 'unavailable' });
    expect(result).not.toHaveProperty('directParentCount');
  });

  // The BrAPI Community Test Server's /studies?germplasmDbIds= is silently
  // ignored — the singular germplasmDbId works. The brapi-test dialect
  // translates plural → singular before the studyCount probe goes out.
  // Locks in the Issue 2 fix.
  it('uses singular germplasmDbId on the studyCount probe when connected to the BrAPI Test Server', async () => {
    const ctx = await connect(fetcher, 'BrAPI Community Test Server');

    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      const path = u.pathname;
      if (path.endsWith('/germplasm/germplasm1')) {
        return jsonResponse(envelope({ germplasmDbId: 'germplasm1', germplasmName: 'g1' }));
      }
      if (path.endsWith('/germplasm/germplasm1/pedigree'))
        return jsonResponse(envelope({ parents: [] }));
      if (path.endsWith('/germplasm/germplasm1/attributes'))
        return jsonResponse(envelope({ data: [] }));
      if (path.endsWith('/studies')) {
        // Singular form filters → 1; plural would have been ignored and
        // returned the unfiltered baseline of 3.
        const isFilteredSingular = u.searchParams.has('germplasmDbId');
        return jsonResponse(envelope({ data: [] }, { totalCount: isFilteredSingular ? 1 : 3 }));
      }
      if (path.endsWith('/germplasm/germplasm1/progeny')) {
        return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await brapiGetGermplasm.handler(
      brapiGetGermplasm.input.parse({ germplasmDbId: 'germplasm1' }),
      ctx,
    );

    const studiesCalls = fetcher.mock.calls
      .map((c) => new URL(String(c[0])))
      .filter((u) => u.pathname.endsWith('/studies'));
    const filteredCalls = studiesCalls.filter((u) => u.searchParams.has('germplasmDbId'));
    const pluralCalls = studiesCalls.filter((u) => u.searchParams.has('germplasmDbIds'));
    expect(filteredCalls).toHaveLength(1);
    expect(studiesCalls).toHaveLength(1);
    expect(pluralCalls).toHaveLength(0);
    expect(result.studyCount).toBe(1);
  });

  // Sweetpotatobase GET /studies honors only the singular: germplasmDbId=118251 → 2,
  // while germplasmDbIds=118251 or no filter → 2,056.
  it('reports studyCount on an SGN server through the singular germplasmDbId', async () => {
    const ctx = await connect(fetcher, 'Sweetpotatobase');

    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      const path = u.pathname;
      if (path.endsWith('/germplasm/118251')) {
        return jsonResponse(envelope({ germplasmDbId: '118251', germplasmName: 'Beauregard' }));
      }
      if (path.endsWith('/germplasm/118251/pedigree'))
        return jsonResponse(envelope({ parents: [] }));
      if (path.endsWith('/germplasm/118251/attributes'))
        return jsonResponse(envelope({ data: [] }));
      if (path.endsWith('/studies')) {
        const honored = u.searchParams.get('germplasmDbId') === '118251';
        return jsonResponse(envelope({ data: [] }, { totalCount: honored ? 2 : 2_056 }));
      }
      if (path.endsWith('/germplasm/118251/progeny')) {
        return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await brapiGetGermplasm.handler(
      brapiGetGermplasm.input.parse({ germplasmDbId: '118251' }),
      ctx,
    );

    const studiesCalls = fetcher.mock.calls
      .map((c) => new URL(String(c[0])))
      .filter((u) => u.pathname.endsWith('/studies'));
    expect(studiesCalls.filter((u) => u.searchParams.has('germplasmDbIds'))).toHaveLength(0);
    expect(studiesCalls.filter((u) => u.searchParams.has('germplasmDbId'))).toHaveLength(1);
    expect(result.studyCount).toBe(2);
    expect(result.warnings).toEqual([]);
    const text = (brapiGetGermplasm.format!(result)[0] as { text: string }).text;
    expect(text).toContain('- studyCount: 2');
  });

  it('drops studyCount when the upstream silently ignores the germplasm filter', async () => {
    const ctx = await connect(fetcher);

    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      const path = u.pathname;
      if (path.endsWith('/germplasm/g1')) {
        return jsonResponse(envelope({ germplasmDbId: 'g1', germplasmName: 'TME419' }));
      }
      if (path.endsWith('/germplasm/g1/pedigree')) return jsonResponse(envelope({ parents: [] }));
      if (path.endsWith('/germplasm/g1/attributes')) return jsonResponse(envelope({ data: [] }));
      if (path.endsWith('/studies')) {
        // Both probes return the same total → upstream silently dropped the filter.
        return jsonResponse(envelope({ data: [] }, { totalCount: 8340 }));
      }
      if (path.endsWith('/germplasm/g1/progeny')) {
        return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const result = await brapiGetGermplasm.handler(
      brapiGetGermplasm.input.parse({ germplasmDbId: 'g1' }),
      ctx,
    );

    expect(result.studyCount).toBeUndefined();
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/studyCount omitted.*8340/)]),
    );
  });

  it('handles missing pedigree and attribute endpoints gracefully', async () => {
    const ctx = await connect(fetcher);

    fetcher.mockImplementation(async (url: string) => {
      const path = pathnameOf(url);
      if (path === '/brapi/v2/germplasm/g2') {
        return jsonResponse(envelope({ germplasmDbId: 'g2', germplasmName: 'Orphan' }));
      }
      if (path.endsWith('/pedigree')) {
        return new Response('', { status: 404 });
      }
      if (path.endsWith('/attributes')) {
        return new Response('', { status: 404 });
      }
      if (path.endsWith('/progeny')) {
        return new Response('', { status: 404 });
      }
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });

    const result = await brapiGetGermplasm.handler(
      brapiGetGermplasm.input.parse({ germplasmDbId: 'g2' }),
      ctx,
    );

    expect(result.germplasm.germplasmDbId).toBe('g2');
    expect(result.parents).toEqual([]);
    expect(result.attributes).toEqual([]);
    expect(result).not.toHaveProperty('directParentCount');
    expect(result).toMatchObject({ parentsStatus: 'unavailable', attributesStatus: 'unavailable' });
    const text = JSON.stringify(brapiGetGermplasm.format!(result));
    expect(text).toContain('unavailable');
    expect(text).not.toMatch(/directParentCount|No (parents|attributes) recorded|\(0\)/);
    expect(result.directDescendantCount).toBeUndefined();
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it.each([
    [{ parents: [] }, { data: [] }, 'complete', 'complete'],
    [{}, { data: [{ attributeName: 'Name' }] }, 'unavailable', 'partial'],
    [{ parents: [], germplasmDbId: 'other' }, {}, 'unavailable', 'unavailable'],
    [
      { parents: [{ germplasmDbId: 'p' }, 42] },
      { data: [{ germplasmDbId: 'other', attributeName: 'Wrong' }] },
      'partial',
      'unavailable',
    ],
  ] as const)(
    'checks companion evidence independently (%j, %j)',
    async (pedigree, attributes, parentsStatus, attributesStatus) => {
      const ctx = await connect(fetcher, undefined, GERMPLASM_CALLS.slice(0, 3));
      fetcher.mockImplementation(async (url) => {
        if (url.endsWith('/pedigree')) return jsonResponse(envelope(pedigree));
        if (url.endsWith('/attributes'))
          return jsonResponse(
            envelope(attributes, { totalCount: attributesStatus === 'partial' ? 2 : 0 }),
          );
        return jsonResponse(envelope({ germplasmDbId: 'g' }));
      });
      const result = await brapiGetGermplasm.handler({ alias: 'default', germplasmDbId: 'g' }, ctx);
      expect(result).toMatchObject({ parentsStatus, attributesStatus });
      const text = JSON.stringify(brapiGetGermplasm.format!(result));
      if (parentsStatus === 'complete') {
        expect(result.directParentCount).toBe(0);
        expect(text).toContain('No parents recorded');
        expect(text).toContain('No attributes recorded');
      } else {
        expect(result).not.toHaveProperty('directParentCount');
        expect(text).not.toMatch(/Wrong|No (parents|attributes) recorded/);
        expect(result.warnings).toHaveLength(2);
      }
      if (parentsStatus === 'partial') expect(result.parents).toEqual([{ germplasmDbId: 'p' }]);
      if (attributesStatus === 'partial')
        expect(result.attributes).toEqual([{ attributeName: 'Name' }]);
    },
  );

  it('counts a single complete pedigree independently of its nested parent array', async () => {
    const ctx = await connect(fetcher, undefined, [
      ...GERMPLASM_CALLS.slice(0, 2),
      { service: 'germplasm/{germplasmDbId}/attributes', methods: ['PUT'] },
    ]);
    fetcher.mockImplementation(async (url) =>
      url.endsWith('/pedigree')
        ? jsonResponse(
            envelope(
              { germplasmDbId: 'g', parents: [] },
              { totalCount: 1, totalPages: 1, pageSize: 1, currentPage: 0 },
            ),
          )
        : jsonResponse(envelope({ germplasmDbId: 'g' })),
    );
    const result = await brapiGetGermplasm.handler({ alias: 'default', germplasmDbId: 'g' }, ctx);
    expect(result).toMatchObject({
      parentsStatus: 'complete',
      attributesStatus: 'unavailable',
      directParentCount: 0,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.warnings).toEqual([expect.stringContaining('GET is not advertised')]);
  });
  it.each([
    ['no ID', null, {}],
    ['a numeric ID', 7, {}],
    ['its own spelling of the ID', 'G7', {}, 'g7'],
    ['zeroed pagination', '7', { pagination: { currentPage: 0, pageSize: 0, totalCount: 0 } }],
    [
      'one-based pagination',
      '7',
      { pagination: { currentPage: 1, pageSize: 1000, totalCount: 1, totalPages: 1 } },
    ],
    ['a status that is not a list', '7', { status: { code: 200 } }],
  ])('keeps the parents of a pedigree with %s', async (_, germplasmDbId, metadata, id = '7') => {
    const ctx = await connect(fetcher, undefined, GERMPLASM_CALLS.slice(0, 3));
    const parents = [{ germplasmDbId: 'p1' }, { germplasmDbId: 'p2' }];
    const attribute = { attributeName: 'Color', attributeValue: 'red' };
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/pedigree'))
        return jsonResponse({ metadata, result: { germplasmDbId, parents } });
      if (url.endsWith('/attributes'))
        return jsonResponse({
          metadata: 'status' in metadata ? metadata : {},
          result: { data: [{ ...attribute, germplasmDbId }] },
        });
      return jsonResponse(envelope({ germplasmDbId: id }));
    });
    const result = await brapiGetGermplasm.handler({ alias: 'default', germplasmDbId: id }, ctx);
    expect(result).toMatchObject({
      parents,
      parentsStatus: 'complete',
      directParentCount: 2,
      attributes: [attribute],
      attributesStatus: 'complete',
      warnings: [],
    });
  });

  it('gives pedigree and attributes the full request timeout and its retries', async () => {
    resetTestServices();
    fetcher = initTestServices({ ...TEST_CONFIG, retryMaxAttempts: 2 });
    const ctx = await connect(fetcher, undefined, GERMPLASM_CALLS.slice(0, 4));
    const attempts = new Map<string, number[]>();
    fetcher.mockImplementation(async (url, timeoutMs) => {
      const route = pathnameOf(url).split('/').at(-1) ?? '';
      const seen = [...(attempts.get(route) ?? []), timeoutMs];
      attempts.set(route, seen);
      if (route !== 'g' && seen.length === 1) throw serviceUnavailable('HTTP 503', { status: 503 });
      if (route === 'pedigree')
        return jsonResponse(envelope({ parents: [{ germplasmDbId: 'p1' }] }));
      if (route === 'attributes')
        return jsonResponse(envelope({ data: [{ attributeName: 'Color' }] }));
      return jsonResponse(envelope({ germplasmDbId: 'g' }));
    });
    const result = await brapiGetGermplasm.handler({ alias: 'default', germplasmDbId: 'g' }, ctx);
    expect(result).toMatchObject({
      parents: [{ germplasmDbId: 'p1' }],
      parentsStatus: 'complete',
      attributes: [{ attributeName: 'Color' }],
      attributesStatus: 'complete',
    });
    expect(attempts.get('pedigree')).toEqual([1_000, 1_000]);
    expect(attempts.get('attributes')).toEqual([1_000, 1_000]);
    // The descendant count only decorates the record.
    expect(attempts.get('progeny')).toHaveLength(1);
  });

  it('retains valid attributes on timeout and propagates cancellation', async () => {
    const ctx = await connect(fetcher, undefined, GERMPLASM_CALLS.slice(0, 3));
    const controller = new AbortController();
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/pedigree')) throw timeout('timeout');
      if (url.endsWith('/attributes'))
        return jsonResponse(envelope({ data: [{ attributeName: 'Color' }] }));
      return jsonResponse(envelope({ germplasmDbId: 'g' }));
    });
    const input = { alias: 'default', germplasmDbId: 'g' };
    const result = await brapiGetGermplasm.handler(input, ctx);
    expect(result).toMatchObject({
      parentsStatus: 'unavailable',
      attributesStatus: 'complete',
      attributes: [{ attributeName: 'Color' }],
    });
    expect(result.warnings).toEqual([expect.stringContaining('timed out')]);
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/pedigree')) controller.abort();
      return jsonResponse(envelope({ germplasmDbId: 'g' }));
    });
    await expect(
      brapiGetGermplasm.handler(input, { ...ctx, signal: controller.signal }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('surfaces NotFound when the germplasm payload is empty', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(jsonResponse(envelope({})));
    await expect(
      brapiGetGermplasm.handler(brapiGetGermplasm.input.parse({ germplasmDbId: 'ghost' }), ctx),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound });
  });

  it('tolerates null values on optional germplasm fields (Cassavabase shape)', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockImplementation(async (url: string) => {
      const path = pathnameOf(url);
      if (path.endsWith('/germplasm/2372141')) {
        return jsonResponse(
          envelope({
            germplasmDbId: '2372141',
            germplasmName: 'unknown_accession',
            commonCropName: 'cassava,manioc,tapioca,yuca',
            genus: 'Manihot',
            species: 'Manihot esculenta',
            // Cassavabase null fields:
            subtaxa: null,
            subtaxaAuthority: null,
            speciesAuthority: null,
            biologicalStatusOfAccessionDescription: null,
          }),
        );
      }
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });
    const result = await brapiGetGermplasm.handler(
      brapiGetGermplasm.input.parse({ germplasmDbId: '2372141' }),
      ctx,
    );
    expect(result.germplasm.germplasmDbId).toBe('2372141');
    expect(result.germplasm.subtaxa).toBeNull();
  });
});
