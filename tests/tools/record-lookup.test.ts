/**
 * @fileoverview Exact singleton identity and collection fallback at the HTTP boundary.
 * @module tests/tools/record-lookup
 */
import { JsonRpcErrorCode, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brapiGermplasmResource } from '@/mcp-server/resources/definitions/brapi-germplasm.resource.js';
import { brapiStudyResource } from '@/mcp-server/resources/definitions/brapi-study.resource.js';
import { brapiVariableResource } from '@/mcp-server/resources/definitions/brapi-variable.resource.js';
import { brapiGermplasmPerformance } from '@/mcp-server/tools/definitions/brapi-germplasm-performance.tool.js';
import { brapiGetImage } from '@/mcp-server/tools/definitions/brapi-get-image.tool.js';
import { brapiGetStudy } from '@/mcp-server/tools/definitions/brapi-get-study.tool.js';
import { brapiSubmitObservations } from '@/mcp-server/tools/definitions/brapi-submit-observations.tool.js';
import {
  BASE_URL,
  connectTestServer,
  envelope,
  initTestServices,
  jsonResponse,
  type MockFetcher,
  resetTestServices,
  runWireContract,
} from './_tool-test-helpers.js';

describe('record lookup', () => {
  let fetcher: MockFetcher;
  beforeEach(() => {
    fetcher = initTestServices();
  });
  afterEach(resetTestServices);
  async function connect(...services: string[]) {
    const calls = services.map((service) => ({
      service,
      versions: ['2.1'],
      methods: service.startsWith('search/') ? ['POST'] : ['GET'],
    }));
    fetcher.mockImplementation(async (url) =>
      jsonResponse(envelope(url.endsWith('/serverinfo') ? { calls } : { data: [] })),
    );
    const ctx = createMockContext({ errors: brapiGetStudy.errors });
    vi.stubEnv('BRAPI_DEFAULT_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_DEFAULT_BEARER_TOKEN', 'test');
    await connectTestServer(ctx, { baseUrl: BASE_URL });
    fetcher.mockReset();
    return ctx;
  }
  function missing(): never {
    throw serviceUnavailable('HTTP 404', { status: 404 });
  }
  const record = { studyDbId: 's', studyName: 'Study' };
  it('keeps working unadvertised detail GETs without adding a request', async () => {
    const ctx = await connect('studies');
    fetcher.mockImplementation(async () => jsonResponse(envelope(record)));
    expect((await brapiGetStudy.handler({ studyDbId: 's', alias: 'default' }, ctx)).study).toEqual(
      record,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(['studies', 'studies/{studyDbId}'])(
    'uses the detail route with %s and checks the returned ID',
    async (service) => {
      const { state } = await connect(service);
      fetcher.mockImplementation(async () => jsonResponse(envelope({ studyDbId: 'other' })));
      const result = await runToolContract(
        {
          ...brapiGetStudy,
          handler: (args, ctx) => brapiGetStudy.handler(args, { ...ctx, state }),
        } satisfies typeof brapiGetStudy,
        { studyDbId: 's' },
      );
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'record_lookup_inconclusive',
            recovery: { hint: expect.stringContaining('DbId') },
          },
        },
      });
      expect(JSON.stringify(result.content)).toContain('record_lookup_inconclusive');
      expect(JSON.stringify(result.content)).toContain('DbId');
    },
  );
  it.each([
    ['numeric', { studyDbId: 7, studyName: 'Seven' }, '7', '7'],
    ['differently cased', { studyDbId: 'ABC', studyName: 'Seven' }, 'abc', 'ABC'],
  ])('reads a detail record with a %s DbId', async (_, raw, studyDbId, returned) => {
    const { state } = await connect('studies/{studyDbId}', 'observations');
    fetcher.mockImplementation(async () => jsonResponse(envelope(raw)));
    const study = await runToolContract(
      {
        ...brapiGetStudy,
        handler: (args, ctx) => brapiGetStudy.handler(args, { ...ctx, state }),
      } satisfies typeof brapiGetStudy,
      { studyDbId },
    );
    expect(study.structuredContent).toMatchObject({ study: { studyDbId: returned } });
    expect(JSON.stringify(study.content)).toContain('Seven');
    const preview = await runWireContract(
      {
        ...brapiSubmitObservations,
        handler: (args, ctx) => brapiSubmitObservations.handler(args, { ...ctx, state }),
      } satisfies typeof brapiSubmitObservations,
      {
        studyDbId,
        observations: [{ observationUnitDbId: 'u', observationVariableDbId: 'v', value: '42' }],
      },
    );
    expect(preview.structuredContent).toMatchObject({
      result: { studyDbId: returned, studyName: 'Seven' },
    });
    expect(JSON.stringify(preview.content)).toContain(returned);
  });
  it.each([null, record])(
    'surfaces detail ERROR with result %j and stops writes',
    async (result) => {
      const { state } = await connect('studies', 'observations');
      const status = [
        { messageType: 'error', message: 'Sign in again' },
        { messageType: 'ERROR', message: 'token=private' },
        { messageType: 'INFO', message: 'Not an error' },
      ];
      fetcher.mockImplementation(async () => jsonResponse({ metadata: { status }, result }));
      const study = await runWireContract(
        {
          ...brapiGetStudy,
          handler: (args, ctx) => brapiGetStudy.handler(args, { ...ctx, state }),
        } satisfies typeof brapiGetStudy,
        { studyDbId: 's' },
      );
      const submission = await runWireContract(
        {
          ...brapiSubmitObservations,
          handler: (args, ctx) => brapiSubmitObservations.handler(args, { ...ctx, state }),
        } satisfies typeof brapiSubmitObservations,
        {
          studyDbId: 's',
          mode: 'apply',
          force: true,
          observations: [{ observationUnitDbId: 'u', observationVariableDbId: 'v', value: '1' }],
        },
      );
      for (const output of [study, submission]) {
        expect(output.structuredContent).toMatchObject({
          error: {
            data: {
              reason: 'upstream_error_status',
              upstreamMessage: 'Sign in again',
              recovery: { hint: expect.stringContaining('access') },
            },
          },
        });
        expect(JSON.stringify(output.content)).toContain('Sign in again');
        expect(JSON.stringify(output)).not.toMatch(/private|Not an error/);
      }
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['studies', { currentPage: 1, totalPages: 1 }],
    ['search/studies', { totalCount: 0 }],
  ] as const)(
    'trusts an exact ID in %s despite inconsistent paging',
    async (service, pagination) => {
      const ctx = await connect(service);
      fetcher.mockImplementation(async (url) =>
        url.endsWith('/s') || url.endsWith('/absent')
          ? missing()
          : jsonResponse(envelope({ data: [{ studyDbId: 'S' }, record] }, pagination)),
      );
      expect(
        (await brapiGetStudy.handler({ alias: 'default', studyDbId: 's' }, ctx)).study,
      ).toEqual(record);
      await expect(
        brapiGetStudy.handler({ alias: 'default', studyDbId: 'absent' }, ctx),
      ).rejects.toMatchObject({ data: { reason: 'record_lookup_inconclusive' } });
    },
  );

  it.each([
    [['ABC', 'abc'], 'abc'],
    [['ABC'], undefined],
  ] as const)('matches collection IDs exactly in %j', async (ids, expected) => {
    const { state } = await connect('studies');
    fetcher.mockImplementation(async (url) =>
      url.endsWith('/abc')
        ? missing()
        : jsonResponse(envelope({ data: ids.map((studyDbId) => ({ studyDbId })) })),
    );
    const result = await runWireContract(
      {
        ...brapiGetStudy,
        handler: (args, ctx) => brapiGetStudy.handler(args, { ...ctx, state }),
      } satisfies typeof brapiGetStudy,
      { studyDbId: 'abc' },
    );
    expect(result.structuredContent).toMatchObject(
      expected
        ? { study: { studyDbId: expected } }
        : { error: { data: { reason: 'study_not_found' } } },
    );
  });

  it('scopes companion counts to the resolved study', async () => {
    const ctx = await connect('studies', 'observationunits');
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/s')) return jsonResponse(envelope({ studyDbId: 'S' }));
      const match = Array.from(new URL(url).searchParams.values()).includes('S');
      return jsonResponse(envelope({ data: [] }, { totalCount: match ? 4 : 0 }));
    });
    expect(await brapiGetStudy.handler({ alias: 'default', studyDbId: 's' }, ctx)).toMatchObject({
      study: { studyDbId: 'S' },
      observationUnitCount: 4,
    });
  });

  it('reads pedigree for the resolved germplasm', async () => {
    const { state } = await connect('germplasm', 'germplasm/{germplasmDbId}/pedigree');
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/g')) return jsonResponse(envelope({ germplasmDbId: 'G' }));
      if (!url.endsWith('/G/pedigree')) missing();
      return jsonResponse(envelope({ parents: [{ germplasmDbId: 'p' }] }));
    });
    const result = await brapiGermplasmResource.handler(
      { germplasmDbId: 'g' },
      { ...createMockContext({ errors: brapiGermplasmResource.errors }), state },
    );
    expect(result).toMatchObject({ parents: [{ germplasmDbId: 'p' }] });
  });

  it('keeps observations for the resolved germplasm', async () => {
    const { state } = await connect('germplasm', 'observations');
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/g')) return jsonResponse(envelope({ germplasmDbId: 'G' }));
      return jsonResponse(
        envelope(
          {
            data: [
              {
                studyDbId: 's',
                germplasmDbId: 'G',
                observationVariableDbId: 'v',
                value: '1',
              },
            ],
          },
          { totalCount: 1 },
        ),
      );
    });
    const result = await runWireContract(
      {
        ...brapiGermplasmPerformance,
        handler: (args, ctx) => brapiGermplasmPerformance.handler(args, { ...ctx, state }),
      } satisfies typeof brapiGermplasmPerformance,
      { germplasmDbId: 'g', studyDbIds: ['s'] },
    );
    expect(result.structuredContent).toMatchObject({ germplasmDbId: 'G', studyCount: 1 });
    expect(JSON.stringify(result.content)).toContain('G');
  });

  it('fetches only verified image bytes and keeps detail errors per image', async () => {
    const { state } = await connect('images', 'images/{imageDbId}/imagecontent');
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/x')) return jsonResponse(envelope({ imageDbId: 'X' }));
      if (url.endsWith('/y'))
        return jsonResponse({
          metadata: { status: [{ messageType: 'ERROR', message: 'Denied' }] },
          result: { imageDbId: 'y' },
        });
      if (!url.endsWith('/X/imagecontent')) missing();
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/jpeg' } });
    });
    const result = await runToolContract(
      {
        ...brapiGetImage,
        handler: (args, ctx) => brapiGetImage.handler(args, { ...ctx, state }),
      } satisfies typeof brapiGetImage,
      { imageDbIds: ['x', 'y'] },
    );
    expect(result.structuredContent).toMatchObject({
      images: [{ metadata: { imageDbId: 'X' } }],
      errors: [{ imageDbId: 'y', error: expect.stringContaining('Denied') }],
    });
    expect(result.content.filter((c) => c.type === 'image')).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('finds a numeric DbId through the list route', async () => {
    const ctx = await connect('studies');
    fetcher.mockImplementation(async (url) =>
      url.endsWith('/7')
        ? missing()
        : jsonResponse(envelope({ data: [{ studyDbId: 6 }, { studyDbId: 7 }] })),
    );
    expect(
      (await brapiGetStudy.handler({ alias: 'default', studyDbId: '7' }, ctx)).study,
    ).toMatchObject({ studyDbId: '7' });
  });
  it('finds an exact study on a later page for both tool and resource', async () => {
    const { state } = await connect('studies');
    fetcher.mockImplementation(async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/s')) missing();
      expect(searchParams.get('studyDbId')).toBe('s');
      const page = Number(searchParams.get('page'));
      return jsonResponse(
        envelope(
          { data: page === 2 ? [record] : [{ studyDbId: String(page) }] },
          { totalCount: 3, pageSize: 1, currentPage: page },
        ),
      );
    });
    const result = await runToolContract(
      {
        ...brapiGetStudy,
        handler: (args, ctx) => brapiGetStudy.handler(args, { ...ctx, state }),
      } satisfies typeof brapiGetStudy,
      { studyDbId: 's' },
    );
    expect(result.structuredContent).toMatchObject({ study: record });
    expect(JSON.stringify(result.content)).toContain('Study');
    expect(
      await brapiStudyResource.handler(
        { studyDbId: 's' },
        { ...createMockContext({ errors: brapiStudyResource.errors }), state },
      ),
    ).toMatchObject({ study: record });
    for (const [, , , opts] of fetcher.mock.calls)
      expect(opts.headers).toMatchObject({ Authorization: 'Bearer test' });
  });
  it.each([
    ['empty', [], { totalCount: 0 }, 'study_not_found'],
    ['ignored', [{ studyDbId: 'other' }], { totalCount: 1 }, 'study_not_found'],
    ['incomplete', [], { totalCount: 2 }, 'record_lookup_inconclusive'],
    ['wrong page', [], { currentPage: 2 }, 'record_lookup_inconclusive'],
    [
      'repeated',
      [{ studyDbId: 'other' }],
      { totalCount: 3, pageSize: 1 },
      'record_lookup_inconclusive',
    ],
    ['missing id', [{}], {}, 'record_lookup_inconclusive'],
    ['missing array', null, {}, 'record_lookup_inconclusive'],
  ] as const)('classifies %s fallback', async (_, data, pagination, reason) => {
    const ctx = await connect('studies');
    fetcher.mockImplementation(async (url) =>
      url.endsWith('/s') ? missing() : jsonResponse(envelope({ data }, pagination)),
    );
    await expect(
      brapiGetStudy.handler({ studyDbId: 's', alias: 'default' }, ctx),
    ).rejects.toMatchObject({ data: { reason } });
  });
  it.each([401, 403, 500, 0])('does not fall back on %i', async (status) => {
    const ctx = await connect('studies');
    fetcher.mockImplementation(async () => {
      throw status ? serviceUnavailable('HTTP', { status }) : timeout('timeout');
    });
    const code =
      status === 401
        ? JsonRpcErrorCode.Unauthorized
        : status === 403
          ? JsonRpcErrorCode.Forbidden
          : status === 500
            ? JsonRpcErrorCode.NotFound
            : JsonRpcErrorCode.Timeout;
    await expect(
      brapiGetStudy.handler({ studyDbId: 's', alias: 'default' }, ctx),
    ).rejects.toMatchObject({ code });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('moves from absent detail and list to a supported search', async () => {
    const ctx = await connect('studies', 'search/studies');
    fetcher.mockImplementation(async (url, _ms, _ctx, opts) => {
      if (!url.endsWith('/search/studies')) missing();
      expect(JSON.parse(String(opts.body))).toMatchObject({ studyDbIds: ['s'] });
      return jsonResponse(envelope({ data: [record] }));
    });
    expect((await brapiGetStudy.handler({ alias: 'default', studyDbId: 's' }, ctx)).study).toEqual(
      record,
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('takes a 404 from an advertised detail route as the answer', async () => {
    const { state } = await connect('studies/{studyDbId}', 'studies', 'observations');
    fetcher.mockImplementation(async (url) =>
      url.endsWith('/s')
        ? missing()
        : jsonResponse(envelope({ data: [{ studyDbId: 'other' }] }, { totalCount: 9_000 })),
    );
    const study = await runWireContract(
      {
        ...brapiGetStudy,
        handler: (args, ctx) => brapiGetStudy.handler(args, { ...ctx, state }),
      } satisfies typeof brapiGetStudy,
      { studyDbId: 's' },
    );
    expect(study.structuredContent).toMatchObject({
      error: { data: { reason: 'study_not_found' } },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const preview = await runWireContract(
      {
        ...brapiSubmitObservations,
        handler: (args, ctx) => brapiSubmitObservations.handler(args, { ...ctx, state }),
      } satisfies typeof brapiSubmitObservations,
      {
        studyDbId: 's',
        observations: [{ observationUnitDbId: 'u', observationVariableDbId: 'v', value: '42' }],
      },
    );
    expect(preview.structuredContent).toMatchObject({
      error: { data: { reason: 'study_not_found' } },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['one object', { code: 200 }, 'study_not_found'],
    ['a lowercase error', [{ messageType: 'error' }], 'record_lookup_inconclusive'],
  ])('reads a list answer whose status is %s', async (_, status, reason) => {
    const ctx = await connect('studies');
    fetcher.mockImplementation(async (url) =>
      url.endsWith('/s')
        ? missing()
        : jsonResponse({ metadata: { status }, result: { data: [{ studyDbId: 'other' }] } }),
    );
    await expect(
      brapiGetStudy.handler({ studyDbId: 's', alias: 'default' }, ctx),
    ).rejects.toMatchObject({ data: { reason } });
  });
  it('reports an inconclusive lookup after a capped walk', async () => {
    const ctx = await connect('studies');
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/s')) missing();
      const page = Number(new URL(url).searchParams.get('page'));
      return jsonResponse(
        envelope(
          { data: [{ studyDbId: String(page) }] },
          { pageSize: 1, totalCount: 51, currentPage: page },
        ),
      );
    });
    await expect(
      brapiGetStudy.handler({ alias: 'default', studyDbId: 's' }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'record_lookup_inconclusive' } });
    expect(fetcher).toHaveBeenCalledTimes(51);
  });
  it('uses observationVariableDbId for variables', async () => {
    const { state } = await connect('variables');
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('/v')) missing();
      expect(new URL(url).searchParams.get('observationVariableDbId')).toBe('v');
      return jsonResponse(envelope({ data: [{ observationVariableDbId: 'v' }] }));
    });
    expect(
      await brapiVariableResource.handler(
        { observationVariableDbId: 'v' },
        { ...createMockContext({ errors: brapiVariableResource.errors }), state },
      ),
    ).toEqual({ observationVariableDbId: 'v' });
  });
  it('polls search-only germplasm for both resource and performance', async () => {
    const { state } = await connect('search/germplasm', 'observations');
    fetcher.mockImplementation(async (url, _ms, _ctx, opts) => {
      if (url.endsWith('/search/germplasm')) {
        expect(JSON.parse(String(opts.body))).toMatchObject({ germplasmDbIds: ['g'] });
        return jsonResponse(envelope({ searchResultsDbId: 'job' }));
      }
      if (url.includes('/search/germplasm/job'))
        return jsonResponse(envelope({ data: [{ germplasmDbId: 'g', germplasmName: 'Name' }] }));
      if (url.includes('/observations'))
        return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
      throw new Error('unexpected request');
    });
    expect(
      await brapiGermplasmResource.handler(
        { germplasmDbId: 'g' },
        { ...createMockContext({ errors: brapiGermplasmResource.errors }), state },
      ),
    ).toMatchObject({
      germplasm: { germplasmName: 'Name' },
      parentsStatus: 'unavailable',
      attributesStatus: 'unavailable',
    });
    const result = await runWireContract(
      {
        ...brapiGermplasmPerformance,
        handler: (args, ctx) => brapiGermplasmPerformance.handler(args, { ...ctx, state }),
      } satisfies typeof brapiGermplasmPerformance,
      { germplasmDbId: 'g', studyDbIds: ['s'] },
    );
    expect(result.structuredContent).toMatchObject({ germplasmName: 'Name' });
    expect(JSON.stringify(result.content)).toContain('Name');
  });
  it.each(['images', 'search/images'])(
    'validates each %s record before fetching bytes',
    async (service) => {
      const { state } = await connect(service, 'images/{imageDbId}/imagecontent');
      const metas = [
        {
          imageDbId: 'x',
          description: null,
          copyright: null,
          imageWidth: null,
          imageHeight: '13',
          extension: 'kept',
        },
        { imageDbId: 'y', imageWidth: 0, imageHeight: '40' },
        { imageDbId: 'bad', description: 123 },
        { imageDbId: 'bool', imageWidth: false },
        { imageDbId: 'wrong' },
      ];
      fetcher.mockImplementation(async (url, _ms, _ctx, opts) => {
        if (url.endsWith('/imagecontent'))
          return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/jpeg' } });
        if (url.endsWith('/search/images')) {
          const id = JSON.parse(String(opts.body)).imageDbIds[0];
          return jsonResponse(envelope({ data: metas.filter((m) => m.imageDbId === id) }));
        }
        const id = url.split('/').at(-1);
        return jsonResponse(envelope(metas.find((m) => m.imageDbId === id) ?? metas[4]));
      });
      const result = await runToolContract(
        {
          ...brapiGetImage,
          handler: (args, ctx) => brapiGetImage.handler(args, { ...ctx, state }),
        } satisfies typeof brapiGetImage,
        { imageDbIds: ['x', 'y', 'bad', 'bool', 'z'] },
      );
      expect(result.structuredContent).toMatchObject({
        images: [
          { metadata: { imageHeight: 13, extension: 'kept' } },
          { metadata: { imageWidth: 0, imageHeight: 40 } },
        ],
        errors: [{ imageDbId: 'bad' }, { imageDbId: 'bool' }, { imageDbId: 'z' }],
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain('null');
      expect(result.content.filter((c) => c.type === 'image')).toHaveLength(2);
      expect(JSON.stringify(result.content)).toContain('imageHeight: 13');
      expect(JSON.stringify(result.content)).toContain('0×40');
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/imagecontent'))).toHaveLength(2);
    },
  );
  it('verifies the study through a list in preview mode', async () => {
    const { state } = await connect('observations', 'studies');
    fetcher.mockImplementation(async (url) =>
      url.endsWith('/s') ? missing() : jsonResponse(envelope({ data: [record] })),
    );
    const result = await runWireContract(
      {
        ...brapiSubmitObservations,
        handler: (args, ctx) => brapiSubmitObservations.handler(args, { ...ctx, state }),
      } satisfies typeof brapiSubmitObservations,
      {
        studyDbId: 's',
        observations: [{ observationUnitDbId: 'u', observationVariableDbId: 'v', value: '42' }],
      },
    );
    expect(result.structuredContent).toMatchObject({ result: { studyName: 'Study' } });
    expect(JSON.stringify(result.content)).toContain('Study');
  });
});
