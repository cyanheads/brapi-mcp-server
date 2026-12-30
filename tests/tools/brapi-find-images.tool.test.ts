/**
 * @fileoverview End-to-end tests for `brapi_find_images` — capability gate,
 * filter forwarding, distribution computation across MIME / study / unit /
 * ontology terms, dataframe spillover, sparse upstream rows.
 *
 * @module tests/tools/brapi-find-images.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, timeout, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { brapiFindImages } from '@/mcp-server/tools/definitions/brapi-find-images.tool.js';
import {
  connectTestServer,
  envelope,
  firstText,
  initTestServices,
  jsonResponse,
  type MockFetcher,
  pathnameOf,
  resetTestServices,
} from './_tool-test-helpers.js';

function imgRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    imageDbId: 'img-1',
    imageName: 'plot-001',
    imageFileName: 'plot-001.jpg',
    mimeType: 'image/jpeg',
    studyDbId: 's-1',
    studyName: 'Cassava 2022',
    observationUnitDbId: 'ou-1',
    observationUnitName: 'plot-001',
    descriptiveOntologyTerms: ['CO_334:plot'],
    imageWidth: 1024,
    imageHeight: 768,
    ...extra,
  };
}

async function connect(fetcher: MockFetcher, calls = ['images'], serverName = 'Test') {
  fetcher.mockImplementation(async (url: string) => {
    const path = pathnameOf(url);
    if (path.endsWith('/serverinfo')) {
      return jsonResponse(
        envelope({
          serverName,
          calls: calls.map((service) => ({
            service,
            methods: [service.startsWith('search/') ? 'POST' : 'GET'],
            versions: ['2.1'],
          })),
        }),
      );
    }
    if (path.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
    return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
  });
  const ctx = createMockContext({ tenantId: 't1', errors: brapiFindImages.errors });
  await connectTestServer(ctx);
  fetcher.mockReset();
  return ctx;
}

describe('brapi_find_images tool', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  it.each([['images'], ['images', 'search/images']])(
    'rejects a wholly dropped study scope on %s',
    async (...calls) => {
      const ctx = await connect(fetcher, calls);
      await expect(
        brapiFindImages.handler(brapiFindImages.input.parse({ studies: ['s1'] }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'all_filters_dropped' } });
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('returns rows with distributions across MIME, study, ontology, unit', async () => {
    const ctx = await connect(fetcher, ['images', 'search/images']);
    const rows = [
      imgRow(),
      imgRow({ imageDbId: 'img-2', mimeType: 'image/png' }),
      imgRow({
        imageDbId: 'img-3',
        descriptiveOntologyTerms: ['CO_334:plot', 'CO_334:canopy'],
      }),
    ];
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: rows }, { totalCount: rows.length })));

    const result = await brapiFindImages.handler(
      brapiFindImages.input.parse({
        studies: ['s-1'],
        imageFileNames: ['plot-001.jpg'],
        mimeTypes: ['image/jpeg', 'image/png'],
        extraFilters: { imageDbId: 'img-1' },
      }),
      ctx,
    );

    expect(getEnrichment(ctx).returnedCount).toBe(3);
    expect(result.distributions.mimeType).toEqual({ 'image/jpeg': 2, 'image/png': 1 });
    expect(result.distributions.descriptiveOntologyTerms).toEqual({
      'CO_334:plot': 3,
      'CO_334:canopy': 1,
    });

    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.pathname).toMatch(/search\/images$/);
    const body = JSON.parse(String(fetcher.mock.calls[0]![3].body));
    expect(body).not.toHaveProperty('studyDbIds');
    expect(body).toMatchObject({
      imageDbIds: ['img-1'],
      imageFileNames: ['plot-001.jpg'],
      mimeTypes: ['image/jpeg', 'image/png'],
    });
    expect(getEnrichment(ctx).warnings).toContainEqual(expect.stringContaining('studyDbIds'));
  });

  it('throws ValidationError when /images is not advertised', async () => {
    const ctx = await connect(fetcher, ['studies']);
    await expect(
      brapiFindImages.handler(brapiFindImages.input.parse({}), ctx),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError });
  });

  it('handles sparse rows with no descriptiveOntologyTerms field', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(
      jsonResponse(envelope({ data: [{ imageDbId: 'img-only-id' }] }, { totalCount: 1 })),
    );
    const result = await brapiFindImages.handler(brapiFindImages.input.parse({}), ctx);
    expect(getEnrichment(ctx).returnedCount).toBe(1);
    expect(Object.keys(result.distributions.descriptiveOntologyTerms)).toHaveLength(0);
  });

  it('accepts upstream rows with explicit null fields (sparse-server shape)', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(
      jsonResponse(
        envelope(
          {
            data: [
              {
                imageDbId: 'img-1',
                imageName: null,
                imageFileName: null,
                imageFileSize: null,
                imageHeight: null,
                imageWidth: null,
                mimeType: null,
                imageTimeStamp: null,
                imageURL: null,
                observationUnitDbId: null,
                observationDbIds: null,
                studyDbId: null,
                copyright: null,
                description: null,
              },
            ],
          },
          { totalCount: 1 },
        ),
      ),
    );
    const result = await brapiFindImages.handler(brapiFindImages.input.parse({}), ctx);
    expect(getEnrichment(ctx).returnedCount).toBe(1);
    expect(result.results[0]?.imageDbId).toBe('img-1');
    expect(result.results[0]?.imageTimeStamp).toBeNull();
  });

  it('coerces numeric-string imageHeight/imageWidth/imageFileSize at output validation', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(
      jsonResponse(
        envelope(
          {
            data: [
              {
                imageDbId: 'img-coerce',
                // T3 / Breedbase emit dimensions as strings; the schema coerces
                // so output validation doesn't reject the payload.
                imageHeight: '480',
                imageWidth: '640',
                imageFileSize: '12345',
              },
            ],
          },
          { totalCount: 1 },
        ),
      ),
    );
    const result = await brapiFindImages.handler(brapiFindImages.input.parse({}), ctx);
    const parsed = brapiFindImages.output.parse(result);
    expect(parsed.results[0]?.imageHeight).toBe(480);
    expect(parsed.results[0]?.imageWidth).toBe(640);
    expect(parsed.results[0]?.imageFileSize).toBe(12345);
  });

  it('checks study scope locally and keeps the SGN MIME filter on the wire', async () => {
    const ctx = await connect(fetcher, ['images'], 'CassavaBase');
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [] }, { totalCount: 0 })));

    await brapiFindImages.handler(
      brapiFindImages.input.parse({
        studies: ['s-1'],
        mimeTypes: ['image/jpeg'],
      }),
      ctx,
    );

    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.has('studyDbId')).toBe(false);
    expect(getEnrichment(ctx).appliedFilters).toMatchObject({
      clientSide: { studyDbIds: ['s-1'] },
    });
    expect(url.searchParams.getAll('mimeType')).toEqual(['image/jpeg']);
    expect(url.searchParams.has('studyDbIds')).toBe(false);
    expect(url.searchParams.has('mimeTypes')).toBe(false);
  });

  it('format() renders image metadata including mime, dims, study', async () => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [imgRow()] }, { totalCount: 1 })));
    const result = await brapiFindImages.handler(brapiFindImages.input.parse({}), ctx);
    const text = firstText(brapiFindImages.format?.(brapiFindImages.output.parse(result)));
    expect(text).toContain('img-1');
    expect(text).toContain('image/jpeg');
    expect(text).toContain('1024×768');
    expect(text).toContain('Cassava 2022');
  });
});

describe('brapi_find_images inline budget (#66)', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  /** Serve a paged /images list, failing walk pages from `failFromPage`; any other host fails the call. */
  function serve(rows: Record<string, unknown>[], failFromPage = Number.POSITIVE_INFINITY): void {
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      if (u.hostname !== 'brapi.example.org' || u.pathname !== '/brapi/v2/images') {
        throw new Error(`unmocked fetch: ${u.href}`);
      }
      const page = Number.parseInt(u.searchParams.get('page') ?? '0', 10);
      const pageSize = Number.parseInt(u.searchParams.get('pageSize') ?? '10', 10);
      if (page >= failFromPage) return jsonResponse({ error: 'upstream down' }, 500);
      return jsonResponse(
        envelope(
          { data: rows.slice(page * pageSize, page * pageSize + pageSize) },
          { totalCount: rows.length },
        ),
      );
    });
  }

  async function call(ctx: Context, input: Record<string, unknown>, signal?: AbortSignal) {
    const definition = {
      ...brapiFindImages,
      handler: (parsed, contractCtx) =>
        brapiFindImages.handler(parsed, { ...contractCtx, state: ctx.state }),
    } satisfies typeof brapiFindImages;
    const result = await runToolContract(definition, input, {
      context: { tenantId: 't1', ...(signal && { signal }) },
    });
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    return { result, structured: result.structuredContent as Record<string, unknown>, text };
  }

  const images = (n: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, (_, i) => imgRow({ imageDbId: `img-${i + 1}`, ...extra }));

  it.each(['studies', 'imageFileNames'])(
    'names the rejected %s scope separately from local MIME',
    async (key) => {
      const ctx = await connect(fetcher);
      const { structured, text } = await call(ctx, { [key]: ['s1'], mimeTypes: ['image/png'] });
      expect(structured).toMatchObject({
        error: {
          message: expect.stringContaining(key),
          data: {
            reason: 'all_filters_dropped',
            dialect: 'spec',
            dropped: [key === 'studies' ? 'studyDbIds' : key],
          },
        },
      });
      expect(text).toContain(key);
      expect(text).toContain('Local filters cannot narrow');
      expect(text).not.toContain('Every filter');
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('sends MIME scope to image search even when study scope is unsupported', async () => {
    const ctx = await connect(fetcher, ['images', 'search/images']);
    fetcher.mockResolvedValueOnce(jsonResponse(envelope({ data: [imgRow()] })));
    const { structured, text } = await call(ctx, { studies: ['s1'], mimeTypes: ['image/jpeg'] });
    expect(structured).toMatchObject({ appliedFilters: { mimeTypes: ['image/jpeg'] } });
    expect(text).toContain('studyDbIds');
    expect(pathnameOf(fetcher.mock.calls[0]?.[0])).toBe('/brapi/v2/search/images');
  });

  it('reports the failed SGN image combination and the safe HTTP reason', async () => {
    const ctx = await connect(fetcher, ['images'], 'CassavaBase');
    fetcher.mockImplementation(async (url) => {
      if (new URL(url).searchParams.get('imageDbId') === 'bad')
        throw await httpErrorFromResponse(
          jsonResponse(
            {
              metadata: { status: [{ message: 'Offline' }] },
            },
            503,
          ),
        );
      return jsonResponse(envelope({ data: [imgRow()] }, { totalCount: 1 }));
    });
    const { structured, text } = await call(ctx, { images: ['img-1', 'bad'] });
    expect(structured.warnings).toContainEqual(
      expect.stringMatching(/bad.*\. The scan stopped \(page 0.*HTTP 503.*Offline/),
    );
    expect(text).toContain('Offline');
  });

  it('reports skipped image combinations even when every requested page succeeded', async () => {
    const ctx = await connect(fetcher, ['images'], 'CassavaBase');
    fetcher.mockImplementation(async (url) => {
      const id = new URL(String(url)).searchParams.get('imageDbId');
      return jsonResponse(envelope({ data: [imgRow({ imageDbId: id })] }, { totalCount: 1 }));
    });
    const ids = Array.from({ length: 53 }, (_, i) => String(i + 1));
    const { structured, text } = await call(ctx, { images: ids, loadLimit: 2 });
    expect(fetcher).toHaveBeenCalledTimes(50);
    expect(structured).toMatchObject({
      hasMore: true,
      dataframe: { rowCount: 50, truncated: true },
      warnings: expect.arrayContaining([expect.stringContaining('Skipped 3')]),
    });
    expect(text).toContain('Skipped 3');
  });

  it('recovers a missing second SGN page and verifies study, observation, term and file together', async () => {
    const ctx = await connect(fetcher, ['images', 'observationunits'], 'CassavaBase');
    const requests: URL[] = [];
    const rows = images(13).map((r, i) => ({
      ...r,
      studyDbId: null,
      observationUnitDbId: `u${i}`,
      observationDbIds: [i],
      imageName: i < 9 ? 'irrelevant' : 'display.jpg',
    }));
    fetcher.mockImplementation(async (url) => {
      const u = new URL(String(url));
      requests.push(u);
      if (u.pathname.endsWith('/observationunits')) {
        const data = [
          { observationUnitDbId: 'u10', studyDbId: 's' },
          { observationUnitDbId: 'u11', studyDbId: 'other' },
          { observationUnitDbId: 'u12', studyDbId: 's' },
        ];
        return jsonResponse(envelope({ data }, { totalCount: 3 }));
      }
      const size = Number(u.searchParams.get('pageSize'));
      const page = Number(u.searchParams.get('page'));
      return jsonResponse(
        envelope(
          { data: page ? [] : rows.slice(0, size) },
          { currentPage: page, pageSize: size, totalCount: 13, totalPages: Math.ceil(13 / size) },
        ),
      );
    });
    const { result, structured, text } = await call(ctx, {
      loadLimit: 1,
      studies: ['s'],
      observations: ['10', '11', '12'],
      imageFileNames: ['display.jpg'],
      descriptiveOntologyTerms: ['CO_334:plot'],
    });
    expect(result.isError).toBeFalsy();
    expect(structured).toMatchObject({
      totalCount: 2,
      upstreamTotalCount: 13,
      returnedCount: 1,
      results: [{ imageDbId: 'img-11', observationDbIds: ['10'] }],
      dataframe: { rowCount: 2 },
      appliedFilters: { clientSide: { studyDbIds: ['s'] } },
    });
    expect(
      requests
        .filter((u) => u.pathname.endsWith('/images'))
        .map((u) => u.searchParams.get('pageSize')),
    ).toEqual(['10', '10', '13']);
    expect(
      requests.some(
        (u) => u.pathname.endsWith('/observationunits') && u.searchParams.get('studyDbId') === 's',
      ),
    ).toBe(true);
    expect(text).toContain('img-11');
    expect(text).not.toContain('img-12');
  });

  it.each(['ok', 'timeout', 'malformed', 'duplicate', 'clamp', 'conflict'])(
    'keeps verified SGN prefixes on page recovery (%s)',
    async (mode) => {
      const ctx = await connect(fetcher, ['images'], 'Breedbase');
      const rows = images(12);
      fetcher.mockImplementation(async (url) => {
        const params = new URL(String(url)).searchParams;
        const page = Number(params.get('page'));
        const size = Number(params.get('pageSize'));
        const recovering = size === 12;
        if (recovering && mode === 'timeout') throw timeout('No response');
        if (recovering && mode === 'malformed') return jsonResponse({}, 503);
        const data = page
          ? mode === 'ok'
            ? rows.slice(10)
            : []
          : recovering && mode === 'duplicate'
            ? [...rows.slice(0, 11), rows[0]]
            : rows.slice(0, mode === 'clamp' ? 10 : size);
        return jsonResponse(
          envelope(
            { data },
            {
              totalCount: recovering && mode === 'conflict' ? 13 : 12,
              currentPage: page,
              pageSize: size,
            },
          ),
        );
      });
      const { structured, text } = await call(ctx, { loadLimit: 2 });
      if (mode === 'ok') {
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(structured).toMatchObject({ dataframe: { rowCount: 12 } });
        expect(structured).not.toHaveProperty('dataframe.truncated');
      } else {
        expect(structured).toMatchObject({ dataframe: { truncated: true }, hasMore: true });
        expect(text).toMatch(/partial|stopped|incomplete/i);
      }
    },
  );

  /** Every way an added SGN read can fail, as the real fetch and envelope parser report it. */
  const failedReads: [string, () => Promise<Response>][] = [
    ...[400, 401, 403, 404, 413, 422, 429, 500].map((status): [string, () => Promise<Response>] => [
      `HTTP ${status}`,
      async () => {
        throw await httpErrorFromResponse(new Response('refused', { status }));
      },
    ]),
    [
      'timeout',
      async () => {
        throw timeout('No response');
      },
    ],
    [
      'dropped connection',
      async () => {
        throw new TypeError('terminated');
      },
    ],
    ['no envelope', async () => jsonResponse({ error: 'unavailable' })],
    ['HTML', async () => new Response('<html>Checking your browser</html>')],
    [
      'ERROR status without a result',
      async () =>
        jsonResponse({
          metadata: { status: [{ messageType: 'ERROR', message: 'You must login' }] },
          result: null,
        }),
    ],
  ];

  it.each(failedReads)(
    'keeps page zero when the full SGN list read fails (%s)',
    async (_, fail) => {
      const ctx = await connect(fetcher, ['images'], 'Breedbase');
      const rows = images(12);
      fetcher.mockImplementation(async (url) => {
        const params = new URL(String(url)).searchParams;
        if (params.get('pageSize') === '12') return fail();
        return jsonResponse(
          envelope({ data: params.get('page') ? [] : rows.slice(0, 10) }, { totalCount: 12 }),
        );
      });
      const { result, structured, text } = await call(ctx, { loadLimit: 2 });
      expect(result.isError).toBeFalsy();
      expect(structured).toMatchObject({
        totalCount: 12,
        hasMore: true,
        dataframe: { rowCount: 10, truncated: true },
        warnings: expect.arrayContaining([
          expect.stringContaining('Verified 10 distinct image IDs of 12 reported'),
        ]),
      });
      expect(text).toContain('Verified 10 distinct image IDs of 12 reported');
    },
  );

  it.each(failedReads)(
    'returns only verified images when study units cannot be read (%s)',
    async (_, fail) => {
      const ctx = await connect(fetcher, ['images', 'observationunits'], 'Breedbase');
      const [own, ...rest] = images(4, { studyDbId: null });
      const rows = [{ ...own, studyDbId: 's' }, ...rest];
      fetcher.mockImplementation(async (url) =>
        pathnameOf(url).endsWith('/observationunits')
          ? fail()
          : jsonResponse(envelope({ data: rows }, { totalCount: rows.length })),
      );
      const { result, structured, text } = await call(ctx, { studies: ['s'] });
      expect(result.isError).toBeFalsy();
      expect(structured).toMatchObject({
        totalCount: 1,
        upstreamTotalCount: 4,
        hasMore: true,
        results: [{ imageDbId: 'img-1' }],
        warnings: expect.arrayContaining([
          expect.stringContaining('Study membership could not be checked'),
          expect.stringContaining('could not be verified for 3 image(s)'),
        ]),
      });
      expect(text).toContain('Study membership could not be checked');
      expect(text).not.toContain('img-2');
    },
  );

  it.each([
    ['full list', '/images'],
    ['study units', '/observationunits'],
  ])('ends the call when the %s read is cancelled or refused', async (_, path) => {
    for (const cause of ['cancel', 'private address']) {
      const ctx = await connect(fetcher, ['images', 'observationunits'], 'Breedbase');
      const controller = new AbortController();
      const rows = images(12, { studyDbId: null });
      fetcher.mockImplementation(async (url) => {
        const u = new URL(String(url));
        const size = Number(u.searchParams.get('pageSize'));
        if (u.pathname.endsWith(path) && (path !== '/images' || size === 12)) {
          if (cause === 'cancel') controller.abort();
          throw cause === 'cancel'
            ? new Error('aborted')
            : validationError('Refused address', { reason: 'private_address_blocked' });
        }
        return jsonResponse(
          envelope(
            { data: u.searchParams.get('page') ? [] : rows.slice(0, size) },
            { totalCount: 12 },
          ),
        );
      });
      const { result, structured } = await call(ctx, { studies: ['s'] }, controller.signal);
      expect(result.isError).toBe(true);
      expect(structured).toMatchObject({
        error:
          cause === 'cancel'
            ? { code: JsonRpcErrorCode.RequestCancelled }
            : { data: { reason: 'private_address_blocked' } },
      });
    }
  });

  it('stages only verified MIME matches across pages when upstream ignores the filter', async () => {
    const ctx = await connect(fetcher);
    serve(
      images(16).map((row, i) =>
        i % 3 === 0
          ? { ...row, mimeType: 'IMAGE/PNG' }
          : i % 3 === 1
            ? { ...row, mimeType: null }
            : row,
      ),
    );

    const { structured, text } = await call(ctx, { mimeTypes: ['image/png'], loadLimit: 5 });

    expect(structured).toMatchObject({
      totalCount: 6,
      upstreamTotalCount: 16,
      returnedCount: 5,
      hasMore: true,
      results: [1, 4, 7, 10, 13].map((id) => expect.objectContaining({ imageDbId: `img-${id}` })),
      distributions: { mimeType: { 'IMAGE/PNG': 6 } },
      dataframe: { rowCount: 6, totalCount: 6 },
      warnings: expect.arrayContaining([
        expect.stringContaining('5 contradicted the filter'),
        expect.stringContaining('5 could not be verified'),
      ]),
    });
    expect(text).toContain('5 contradicted the filter');
    expect(text).toContain('5 could not be verified');
    expect(text).toContain('**Upstream total:** 16');
    expect(text).not.toContain('image/jpeg');
  });

  it('reports zero verified matches and incomplete coverage when a MIME walk fails', async () => {
    const ctx = await connect(fetcher);
    serve(images(25, { mimeType: null }), 1);

    const { structured, text } = await call(ctx, { mimeTypes: ['image/png'], loadLimit: 5 });

    expect(structured).toMatchObject({
      totalCount: 0,
      results: [],
      hasMore: true,
      upstreamTotalCount: 25,
    });
    expect(structured).not.toHaveProperty('dataframe');
    expect(text).toContain('Dataframe walk stopped after 10 of 25 upstream row(s)');
    expect(text).toContain('10 could not be verified');
    expect(text).toContain('No verified images matched among the rows scanned');
  });

  it('cancels a MIME walk without turning its first page into a partial success', async () => {
    const ctx = await connect(fetcher);
    const controller = new AbortController();
    fetcher
      .mockResolvedValueOnce(jsonResponse(envelope({ data: images(10) }, { totalCount: 25 })))
      .mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('cancelled');
      });

    const { result, structured, text } = await call(
      ctx,
      { mimeTypes: ['image/jpeg'], loadLimit: 10 },
      controller.signal,
    );

    expect(result.isError).toBe(true);
    expect(structured).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
    expect(text).toMatch(/cancelled/i);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('trims results[] to the byte budget and stages every matched row', async () => {
    const ctx = await connect(fetcher);
    // ~5 KB per row: four fit the 24,000-byte budget.
    serve(images(8, { description: 'd'.repeat(4_800) }));

    const { result, structured, text } = await call(ctx, { observationUnits: ['ou-1'] });

    expect(result.isError).toBeFalsy();
    expect(fetcher.mock.calls.length).toBe(1);
    expect(Buffer.byteLength(JSON.stringify(structured.results), 'utf8')).toBeLessThanOrEqual(
      24_000,
    );
    expect(structured).toMatchObject({
      returnedCount: 4,
      totalCount: 8,
      hasMore: true,
      truncated: true,
      shown: 4,
      cap: 1_000,
      dataframe: { rowCount: 8 },
    });
    expect(text).toContain('24,000-byte inline budget');
  });

  it('sets no truncation fields and stages nothing on an empty result', async () => {
    const ctx = await connect(fetcher);
    serve([]);

    const { result, structured } = await call(ctx, { observationUnits: ['ou-1'] });

    expect(result.isError).toBeFalsy();
    expect(structured).toMatchObject({ returnedCount: 0, hasMore: false, results: [] });
    expect(structured.notice).toMatch(/^No images matched/);
    for (const key of ['truncated', 'shown', 'cap', 'dataframe']) {
      expect(structured).not.toHaveProperty(key);
    }
  });

  it('reports a failed walk page in warnings, staging the rows already fetched', async () => {
    const ctx = await connect(fetcher);
    serve(images(25), 1);

    const { structured, text } = await call(ctx, { observationUnits: ['ou-1'], loadLimit: 5 });

    expect(structured).toMatchObject({
      returnedCount: 5,
      hasMore: true,
      dataframe: { rowCount: 10, truncated: true },
    });
    expect((structured.warnings as string[]).join('\n')).toContain(
      'Dataframe walk stopped after 10 of 25 upstream row(s)',
    );
    expect(text).toContain('Dataframe walk stopped after 10 of 25 upstream row(s)');
  });
});
