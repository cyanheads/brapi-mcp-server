/**
 * @fileoverview Observation and study walks under an upstream page-size cap.
 * @module tests/tools/observation-bounds.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { brapiGermplasmPerformance as performanceTool } from '@/mcp-server/tools/definitions/brapi-germplasm-performance.tool.js';
import { pullStudyObservations } from '@/mcp-server/tools/shared/observations.js';
import { getBrapiClient } from '@/services/brapi-client/index.js';
import { breedbaseDialect, specDialect } from '@/services/brapi-dialect/index.js';
import {
  BASE_URL,
  connectTestServer,
  envelope,
  initTestServices,
  jsonResponse,
  resetTestServices,
  TEST_CONFIG,
} from './_tool-test-helpers.js';

afterEach(resetTestServices);
const profile = {
  observations: { service: 'observations' },
  observationunits: { service: 'observationunits' },
};
const row = { studyDbId: 's', observationVariableDbId: 'v', germplasmDbId: 'g', value: '0' };

it.each(['standard', 'embedded', 'unit fallback', 'germplasm fallback'])(
  'respects served page size in %s',
  async (route) => {
    const fetcher = initTestServices();
    const requests: string[] = [];
    fetcher.mockImplementation(async (url) => {
      const u = new URL(url);
      const page = Number(u.searchParams.get('page'));
      requests.push(u.pathname);
      const observation = { ...row, observationDbId: `o${page}` };
      if (
        route.endsWith('fallback') &&
        u.searchParams.has('studyDbId') &&
        u.pathname.endsWith('/observations')
      )
        return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
      const units = u.pathname.endsWith('/observationunits');
      const unit = {
        studyDbId: 's',
        germplasmDbId: 'g',
        observationUnitDbId: `u${page}`,
        ...(route !== 'germplasm fallback' && { observations: [observation] }),
      };
      return jsonResponse(
        envelope(
          { data: [units ? unit : observation] },
          {
            pageSize: 1,
            totalCount: -1,
            totalPages:
              route === 'standard'
                ? 2
                : page === 1
                  ? 2
                  : route === 'germplasm fallback' && units
                    ? 1
                    : -1,
          },
        ),
      );
    });
    const result = await pullStudyObservations({
      client: getBrapiClient(),
      config: TEST_CONFIG,
      connection: {
        alias: 'default',
        baseUrl: BASE_URL,
        authMode: 'none',
        registeredAt: '2026-12-14',
      },
      ctx: createMockContext(),
      dialect: route === 'embedded' ? breedbaseDialect : specDialect,
      input: {},
      loadLimit: 10,
      profile,
      studyDbId: 's',
      warnings: [],
    });
    if (route.endsWith('fallback')) {
      expect(result?.truncation?.reason).toContain('returned only the first page');
      expect(result?.observations).toHaveLength(1);
    } else {
      expect(result?.observations.map((o) => o.observationDbId)).toEqual(['o0', 'o1']);
      expect(result?.truncation).toBeUndefined();
      expect(requests).toHaveLength(2);
    }
  },
);

it.each(['end', 'repeat', 'failed', 'known'])('bounds study discovery at %s', async (stop) => {
  const fetcher = initTestServices();
  const ctx = createMockContext({ errors: performanceTool.errors });
  fetcher.mockImplementation(async (url) =>
    jsonResponse(
      envelope(
        url.endsWith('/serverinfo')
          ? {
              serverName: 'Plain',
              calls: [{ service: 'germplasm', methods: ['GET'] }, ...Object.values(profile)],
            }
          : { data: [] },
      ),
    ),
  );
  await connectTestServer(ctx);
  const pages: number[] = [];
  fetcher.mockImplementation(async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/germplasm/g')) return jsonResponse(envelope({ germplasmDbId: 'g' }));
    if (u.pathname.endsWith('/studies')) {
      const p = Number(u.searchParams.get('page'));
      pages.push(p);
      if (stop === 'failed' && p > 0) return jsonResponse({}, 503);
      return jsonResponse(
        envelope(
          { data: p > 1 ? [] : [{ studyDbId: p === 0 || stop === 'repeat' ? 's' : 't' }] },
          { pageSize: 1, totalCount: -1, totalPages: stop === 'known' ? 1 : -1 },
        ),
      );
    }
    return jsonResponse(
      envelope(
        { data: [{ ...row, studyDbId: u.searchParams.get('studyDbId') }] },
        { totalCount: 1 },
      ),
    );
  });
  const output = await performanceTool.handler(
    performanceTool.input.parse({ germplasmDbId: 'g' }),
    ctx,
  );
  expect(pages).toEqual(stop === 'known' ? [0] : stop === 'end' ? [0, 1, 2] : [0, 1]);
  expect(output.studyDbIds).toEqual(stop === 'end' ? ['s', 't'] : ['s']);
  expect(output.coverage.partial).toBe(stop === 'repeat' || stop === 'failed');
  if (output.coverage.partial) {
    expect(output.coverage.discoveryLimited).toBe(true);
    expect(output.warnings.join(' ')).toContain('Additional studies may exist');
  }
});

it.each(['standard', 'embedded'])(
  'requires distinct raw IDs for shorter final pages on %s',
  async (route) => {
    const fetcher = initTestServices();
    for (const mode of ['complete', 'overlap', 'missing', 'empty', 'zero']) {
      const ids =
        mode === 'overlap' ? ['2', '3'] : mode === 'missing' ? ['3', undefined] : ['3', '4'];
      fetcher.mockImplementation(async (url) => {
        const page = Number(new URL(url).searchParams.get('page'));
        const rows = mode === 'empty' || mode === 'zero' ? [] : page ? ids : ['0', '1', '2'];
        const data = rows.map((id) =>
          route === 'embedded'
            ? {
                ...row,
                observationUnitDbId: id,
                observations: [{ ...row, observationDbId: 'shared' }],
              }
            : { ...row, observationDbId: id },
        );
        return jsonResponse(
          envelope({ data }, { pageSize: rows.length, totalCount: mode === 'zero' ? 0 : 5 }),
        );
      });
      const result = await pullStudyObservations({
        client: getBrapiClient(),
        config: { ...TEST_CONFIG, pageSize: 3 },
        connection: {
          alias: 'default',
          baseUrl: BASE_URL,
          authMode: 'none',
          registeredAt: '2026-12-14',
        },
        ctx: createMockContext(),
        dialect: route === 'embedded' ? breedbaseDialect : specDialect,
        input: {},
        loadLimit: 10,
        profile: route === 'embedded' ? profile : { observations: profile.observations },
        studyDbId: 's',
        warnings: [],
      });
      if (route === 'standard' && mode === 'overlap') {
        expect(result?.observations.map((o) => o.observationDbId)).toEqual(['0', '1', '2', '3']);
        expect(result?.truncation?.scanned).toBe(5);
      } else {
        expect(result?.observations.length).toBe(
          mode === 'empty' || mode === 'zero' ? 0 : route === 'embedded' ? 1 : 5,
        );
      }
      expect.soft(Boolean(result?.truncation), mode).toBe(mode !== 'complete' && mode !== 'zero');
    }
  },
);
