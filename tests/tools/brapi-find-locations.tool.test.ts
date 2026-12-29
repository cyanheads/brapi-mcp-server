/**
 * @fileoverview End-to-end tests for `brapi_find_locations` — capability
 * gate, country/type distributions, client-side bbox filter, malformed bbox
 * warnings, dataframe spillover.
 *
 * @module tests/tools/brapi-find-locations.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { brapiFindLocations } from '@/mcp-server/tools/definitions/brapi-find-locations.tool.js';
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

function locRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    locationDbId: 'loc-1',
    locationName: 'NCSU Station 1',
    countryCode: 'USA',
    locationType: 'Research Station',
    latitude: 35.78,
    longitude: -78.68,
    ...extra,
  };
}

async function connect(fetcher: MockFetcher, calls = ['locations'], serverName = 'Test') {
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
  const ctx = createMockContext({ tenantId: 't1', errors: brapiFindLocations.errors });
  await connectTestServer(ctx);
  fetcher.mockReset();
  return ctx;
}

/**
 * Serve `rows` as a paged /locations list, answering 500 for pages at or past
 * `failFromPage`; any other URL fails the call.
 */
function serveLocations(
  fetcher: MockFetcher,
  rows: Record<string, unknown>[],
  failFromPage?: number,
): void {
  fetcher.mockImplementation(async (url: string) => {
    const u = new URL(String(url));
    if (u.hostname !== 'brapi.example.org' || u.pathname !== '/brapi/v2/locations') {
      throw new Error(`unmocked fetch: ${u.href}`);
    }
    const page = Number.parseInt(u.searchParams.get('page') ?? '0', 10);
    if (failFromPage !== undefined && page >= failFromPage) {
      return jsonResponse({ error: 'upstream down' }, 500);
    }
    const pageSize = Number.parseInt(u.searchParams.get('pageSize') ?? '10', 10);
    return jsonResponse(
      envelope(
        { data: rows.slice(page * pageSize, page * pageSize + pageSize) },
        { totalCount: rows.length },
      ),
    );
  });
}

/** Run the tool through `runToolContract` against the connection registered on `ctx`. */
async function callContract(ctx: Context, input: Record<string, unknown>) {
  const definition = {
    ...brapiFindLocations,
    handler: (parsed, contractCtx) =>
      brapiFindLocations.handler(parsed, { ...contractCtx, state: ctx.state }),
  } satisfies typeof brapiFindLocations;
  const result = await runToolContract(definition, input, { context: { tenantId: 't1' } });
  const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  return { result, structured: result.structuredContent as Record<string, unknown>, text };
}

const formatText = (result: Parameters<NonNullable<typeof brapiFindLocations.format>>[0]) =>
  (brapiFindLocations.format!(result)[0] as { text: string }).text;

describe('brapi_find_locations tool', () => {
  let fetcher: MockFetcher;

  it('recovers missing SGN names once, retaining exact rows, countries and bbox', async () => {
    const ctx = await connect(fetcher, ['locations'], 'Breedbase');
    const exact = locRow({ locationName: 'East' });
    fetcher.mockImplementation(async (url) => {
      const params = new URL(url).searchParams;
      const data = params.has('locationNames')
        ? [exact]
        : [
            exact,
            locRow({ locationDbId: '2', locationName: 'East wing' }),
            locRow({ locationDbId: '3', locationName: 'Namulonge-NaCRRI' }),
            locRow({ locationDbId: '4', locationName: 'Namulonge west', latitude: 12 }),
          ];
      return jsonResponse(envelope({ data }, { totalCount: data.length }));
    });
    const { structured, text } = await callContract(ctx, {
      locationNames: ['East', 'námulonge', 'ghost'],
      countryCodes: ['USA'],
      bbox: { minLon: -80, minLat: 35, maxLon: -78, maxLat: 36 },
    });
    expect(structured).toMatchObject({
      totalCount: 2,
      results: [{ locationDbId: 'loc-1' }, { locationDbId: '3' }],
    });
    expect(text).toContain('Namulonge-NaCRRI');
    expect(text).toContain('matched locally');
    expect(text).toContain('unresolved');
    expect(fetcher.mock.calls).toHaveLength(2);
    expect(new URL(fetcher.mock.calls[1]![0]).searchParams.get('countryCodes')).toBe('USA');
  });

  it('keeps exact SGN names on the plural route without a second call', async () => {
    const ctx = await connect(fetcher, ['locations'], 'Breedbase');
    serveLocations(fetcher, [locRow({ locationName: 'Namulonge-NaCRRI' })]);
    const { structured, text } = await callContract(ctx, { locationNames: ['Namulonge-NaCRRI'] });
    expect(structured).toMatchObject({ totalCount: 1, results: [{ locationDbId: 'loc-1' }] });
    expect(text).toContain('Namulonge-NaCRRI');
    expect(fetcher.mock.calls).toHaveLength(1);
    expect(new URL(fetcher.mock.calls[0]![0]).searchParams.get('locationNames')).toBe(
      'Namulonge-NaCRRI',
    );
  });

  it('checks country codes locally on GET-only spec routes', async () => {
    const ctx = await connect(fetcher);
    serveLocations(fetcher, [
      locRow(),
      locRow({ locationDbId: 'other', countryCode: 'UKR' }),
      locRow({ locationDbId: 'none', countryCode: null }),
    ]);
    const { structured, text } = await callContract(ctx, { countryCodes: ['USA'] });
    expect(structured).toMatchObject({ results: [{ locationDbId: 'loc-1' }], totalCount: 1 });
    expect(text).toContain('locally');
    expect(text).toContain('Excluded 1 location(s) whose countryCode and countryName');
    expect(new URL(fetcher.mock.calls[0]![0]).searchParams.has('countryCodes')).toBe(false);
  });

  it.each([
    ['an English name', { countryNames: ['United States'] }, ['a2', 'a3', 'num', 'name', 'odd']],
    ['an alpha-3 code', { countryCodes: ['USA'] }, ['a2', 'a3', 'num', 'name', 'odd']],
    ['an alpha-2 code', { countryCodes: ['us'] }, ['a2', 'a3', 'num', 'name', 'odd']],
    ['a code outside ISO 3166-1', { countryCodes: ['XKX'] }, ['user']],
    ['a number that calling codes share', { countryNames: ['Zambia'] }, ['zmb']],
    ['a number as spelled', { countryCodes: ['260'] }, ['zmb']],
  ])('compares countries, not spellings, on GET-only spec routes: %s', async (_l, input, ids) => {
    const ctx = await connect(fetcher);
    serveLocations(fetcher, [
      locRow({ locationDbId: 'a2', countryCode: 'US' }),
      locRow({ locationDbId: 'a3', countryCode: 'USA' }),
      locRow({ locationDbId: 'num', countryCode: '840' }),
      locRow({ locationDbId: 'name', countryCode: null, countryName: 'United States' }),
      locRow({ locationDbId: 'odd', countryCode: '1', countryName: 'United States' }),
      locRow({ locationDbId: 'ken', countryCode: 'KEN', countryName: 'Kenya' }),
      // 260 is Zambia's calling code and the ISO numeric code of another country.
      locRow({ locationDbId: 'zmb', countryCode: '260', countryName: 'Zambia' }),
      locRow({ locationDbId: 'user', countryCode: 'XKX' }),
      locRow({ locationDbId: 'none', countryCode: null }),
    ]);
    const { structured, text } = await callContract(ctx, input);
    expect((structured.results as { locationDbId: string }[]).map((r) => r.locationDbId)).toEqual(
      ids,
    );
    expect(structured.totalCount).toBe(ids.length);
    const warnings = (structured.warnings as string[]).join('\n');
    expect(warnings).toContain(
      `Excluded ${ids[0] === 'user' ? 1 : 2} location(s) whose countryCode and countryName`,
    );
    expect(warnings).not.toContain('may not honor');
    expect(warnings).not.toContain('Could not verify the country filter');
    for (const id of ids) expect(text).toContain(`id=\`${id}\``);
  });

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  it('returns rows + per-country and per-type distributions, with name, country, and coordinates in format()', async () => {
    const ctx = await connect(fetcher);
    const rows = [
      locRow(),
      locRow({ locationDbId: 'loc-2', countryCode: 'USA', locationType: 'Field' }),
      locRow({ locationDbId: 'loc-3', countryCode: 'NGA', latitude: 7.4, longitude: 3.9 }),
    ];
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: rows }, { totalCount: rows.length })));

    const result = await brapiFindLocations.handler(brapiFindLocations.input.parse({}), ctx);

    expect(getEnrichment(ctx).returnedCount).toBe(3);
    expect(result.distributions.countryCode).toEqual({ USA: 2, NGA: 1 });
    expect(result.distributions.locationType).toEqual({
      'Research Station': 2,
      Field: 1,
    });
    const text = formatText(result);
    expect(text).toContain('NCSU Station 1');
    expect(text).toContain('USA');
    expect(text).toContain('lat=35.78');
  });

  it('applies a client-side bbox filter and reflects post-filter counts', async () => {
    const ctx = await connect(fetcher);
    const rows = [
      locRow({ latitude: 35, longitude: -78 }), // inside
      locRow({ locationDbId: 'loc-2', latitude: 7, longitude: 3 }), // outside
    ];
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: rows }, { totalCount: rows.length })));

    const result = await brapiFindLocations.handler(
      brapiFindLocations.input.parse({
        bbox: { minLat: 30, maxLat: 40, minLon: -90, maxLon: -70 },
      }),
      ctx,
    );

    expect(getEnrichment(ctx).returnedCount).toBe(1);
    expect(getEnrichment(ctx).totalCount).toBe(1);
    expect(result.results[0]?.locationDbId).toBe('loc-1');
  });

  it.each([
    { minLat: 30, maxLat: 40 },
    { minLat: 40, maxLat: 30, minLon: 0, maxLon: 10 },
    { minLat: 0, maxLat: 10, minLon: 20, maxLon: 10 },
  ])('rejects malformed bbox before location retrieval: %j', async (bbox) => {
    const ctx = await connect(fetcher);
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [locRow()] }, { totalCount: 1 })));
    const { result, structured, text } = await callContract(ctx, { bbox });
    expect(result.isError).toBe(true);
    expect(structured).toMatchObject({
      error: { data: { reason: 'invalid_bbox', recovery: { hint: expect.any(String) } } },
    });
    expect(text).toContain('bbox');
    expect(text).toContain('Recovery:');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects unresolved names unless an effective country restriction remains', async () => {
    const ctx = await connect(fetcher);
    const { result, structured, text } = await callContract(ctx, { countryNames: ['Ugandaa'] });
    expect(result.isError).toBe(true);
    expect(structured).toMatchObject({ error: { data: { reason: 'unresolved_country_names' } } });
    expect(text).toContain('Ugandaa');
    expect(text).toContain('countryCodes');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([508, [508]])(
    'preserves a numeric extraFilters country restriction: %j',
    async (countryCodes) => {
      const ctx = await connect(fetcher);
      serveLocations(fetcher, [locRow({ countryCode: '508' }), locRow({ locationDbId: 'other' })]);
      const { result, structured } = await callContract(ctx, {
        countryNames: ['Atlantis'],
        extraFilters: { countryCodes },
      });
      expect(result.isError).not.toBe(true);
      expect(structured).toMatchObject({ results: [{ countryCode: '508' }] });
    },
  );

  it.each([{}, { minLat: 35.78, maxLat: 35.78, minLon: -78.68, maxLon: -78.68 }])(
    'preserves empty and equal-bound boxes: %j',
    async (bbox) => {
      const ctx = await connect(fetcher);
      fetcher.mockResolvedValue(jsonResponse(envelope({ data: [locRow()] }, { totalCount: 1 })));
      const { result, structured } = await callContract(ctx, { bbox });
      expect(result.isError).not.toBe(true);
      expect(structured).toMatchObject({ results: [{ locationDbId: 'loc-1' }] });
    },
  );

  it('throws ValidationError when /locations is not advertised', async () => {
    const ctx = await connect(fetcher, ['studies']);
    await expect(
      brapiFindLocations.handler(brapiFindLocations.input.parse({}), ctx),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError });
  });

  it.each([
    [
      'CassavaBase',
      {
        locations: ['3', '4'],
        locationNames: ['Namulonge'],
        countryNames: ['Uganda'],
        locationTypes: ['Farm'],
        abbreviations: ['NM', 'UB'],
      },
      {
        locationDbIds: ['3', '4'],
        locationNames: ['Namulonge'],
        countryCodes: ['UGA', 'UG', '800', '256'],
        locationTypes: ['Farm'],
        abbreviations: ['NM', 'UB'],
      },
      [
        locRow({ locationDbId: '3', countryCode: 'UGA', locationType: 'Farm' }),
        locRow({ locationDbId: '4', countryCode: 'UGA', locationType: 'Farm' }),
      ],
    ],
    [
      'Sweetpotatobase',
      { locations: ['29'], locationNames: ['Ica'], countryNames: ['Peru'], abbreviations: ['BIO'] },
      {
        locationDbIds: ['29'],
        locationNames: ['Ica'],
        countryCodes: ['PER', 'PE', '604', '51'],
        abbreviations: ['BIO'],
      },
      [],
    ],
  ])(
    'keeps Breedbase location filters plural, multi-value intact, on a %s server',
    async (serverName, input, expectedParams, rows) => {
      const ctx = await connect(fetcher, ['locations'], serverName);
      fetcher.mockResolvedValue(
        jsonResponse(envelope({ data: rows }, { totalCount: rows.length })),
      );

      await brapiFindLocations.handler(brapiFindLocations.input.parse(input), ctx);

      const url = new URL(String(fetcher.mock.calls[0]![0]));
      expect(url.pathname).toBe('/brapi/v2/locations');
      for (const [param, values] of Object.entries(expectedParams)) {
        expect(url.searchParams.getAll(param)).toEqual(values);
        // The singular spelling (locationDbIds → locationDbId) is never sent.
        expect(url.searchParams.has(param.slice(0, -1))).toBe(false);
      }
      const warnings = warningsOf(ctx).join('\n');
      expect(warnings).not.toContain('downcast');
      expect(warnings).not.toContain('may not honor this filter');
      expect(getEnrichment(ctx).returnedCount).toBe(rows.length);
    },
  );

  it('warns when a requested country appears but unrelated countries are also returned', async () => {
    const ctx = await connect(fetcher, ['locations', 'search/locations']);
    fetcher.mockResolvedValue(
      jsonResponse(
        envelope(
          {
            data: [
              locRow({ locationDbId: 'per-1', countryCode: 'PER' }),
              locRow({ locationDbId: 'usa-1', countryCode: 'USA' }),
            ],
          },
          { totalCount: 2 },
        ),
      ),
    );

    await brapiFindLocations.handler(
      brapiFindLocations.input.parse({ countryCodes: ['PER'] }),
      ctx,
    );

    expect(warningsOf(ctx).join('\n')).toContain('carried other values');
    expect(warningsOf(ctx).join('\n')).toContain('USA');
  });

  it('reads another spelling of a requested country as the filter being honored', async () => {
    const ctx = await connect(fetcher, ['locations', 'search/locations']);
    fetcher.mockResolvedValue(
      jsonResponse(
        envelope(
          {
            data: [
              locRow({ locationDbId: 'a2', countryCode: 'US' }),
              locRow({ locationDbId: 'num', countryCode: '840' }),
            ],
          },
          { totalCount: 2 },
        ),
      ),
    );
    const { structured } = await callContract(ctx, { countryNames: ['United States'] });
    expect(structured.totalCount).toBe(2);
    expect((structured.warnings as string[]).join('\n')).not.toContain('may not honor');
  });

  it('tolerates null values on optional fields and skips coords in format() (Cassavabase shape)', async () => {
    const ctx = await connect(fetcher);
    const sparseRow = {
      locationDbId: 'loc-cb-1',
      locationName: 'Ibadan',
      countryCode: 'NGA',
      countryName: 'Nigeria',
      // Cassavabase nulls these in the wild:
      documentationURL: null,
      abbreviation: null,
      locationType: null,
      latitude: null,
      longitude: null,
      altitude: null,
    };
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [sparseRow] }, { totalCount: 1 })));
    const result = await brapiFindLocations.handler(brapiFindLocations.input.parse({}), ctx);
    expect(getEnrichment(ctx).returnedCount).toBe(1);
    expect(result.results[0]?.documentationURL).toBeNull();
    // null lat/lon must not render — would print `lat=null` and confuse the LLM.
    const text = (brapiFindLocations.format!(result)[0] as { text: string }).text;
    expect(text).not.toContain('lat=');
    expect(text).not.toContain('lon=');
    expect(text).not.toContain('alt=');
  });

  it('extracts coordinates from BrAPI v2 GeoJSON Feature shape (CassavaBase real shape)', async () => {
    const ctx = await connect(fetcher);
    // CassavaBase's real `/locations/3` response — only GeoJSON, no legacy lat/lon.
    const geoJsonRow = {
      locationDbId: '3',
      locationName: 'Ibadan',
      countryCode: 'NGA',
      coordinates: {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [3.947, 7.378, 234] },
      },
    };
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [geoJsonRow] }, { totalCount: 1 })));

    const result = await brapiFindLocations.handler(
      brapiFindLocations.input.parse({
        bbox: { minLat: -90, maxLat: 90, minLon: -180, maxLon: 180 },
      }),
      ctx,
    );
    expect(getEnrichment(ctx).returnedCount).toBe(1);
    const text = (brapiFindLocations.format!(result)[0] as { text: string }).text;
    expect(text).toContain('lat=7.378');
    expect(text).toContain('lon=3.947');
    expect(text).toContain('alt=234');
  });

  it.each([{}, { bbox: { minLat: 42, maxLat: 43, minLon: -77, maxLon: -76 } }])(
    'uses the BrAPI Community Test Server axis order with input %j',
    async (input) => {
      const ctx = await connect(fetcher, ['locations'], 'BrAPI Community Test Server');
      const point = {
        locationDbId: 'location_01',
        locationName: 'Location 1',
        coordinates: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [42.44423, -76.46313, 123] },
        },
      };
      const legacy = locRow({ locationDbId: 'legacy', latitude: 0, longitude: 1, altitude: 0 });
      const polygon = {
        locationDbId: 'polygon',
        coordinates: { geometry: { type: 'Polygon', coordinates: [[[42.44, -76.46]]] } },
      };
      serveLocations(fetcher, [point, legacy, polygon]);

      const { structured, text } = await callContract(ctx, input);

      expect(structured).toMatchObject({
        coordinateAxisOrder: 'swapped',
        results: 'bbox' in input ? [point] : [point, legacy, polygon],
        warnings: expect.arrayContaining([expect.stringContaining('[lat, lon, alt]')]),
      });
      expect(text).toContain('**Coordinate axis order:** swapped');
      expect(text).toContain('lat=42.44423 · lon=-76.46313 · alt=123');
      if (!('bbox' in input)) expect(text).toContain('lat=0 · lon=1 · alt=0');
    },
  );

  /** One location at a single GeoJSON geometry. */
  const geoRow = (locationDbId: string, geometry: Record<string, unknown>) => ({
    locationDbId,
    locationName: locationDbId,
    coordinates: { type: 'Feature', geometry },
  });

  it.each([5, 30])(
    'uses spec order even with a transposed first-page hit at limit %s',
    async (loadLimit) => {
      const ctx = await connect(fetcher, ['locations'], 'CassavaBase');
      const onne = geoRow('9', { type: 'Point', coordinates: [7.035316, 4.744334] });
      const agoOwu = geoRow('196', { type: 'Point', coordinates: [4.332487, 7.241968, 194] });
      const rows = [
        onne,
        ...Array.from({ length: 10 }, (_, i) => locRow({ locationDbId: `loc-${i}` })),
        agoOwu,
      ];
      serveLocations(fetcher, rows);

      const wide = await callContract(ctx, {
        bbox: { minLat: 6.5, maxLat: 7.6, minLon: 4, maxLon: 5.2 },
        loadLimit,
      });
      expect(wide.structured).toMatchObject({
        coordinateAxisOrder: 'spec',
        results: [agoOwu],
        totalCount: 1,
      });
      expect(wide.text).toContain('lat=7.241968 · lon=4.332487 · alt=194');
      const narrow = await callContract(ctx, {
        bbox: { minLat: 6.9, maxLat: 7.2, minLon: 4.5, maxLon: 5 },
        loadLimit,
      });
      expect(narrow.structured).toMatchObject({
        coordinateAxisOrder: 'spec',
        results: [],
        totalCount: 0,
      });
      expect(narrow.text).toContain('bbox excluded all 12 upstream location(s)');
    },
  );

  it('unions CassavaBase ISO forms with normalized explicit codes and preserves numeric strings', async () => {
    const ctx = await connect(fetcher, ['locations'], 'CassavaBase');
    const rows = [
      locRow({ locationDbId: 'uganda-alpha2', countryCode: 'UG' }),
      locRow({ locationDbId: 'uganda-alpha3', countryCode: 'UGA' }),
      locRow({ locationDbId: 'albania-numeric', countryCode: '008' }),
    ];
    fetcher.mockImplementation(async (url: string) => {
      const codes = new URL(url).searchParams.getAll('countryCodes');
      const filtered = rows.filter((row) => codes.includes(String(row.countryCode)));
      return jsonResponse(envelope({ data: filtered }, { totalCount: filtered.length }));
    });

    const { structured, text } = await callContract(ctx, {
      countryCodes: ['ug', '260', '8'],
      countryNames: ['Uganda', 'Albania'],
    });
    const codes = ['UG', '260', '8', 'UGA', '800', '256', 'ALB', 'AL', '008', '355'];
    expect(new URL(String(fetcher.mock.calls[0]![0])).searchParams.getAll('countryCodes')).toEqual(
      codes,
    );
    expect(structured).toMatchObject({
      appliedFilters: { countryCodes: codes },
      results: rows,
      distributions: { countryCode: { UG: 1, UGA: 1, '008': 1 } },
    });
    expect(text).toContain('"Albania" → ALB, AL, 008 (ISO numeric), 355 (calling code)');
    expect(text).not.toContain('may not honor');
  });

  it('checks the country filter sent after an extraFilters fallback and reports absent codes', async () => {
    const ctx = await connect(fetcher, ['locations', 'search/locations']);
    fetcher.mockResolvedValueOnce(
      jsonResponse(
        envelope(
          {
            data: [
              locRow({ locationDbId: 'match', countryCode: 'UGA' }),
              locRow({ locationDbId: 'unknown', countryCode: null }),
              locRow({ locationDbId: 'unexpected', countryCode: 'ZMB' }),
            ],
          },
          { totalCount: 3 },
        ),
      ),
    );

    const { structured, text } = await callContract(ctx, {
      countryNames: ['Atlantis'],
      extraFilters: { countryCodes: ['uga'] },
    });
    expect(structured).toMatchObject({
      appliedFilters: { countryCodes: ['UGA'] },
      warnings: expect.arrayContaining([
        expect.stringContaining('1 returned row(s) carried other values (ZMB)'),
        expect.stringContaining('1 returned location(s) with no country code'),
      ]),
    });
    expect(text).toContain('1 returned location(s) with no country code');
  });

  it.each([
    [
      'the spec reading matches',
      geoRow('in', { type: 'Point', coordinates: [3.947, 7.378] }),
      { minLat: 0, maxLat: 30, minLon: -10, maxLon: 30 },
      1,
    ],
    [
      // A Reykjavik point against a central-Africa box: neither reading matches.
      'both spec and swapped readings exclude every row',
      geoRow('rey', { type: 'Point', coordinates: [-21.9, 64.1] }),
      { minLat: 0, maxLat: 10, minLon: 0, maxLon: 10 },
      0,
    ],
    [
      'no row carries a Point geometry (Polygon-only)',
      geoRow('poly', {
        type: 'Polygon',
        coordinates: [
          [
            [42.44556, -76.45888, 123],
            [42.4415, -76.45888, 123],
            [42.4415, -76.4632, 123],
            [42.44556, -76.4632, 123],
            [42.44556, -76.45888, 123],
          ],
        ],
      }),
      { minLat: 42, maxLat: 43, minLon: -77, maxLon: -76 },
      0,
    ],
  ])(
    'keeps coordinateAxisOrder="spec" and never swaps when %s',
    async (_label, row, bbox, returned) => {
      const ctx = await connect(fetcher);
      fetcher.mockResolvedValue(jsonResponse(envelope({ data: [row] }, { totalCount: 1 })));

      const result = await brapiFindLocations.handler(
        brapiFindLocations.input.parse({ bbox }),
        ctx,
      );

      expect(result.coordinateAxisOrder).toBe('spec');
      expect(getEnrichment(ctx).returnedCount).toBe(returned);
      const warnings = warningsOf(ctx).join('\n');
      expect(warnings).not.toContain('[lat, lon, alt]');
      expect(warnings.includes('Check or broaden the latitude/longitude bounds')).toBe(
        returned === 0,
      );
    },
  );

  it('returns an empty result, not a canvas error, when bbox excludes every row of a spilled set', async () => {
    const ctx = await connect(fetcher);
    serveLocations(fetcher, [
      locRow({ locationDbId: 'a', latitude: 35, longitude: -78 }),
      locRow({ locationDbId: 'b', latitude: 7, longitude: 3 }),
      locRow({ locationDbId: 'c', latitude: 50, longitude: 10 }),
      locRow({ locationDbId: 'd', latitude: -10, longitude: -10 }),
    ]);

    // Open ocean: no row falls inside under either axis reading.
    const { result, structured, text } = await callContract(ctx, {
      loadLimit: 2,
      bbox: { minLat: -1, maxLat: 0, minLon: -150, maxLon: -149 },
    });

    expect(result.isError).toBeFalsy();
    // First page + the spill walk, which re-reads from page 0 at pageSize 10.
    expect(fetcher.mock.calls.length).toBe(2);
    expect(structured).toMatchObject({
      results: [],
      totalCount: 0,
      returnedCount: 0,
      hasMore: false,
      notice: expect.stringContaining('No rows returned'),
    });
    expect(structured).not.toHaveProperty('dataframe');
    expect(structured).not.toHaveProperty('refinementHint');
    expect(text).toContain('_No rows returned._');
    // The walk scanned all four rows, not just the two on the first page.
    expect((structured.warnings as string[]).filter((w) => w.startsWith('bbox excluded'))).toEqual([
      'bbox excluded all 4 upstream location(s). Check or broaden the latitude/longitude bounds.',
    ]);
    expect(text).not.toContain('returned on the first page');
    expect(text).not.toContain('More rows');
    expect(text).not.toContain('Table schema');
  });

  it('says how many locations a bbox scan left unchecked when the walk stops short', async () => {
    const ctx = await connect(fetcher);
    serveLocations(
      fetcher,
      Array.from({ length: 25 }, (_, i) =>
        locRow({ locationDbId: `l${i + 1}`, latitude: 35, longitude: -78 }),
      ),
      1,
    );

    const { structured } = await callContract(ctx, {
      loadLimit: 2,
      bbox: { minLat: -1, maxLat: 0, minLon: -150, maxLon: -149 },
    });

    expect(structured.hasMore).toBe(true);
    expect((structured.warnings as string[]).filter((w) => w.startsWith('bbox excluded'))).toEqual([
      'bbox excluded all 10 upstream location(s) scanned; the other 15 of 25 were not checked. Check or broaden the latitude/longitude bounds.',
    ]);
    // The spill walk's own stop warning reaches the tool's warnings too.
    expect((structured.warnings as string[]).join('\n')).toMatch(
      /stopped after 10 of 25 upstream row\(s\): page 1 failed/,
    );
  });

  it('bbox honors GeoJSON coordinates and excludes outside-window points', async () => {
    const ctx = await connect(fetcher);
    const rows = [
      {
        locationDbId: 'in',
        locationName: 'Ibadan',
        coordinates: { type: 'Feature', geometry: { type: 'Point', coordinates: [3.947, 7.378] } },
      },
      {
        locationDbId: 'out',
        locationName: 'Reykjavik',
        coordinates: {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-21.9, 64.1] },
        },
      },
    ];
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: rows }, { totalCount: rows.length })));
    const result = await brapiFindLocations.handler(
      brapiFindLocations.input.parse({
        bbox: { minLat: 0, maxLat: 30, minLon: -10, maxLon: 30 },
      }),
      ctx,
    );
    expect(getEnrichment(ctx).returnedCount).toBe(1);
    expect(result.results[0]?.locationDbId).toBe('in');
    expect(getEnrichment(ctx).warnings).toContain('bbox excluded 1 of 2 upstream location(s).');
  });

  it.each([
    // [label, input, countryCodes sent upstream, warning fragments]
    [
      'resolves a country name to its ISO alpha-3 code',
      { countryNames: ['Uganda'] },
      ['UGA'],
      ['"Uganda" → UGA'],
    ],
    [
      'resolves case-insensitively and via aliases',
      { countryNames: ['united states'] },
      ['USA'],
      [],
    ],
    [
      'unions explicit countryCodes with resolved names',
      { countryCodes: ['NGA'], countryNames: ['Uganda'] },
      ['NGA', 'UGA'],
      [],
    ],
    [
      'warns on an unresolvable name while retaining a resolved name',
      { countryNames: ['Atlantis', 'Uganda'] },
      ['UGA'],
      ['Could not resolve', 'Atlantis'],
    ],
    [
      'uppercases alphabetic codes and preserves numeric codes',
      { countryCodes: ['uga', '508'] },
      ['508', 'UGA'],
      [],
    ],
    [
      'retains explicit codes with unresolved names',
      { countryCodes: ['uga'], countryNames: ['Atlantis'] },
      ['UGA'],
      ['Atlantis'],
    ],
    [
      'uses effective extraFilters override with unresolved names',
      { countryNames: ['Atlantis'], extraFilters: { countryCodes: ['uga'] } },
      ['UGA'],
      ['Atlantis'],
    ],
  ])('%s', async (_label, input, codes, fragments) => {
    const ctx = await connect(fetcher, ['locations', 'search/locations']);
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [] }, { totalCount: 0 })));

    await brapiFindLocations.handler(brapiFindLocations.input.parse(input), ctx);

    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.pathname).toMatch(/search\/locations$/);
    expect(JSON.parse(String(fetcher.mock.calls[0]![3].body)).countryCodes.sort()).toEqual(codes);
    const warnings = warningsOf(ctx).join('\n');
    for (const fragment of fragments) expect(warnings).toContain(fragment);
  });
});

describe('brapi_find_locations country names on SGN servers', () => {
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  /** An SGN /locations stand-in: repeated `countryCodes` select a union, paged as asked. */
  function serveUnion(rows: Record<string, unknown>[]): void {
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(String(url));
      if (u.pathname !== '/brapi/v2/locations') throw new Error(`unmocked fetch: ${u.href}`);
      const codes = u.searchParams.getAll('countryCodes');
      const matched = codes.length
        ? rows.filter((row) => codes.includes(String(row.countryCode)))
        : rows;
      const page = Number.parseInt(u.searchParams.get('page') ?? '0', 10);
      const pageSize = Number.parseInt(u.searchParams.get('pageSize') ?? '10', 10);
      return jsonResponse(
        envelope(
          { data: matched.slice(page * pageSize, page * pageSize + pageSize) },
          { totalCount: matched.length },
        ),
      );
    });
  }

  const site = (
    locationDbId: string,
    countryCode: string,
    countryName?: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    locationDbId,
    locationName: locationDbId,
    countryCode,
    ...(countryName !== undefined && { countryName }),
    locationType: 'Field',
    ...extra,
  });
  const sentCodes = () =>
    new URL(String(fetcher.mock.calls[0]![0])).searchParams.getAll('countryCodes');
  const ids = (s: Record<string, unknown>) =>
    (s.results as { locationDbId: string }[]).map((r) => r.locationDbId);
  const warningsOf = (s: Record<string, unknown>) => (s.warnings as string[]).join('\n');

  /** CassavaBase sites stored under E.164 calling codes, beside alphabetic and unrelated rows. */
  const CASSAVABASE_SITES = [
    site('Namulonge-Sendusu', '256', 'Uganda'),
    site('Rwebitaba', '256', 'Uganda'),
    site('Bulegeni', '256', 'Uganda'),
    site('Buginyanya', '256', 'Uganda'),
    site('NaCRRI', 'UG', 'Uganda'),
    site('Kampala', 'UGA', 'Uganda'),
    site('Mansa', '260', 'Zambia'),
    site('Mutanda', '260', 'Zambia'),
    site('Lusaka', 'ZMB', 'Zambia'),
    site('Gandajika', '243', 'DR Congo'),
    site('Ibadan', 'NGA', 'Nigeria'),
  ];

  it.each([
    [
      'Uganda',
      ['UGA', 'UG', '800', '256'],
      ['Namulonge-Sendusu', 'Rwebitaba', 'Bulegeni', 'Buginyanya', 'NaCRRI', 'Kampala'],
      '"Uganda" → UGA, UG, 800 (ISO numeric), 256 (calling code)',
    ],
    [
      'Zambia',
      ['ZMB', 'ZM', '894', '260'],
      ['Mansa', 'Mutanda', 'Lusaka'],
      '"Zambia" → ZMB, ZM, 894 (ISO numeric), 260 (calling code)',
    ],
    [
      'DR Congo',
      ['COD', 'CD', '180', '243'],
      ['Gandajika'],
      '"DR Congo" → COD, CD, 180 (ISO numeric), 243 (calling code)',
    ],
  ])('CassavaBase: %s sends all four code forms', async (name, codes, expected, label) => {
    const ctx = await connect(fetcher, ['locations'], 'CassavaBase');
    serveUnion(CASSAVABASE_SITES);

    const { structured, text } = await callContract(ctx, { countryNames: [name] });

    expect(sentCodes()).toEqual(codes);
    expect(structured.appliedFilters).toEqual({ countryCodes: codes });
    expect(ids(structured)).toEqual(expected);
    expect(structured.totalCount).toBe(expected.length);
    expect(warningsOf(structured)).toContain(label);
    expect(text).toContain(label);
    expect(warningsOf(structured)).not.toMatch(/Dropped|unverified/);
  });

  it('Sweetpotatobase: Mozambique sends MOZ, MZ, 508, 258 and returns Alto Molocue', async () => {
    const ctx = await connect(fetcher, ['locations'], 'Sweetpotatobase');
    const mozambique = [
      ['13', 'Gurue', 'Mozambique'],
      ['100', 'Angonia', 'Mozambique'],
      ['105', 'Chilembene', 'Mozambique'],
      ['106', 'Chokwe', 'Mozambique'],
      ['108', 'Maniquenique', 'Mozambique'],
      ['114', 'Nwalate', 'Mozambique'],
      ['118', 'Umbeluzi', 'Mozambique'],
      ['127', 'Nhacoongo', 'Mozambique'],
      ['144', 'Manica Farm', 'MOZ'],
      ['145', 'Massinga Farm', 'MOZ'],
      ['146', 'Nhamatanda Farm Sofala', 'Mozambique'],
      ['147', 'Sussundenga Research Station', 'MOZ'],
      ['148', 'Vanduzi Farm', 'MOZ'],
      ['169', 'Lichinga', 'Mozambique'],
      ['171', 'Sanga', 'Mozambique'],
    ].map(([id, locationName, countryName]) => site(id!, 'MOZ', countryName, { locationName }));
    const altoMolocue = site('126', '508', 'MZ', { locationName: 'Alto Molocue' });
    serveUnion([...mozambique, altoMolocue, site('29', 'PER', 'Peru'), site('1', '', '')]);

    const { structured, text } = await callContract(ctx, { countryNames: ['Mozambique'] });

    expect(sentCodes()).toEqual(['MOZ', 'MZ', '508', '258']);
    expect(structured).toMatchObject({
      appliedFilters: { countryCodes: ['MOZ', 'MZ', '508', '258'] },
      totalCount: 16,
      returnedCount: 16,
      distributions: { countryCode: { MOZ: 15, '508': 1 } },
    });
    expect(ids(structured)).toContain('126');
    expect(text).toContain('Alto Molocue');
    expect(warningsOf(structured)).not.toMatch(/Dropped|unverified/);
  });

  it('a shared calling code keeps the requested country and drops another, on both surfaces', async () => {
    const ctx = await connect(fetcher, ['locations'], 'CassavaBase');
    serveUnion([
      site('us-1', '1', 'United States'),
      site('jm-1', '1', 'Jamaica'),
      site('us-alpha', 'USA', 'United States'),
    ]);

    const { structured, text } = await callContract(ctx, { countryNames: ['United States'] });

    expect(sentCodes()).toEqual(['USA', 'US', '840', '1']);
    expect(ids(structured)).toEqual(['us-1', 'us-alpha']);
    expect(structured).toMatchObject({
      totalCount: 2,
      distributions: { countryCode: { '1': 1, USA: 1 } },
    });
    const dropped =
      'Dropped 1 location(s) matched only by a numeric code expanded from countryNames whose countryName names another country: 1 → Jamaica (1).';
    expect(structured.warnings).toContain(dropped);
    expect(text).toContain(dropped);
    expect(text).not.toContain('jm-1');
  });

  it('an ISO numeric code that is another country’s calling code returns nothing', async () => {
    const ctx = await connect(fetcher, ['locations'], 'CassavaBase');
    serveUnion([site('Mansa', '260', 'Zambia'), site('Lusaka', 'ZMB', 'Zambia')]);

    const { structured, text } = await callContract(ctx, {
      countryNames: ['French Southern Territories'],
    });

    expect(sentCodes()).toEqual(['ATF', 'TF', '260']);
    expect(structured).toMatchObject({ results: [], totalCount: 0, returnedCount: 0 });
    expect(warningsOf(structured)).toContain(
      '"French Southern Territories" → ATF, TF, 260 (ISO numeric)',
    );
    expect(warningsOf(structured)).toContain(': 260 → Zambia (1).');
    expect(text).toContain('_No rows returned._');
  });

  it('keeps a numeric-code row whose countryName is empty or unrecognized, naming the code', async () => {
    const ctx = await connect(fetcher, ['locations'], 'CassavaBase');
    serveUnion([
      site('blank', '256', ''),
      site('missing', '256'),
      site('typo', '256', 'Ugandaa'),
      site('iso-numeric', '800', 'Uganda'),
    ]);

    const { structured, text } = await callContract(ctx, { countryNames: ['Uganda'] });

    expect(ids(structured)).toEqual(['blank', 'missing', 'typo', 'iso-numeric']);
    expect(structured.totalCount).toBe(4);
    const unverified =
      'Kept 3 location(s) matched only by a numeric code expanded from countryNames whose countryName is empty or unrecognized, so their country is unverified: 256 (3).';
    expect(structured.warnings).toContain(unverified);
    expect(text).toContain(unverified);
    expect(warningsOf(structured)).not.toContain('Dropped');
  });

  it.each([
    ['countryCodes', { countryCodes: ['1'] }, ['1', 'USA', 'US', '840']],
    ['extraFilters.countryCode', { extraFilters: { countryCode: '1' } }, ['USA', 'US', '840', '1']],
    // The named countryCodes expanded from countryNames take precedence on the wire.
    [
      'extraFilters.countryCodes',
      { extraFilters: { countryCodes: ['1'] } },
      ['USA', 'US', '840', '1'],
    ],
  ])('never re-checks an explicit code passed via %s', async (_via, explicit, codes) => {
    const ctx = await connect(fetcher, ['locations'], 'CassavaBase');
    serveUnion([site('jm-1', '1', 'Jamaica'), site('us-alpha', 'USA', 'United States')]);

    const { structured } = await callContract(ctx, {
      countryNames: ['United States'],
      ...explicit,
    });

    expect(sentCodes()).toEqual(codes);
    expect(ids(structured)).toEqual(['jm-1', 'us-alpha']);
    expect(warningsOf(structured)).not.toMatch(/Dropped|unverified/);
  });

  it('composes the country check with bbox; totals, distributions, and the dataframe follow both', async () => {
    const ctx = await connect(fetcher, ['locations'], 'CassavaBase');
    const nc = { latitude: 35, longitude: -78 };
    serveUnion([
      site('us-in-1', '1', 'United States', nc),
      site('jm-in', '1', 'Jamaica', nc),
      site('us-out', '1', 'United States', { latitude: 50, longitude: 10 }),
      site('us-in-2', 'USA', 'United States', nc),
    ]);

    const { structured } = await callContract(ctx, {
      countryNames: ['United States'],
      bbox: { minLat: 30, maxLat: 40, minLon: -90, maxLon: -70 },
      loadLimit: 1,
    });

    expect(ids(structured)).toEqual(['us-in-1']);
    expect(structured).toMatchObject({
      totalCount: 2,
      truncated: true,
      dataframe: { rowCount: 2 },
      distributions: { countryCode: { '1': 1, USA: 1 } },
    });
    expect(structured.warnings).toEqual(
      expect.arrayContaining([
        'bbox excluded 1 of 3 upstream location(s).',
        expect.stringContaining(': 1 → Jamaica (1).'),
      ]),
    );
  });

  it.each([
    ['spec', 'Test'],
    ['brapi-test', 'BrAPI Community Test Server'],
    ['bms', 'BMS'],
  ])('the %s dialect still sends alpha-3 only', async (_dialect, serverName) => {
    const ctx = await connect(fetcher, ['locations', 'search/locations'], serverName);
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [] }, { totalCount: 0 })));

    const { structured } = await callContract(ctx, { countryNames: ['Uganda'] });

    const params = new URL(String(fetcher.mock.calls[0]![0])).searchParams;
    if (_dialect === 'spec')
      expect(JSON.parse(String(fetcher.mock.calls[0]![3].body)).countryCodes).toEqual(['UGA']);
    else
      expect([...params.getAll('countryCodes'), ...params.getAll('countryCode')]).toEqual(['UGA']);
    expect(warningsOf(structured)).toContain('ISO 3166-1 alpha-3: "Uganda" → UGA.');
  });

  it('an unresolved name names every code form to pass, since explicit codes are not expanded', async () => {
    const ctx = await connect(fetcher, ['locations'], 'Sweetpotatobase');
    serveUnion([site('126', '508', 'MZ'), site('13', 'MOZ', 'Mozambique')]);

    const { structured, text } = await callContract(ctx, {
      countryNames: ['Mozambique', 'Mocambique'],
    });

    const warning = (structured.warnings as string[]).find((w) => w.includes('"Mocambique"'));
    expect(warning).toContain("the country's alpha-3, alpha-2, ISO numeric, and calling code");
    expect(warning).not.toContain('Pass the alpha-3 code directly');
    expect(text).toContain("the country's alpha-3, alpha-2, ISO numeric, and calling code");
  });

  it('an SGN call left with no country restriction fails pointing to every code form', async () => {
    const ctx = await connect(fetcher, ['locations'], 'Sweetpotatobase');

    const { result, text } = await callContract(ctx, { countryNames: ['Mocambique'] });

    expect(result.isError).toBe(true);
    expect(text).toContain("the country's alpha-3, alpha-2, ISO numeric, and calling code");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('a non-expanding dialect keeps pointing to the alpha-3 code', async () => {
    const ctx = await connect(fetcher, ['locations'], 'Test');
    fetcher.mockResolvedValue(jsonResponse(envelope({ data: [] }, { totalCount: 0 })));

    const { structured } = await callContract(ctx, { countryNames: ['Uganda', 'Mocambique'] });

    expect(warningsOf(structured)).toContain(
      'Could not resolve country name(s) to an ISO 3166-1 alpha-3 code: "Mocambique". Pass the alpha-3 code directly via countryCodes, or check the spelling.',
    );
  });
});

describe('brapi_find_locations results[] over the filtered set (#66)', () => {
  // The walk pageSize is stubbed to 10; loadLimit defaults to BRAPI_LOAD_LIMIT's 1,000.
  let fetcher: MockFetcher;

  beforeEach(() => {
    fetcher = initTestServices();
  });

  afterEach(() => {
    resetTestServices();
  });

  const serve = (rows: Record<string, unknown>[]) => serveLocations(fetcher, rows);
  const call = callContract;

  const ids = (s: Record<string, unknown>) =>
    (s.results as { locationDbId: string }[]).map((r) => r.locationDbId);
  const NC_BBOX = { minLat: 30, maxLat: 40, minLon: -90, maxLon: -70 };
  /** `n` locations; those whose 1-based index is in `inside` sit in NC_BBOX, the rest in Europe. */
  const sites = (n: number, inside: number[], extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, (_, idx) => {
      const i = idx + 1;
      return locRow({
        locationDbId: `loc-${i}`,
        ...(inside.includes(i)
          ? { latitude: 35, longitude: -78 }
          : { latitude: 50, longitude: 10 }),
        ...extra,
      });
    });

  it('returns the leading bbox matches past the first page, with hasMore over the filtered set', async () => {
    const ctx = await connect(fetcher);
    serve(sites(25, [3, 14, 25]));

    const { structured } = await call(ctx, { bbox: NC_BBOX, loadLimit: 5 });

    expect(ids(structured)).toEqual(['loc-3', 'loc-14', 'loc-25']);
    expect(structured).toMatchObject({ returnedCount: 3, totalCount: 3, hasMore: false });
    // Every match is inline, so nothing is staged.
    for (const key of ['truncated', 'shown', 'cap', 'dataframe']) {
      expect(structured).not.toHaveProperty(key);
    }
  });

  it('caps the bbox matches at loadLimit, discloses it, and stages only the post-bbox set (#28)', async () => {
    const ctx = await connect(fetcher);
    serve(sites(25, [2, 4, 6, 8, 12, 16, 20, 24]));

    const { structured } = await call(ctx, { bbox: NC_BBOX, loadLimit: 5 });

    expect(ids(structured)).toEqual(['loc-2', 'loc-4', 'loc-6', 'loc-8', 'loc-12']);
    // totalCount and the dataframe both count the 8 in-bbox rows, not the 25 upstream.
    expect(structured).toMatchObject({
      returnedCount: 5,
      totalCount: 8,
      hasMore: true,
      truncated: true,
      shown: 5,
      cap: 5,
      dataframe: { rowCount: 8 },
    });
  });

  it('trims results[] to the byte budget and stages every location', async () => {
    const ctx = await connect(fetcher);
    serve(sites(8, [], { instituteAddress: 'a'.repeat(4_900) }));

    const { structured, text } = await call(ctx, {});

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
});
