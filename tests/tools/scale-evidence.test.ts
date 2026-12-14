/**
 * @fileoverview Scale review across discovered routes and repeated variable identities.
 * @module tests/tools/scale-evidence.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { brapiSubmitObservations as submit } from '@/mcp-server/tools/definitions/brapi-submit-observations.tool.js';
import {
  connectTestServer,
  envelope,
  initTestServices,
  jsonResponse,
  resetTestServices,
} from './_tool-test-helpers.js';

afterEach(resetTestServices);

const small = { dataType: 'Numerical', validValues: { maximumValue: 4 } };
const large = { dataType: 'Numerical', validValues: { maximumValue: 10 } };
const categorical = {
  dataType: 'Categorical',
  validValues: { categories: [{ value: '1' }, { value: '2' }] },
};

async function review(methods: string[], scales: unknown[], serverName: string, value = '8') {
  const fetcher = initTestServices();
  const ctx = createMockContext({ errors: submit.errors });
  const calls = [
    { service: 'observations', methods: ['GET', 'POST'] },
    { service: 'studies', methods: ['GET'] },
    { service: 'variables', methods },
    { service: 'search/variables', methods: ['POST'] },
  ];
  fetcher.mockImplementation(async (url) =>
    jsonResponse(envelope(url.endsWith('/serverinfo') ? { serverName, calls } : { data: [] })),
  );
  await connectTestServer(ctx);
  const reads: string[] = [];
  fetcher.mockImplementation(async (url, _timeout, _ctx, init) => {
    if (url.endsWith('/studies/s')) return jsonResponse(envelope({ studyDbId: 's' }));
    reads.push(`${init.method} ${new URL(url).pathname}`);
    const data = scales.map((scale) => ({ observationVariableDbId: 'v', scale }));
    return jsonResponse(envelope({ data }, { totalCount: data.length }));
  });
  const input = submit.input.parse({
    studyDbId: 's',
    observations: [{ observationVariableDbId: 'v', observationUnitDbId: 'u', value }],
  });
  const out = await submit.handler(input, ctx);
  return { reads, ...out.result };
}

it.each([
  { methods: [], path: 'GET /brapi/v2/variables', knownVariableCount: 1 },
  { methods: ['GET'], path: 'GET /brapi/v2/variables', knownVariableCount: 1 },
  { methods: ['POST'], path: 'POST /brapi/v2/search/variables', knownVariableCount: 0 },
])(
  'checks available scales with $methods discovery',
  async ({ methods, path, knownVariableCount }) => {
    expect(await review(methods, [small], 'Plain')).toMatchObject({
      reads: [path],
      knownVariableCount,
      flagged: 1,
    });
  },
);

it.each(['Plain', 'BrAPI Community Test Server'])(
  'keeps declared categories and ignores conflicting scales on %s',
  async (server) => {
    expect(await review(['GET'], [categorical], server)).toMatchObject({ flagged: 1 });
    expect(await review(['GET'], [categorical], server, '2')).toMatchObject({ flagged: 0 });
  },
);

it.each(['Plain', 'BrAPI Community Test Server'])(
  'discloses conflicting scales on %s',
  async (server) => {
    expect(await review(['GET'], [small, small], server)).toMatchObject({ flagged: 1 });
    for (const scales of [
      [small, large],
      [large, small],
      [large, small, small],
    ]) {
      expect(await review(['GET'], scales, server)).toMatchObject({
        flagged: 0,
        warnings: expect.arrayContaining([expect.stringContaining('Scale checks unavailable')]),
      });
    }
  },
);
