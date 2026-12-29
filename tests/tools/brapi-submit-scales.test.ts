/**
 * @fileoverview Submission scale evidence with and without a usable study filter.
 * @module tests/tools/brapi-submit-scales.test
 */
import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, expectInputRequired } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { brapiSubmitObservations as submit } from '@/mcp-server/tools/definitions/brapi-submit-observations.tool.js';
import {
  BASE_URL,
  connectTestServer,
  envelope,
  initTestServices,
  jsonResponse,
  resetTestServices,
} from './_tool-test-helpers.js';

afterEach(() => {
  vi.useRealTimers();
  resetTestServices();
});

const numerical = {
  observationVariableDbId: 'v',
  scale: { dataType: 'Numerical', validValues: { maximumValue: '99999', categories: [] } },
};
const list = (data: unknown[]) => jsonResponse(envelope({ data }, { totalCount: data.length }));
function preview(...rows: [string, string][]) {
  return submit.input.parse({
    studyDbId: 's',
    observations: rows.map(([observationVariableDbId, value]) => ({
      observationVariableDbId,
      value,
      observationUnitDbId: 'u',
    })),
  });
}

async function server(
  routes: ('variables' | 'search/variables' | 'POST variables')[],
  respond: (url: URL, init: RequestInit, timeoutMs: number) => Response,
  serverName = 'BrAPI Community Test Server',
) {
  const fetcher = initTestServices();
  const controller = new AbortController();
  const ctx = createMockContext({ errors: submit.errors, signal: controller.signal });
  fetcher.mockImplementation(async (url: string) =>
    new URL(url).pathname.endsWith('/serverinfo')
      ? jsonResponse(
          envelope({
            serverName,
            calls: [
              { service: 'observations', methods: ['GET', 'POST', 'PUT'], versions: ['2.1'] },
              ...['studies', 'observationunits', ...routes].map((service) => ({
                service: service === 'POST variables' ? 'variables' : service,
                methods: [
                  service === 'search/variables' || service === 'POST variables' ? 'POST' : 'GET',
                ],
                versions: ['2.1'],
              })),
            ],
          }),
        )
      : list([]),
  );
  await connectTestServer(ctx);
  const reads = vi.fn(respond);
  fetcher.mockImplementation(async (url: string, timeoutMs: number, _ctx, init: RequestInit) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/studies/s')) return jsonResponse(envelope({ studyDbId: 's' }));
    if (u.pathname.endsWith('/observationunits'))
      return list([{ observationUnitDbId: 'u', studyDbId: 's' }]);
    return reads(u, init, timeoutMs);
  });
  return { ctx, controller, reads };
}

it.each([true, false])(
  'retains complete scoped membership and only fetches a missing scale when advertised (%s)',
  async (advertised) => {
    const { ctx, reads } = await server(
      advertised ? ['variables', 'search/variables'] : ['search/variables'],
      () => list([numerical]),
      'Breedbase',
    );
    const output = await submit.handler(preview(['v', '100000'], ['other', '0']), ctx);
    expect(reads).toHaveBeenCalledTimes(advertised ? 2 : 1);
    if (advertised)
      expect(reads.mock.calls[1]?.[0].searchParams.get('observationVariableDbId')).toBe('other');
    expect(reads.mock.calls[0]?.[0].searchParams.get('studyDbId')).toBe('s');
    expect(output.result).toMatchObject({
      knownVariableCount: 1,
      flagged: 2,
      perRowWarnings: [
        { warning: expect.stringContaining('maximum of 99999') },
        { warning: expect.stringContaining('not exposed by study') },
      ],
    });
  },
);

function rendered(output: Parameters<NonNullable<typeof submit.format>>[0]) {
  return submit
    .format?.(output)
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
}

it('keeps a verified row beside a malformed study entry', async () => {
  const { ctx, reads } = await server(
    ['variables'],
    (url) => (url.searchParams.has('studyDbId') ? list([numerical, null]) : list([])),
    'Test',
  );
  const output = await submit.handler(preview(['v', '100000']), ctx);
  expect(output.result).toMatchObject({ flagged: 1, knownVariableCount: 1 });
  expect(reads).toHaveBeenCalledTimes(1);
  expect(rendered(output)).toContain('incomplete');
});

it.each(['incomplete', 'failed', 'sparse'])(
  'checks unresolved scales after a %s study read before preview and consent',
  async (mode) => {
    const { ctx, reads } = await server(
      ['variables', 'search/variables'],
      (_url, init) => {
        if (init.method === 'GET') {
          if (mode === 'failed') throw serviceUnavailable('HTTP 503', { status: 503 });
          const data = [
            { ...numerical, observationVariableDbId: 'known' },
            ...(mode === 'sparse' ? [{ observationVariableDbId: 'v', scale: {} }] : []),
          ];
          return jsonResponse(envelope({ data }, { totalCount: 2 }));
        }
        return list([numerical, { observationVariableDbId: 'known', scale: { dataType: 'Date' } }]);
      },
      'Test',
    );
    const input = preview(
      ['v', '100000'],
      ['v', '99999'],
      ['known', mode === 'failed' ? '2024-04-05' : '12'],
    );
    const output = await submit.handler(input, ctx);
    expect(output.result).toMatchObject({
      flagged: 1,
      knownVariableCount: mode === 'failed' ? 0 : mode === 'sparse' ? 2 : 1,
      perRowWarnings: [{ rowIndex: 0 }],
    });
    expect(rendered(output)).toContain('maximum of 99999');
    const asked = await expectInputRequired(() => submit.handler({ ...input, mode: 'apply' }, ctx));
    expect(JSON.stringify(asked.inputRequests)).toContain('1 flagged');
    expect(reads).toHaveBeenCalledTimes(4);
    expect(JSON.parse(String(reads.mock.calls[1]?.[1].body)).observationVariableDbIds).toEqual(
      mode === 'failed' ? ['v', 'known'] : ['v'],
    );
  },
);

it('leaves conflicting evidence unresolved and shares the first read deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('BRAPI_COMPANION_TIMEOUT_MS', '2000');
  const { ctx, reads } = await server(
    ['variables'],
    (url) => {
      if (url.searchParams.has('studyDbId')) {
        vi.setSystemTime(Date.now() + 1500);
        return list([
          numerical,
          { ...numerical, scale: { dataType: 'Date' } },
          { observationVariableDbId: 'x', scale: { dataType: 'Code' } },
        ]);
      }
      return list([numerical]);
    },
    'Test',
  );
  const input = preview(['v', '100000'], ['x', 'bad']);
  const output = await submit.handler(input, ctx);
  expect(rendered(output)).toContain('Scale checks unavailable for 2 of 2');
  expect(output.result).toMatchObject({ flagged: 0, knownVariableCount: 2 });
  expect(
    reads.mock.calls.map(([url, , ms]) => [url.searchParams.get('observationVariableDbId'), ms]),
  ).toEqual([
    [null, 2000],
    ['x', 500],
  ]);
  const asked = await expectInputRequired(() => submit.handler({ ...input, mode: 'apply' }, ctx));
  expect(JSON.stringify(asked.inputRequests)).toContain('Scale checks unavailable for 2 of 2');
});

it('starts no second lookup after the companion deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('BRAPI_COMPANION_TIMEOUT_MS', '2000');
  const { ctx, reads } = await server(
    ['variables'],
    () => {
      vi.setSystemTime(Date.now() + 2000);
      return jsonResponse(envelope({ data: [] }, { totalCount: 10 }));
    },
    'Test',
  );
  const output = await submit.handler(preview(['v', '100000']), ctx);
  expect(rendered(output)).toContain('Scale checks unavailable for 1 of 1');
  expect(reads).toHaveBeenCalledTimes(1);
});

it.each([401, 403])('propagates HTTP %i during a study or fallback read', async (status) => {
  for (const fallback of [false, true]) {
    const { ctx } = await server(
      ['variables'],
      (url) => {
        if (fallback && url.searchParams.has('studyDbId'))
          return jsonResponse(envelope({ data: [] }, { totalCount: 10 }));
        throw serviceUnavailable('denied', { status });
      },
      'Test',
    );
    await expect(submit.handler(preview(['v', '100000']), ctx)).rejects.toMatchObject({
      code: status === 401 ? JsonRpcErrorCode.Unauthorized : JsonRpcErrorCode.Forbidden,
    });
  }
});

it('checks distinct IDs in one search without using matches as study evidence', async () => {
  const { ctx, reads } = await server(['variables', 'search/variables'], () =>
    list([
      numerical,
      { observationVariableDbId: 'd', scale: { dataType: 'Date', dateFormat: 'YYYY-MM-DD' } },
      ...['Code', 'Nominal', 'Ordinal'].map((dataType) => ({
        observationVariableDbId: dataType,
        scale: { dataType, validValues: { categories: [{ value: 'G001' }] } },
      })),
    ]),
  );
  const input = preview(
    ['v', '100000'],
    ['v', '99999'],
    ['d', '2026-02-29'],
    ['d', '2024-02-29'],
    ['Code', 'BAD'],
    ['Code', 'G001'],
    ['Nominal', 'BAD'],
    ['Ordinal', 'BAD'],
  );
  const output = await submit.handler(input, ctx);
  expect(output.result).toMatchObject({
    flagged: 5,
    valid: 8,
    invalid: 0,
    routing: { postCount: 8, putCount: 0 },
    knownVariableCount: 0,
    perRowWarnings: [0, 2, 4, 6, 7].map((rowIndex) => ({ rowIndex })),
    warnings: [expect.stringContaining('Membership is unverified')],
  });
  const text = rendered(output);
  expect(text).toContain('maximum of 99999');
  expect(text).toContain('YYYY-MM-DD');
  expect(text).toContain('outside the categories');
  expect(text).toContain('knownVariableCount: 0');
  const asked = await expectInputRequired(() => submit.handler({ ...input, mode: 'apply' }, ctx));
  expect(JSON.stringify(asked.inputRequests)).toContain('5 flagged');
  expect(reads).toHaveBeenCalledTimes(2);
  for (const [url, init] of reads.mock.calls) {
    expect(url.href).toBe(`${BASE_URL}/search/variables`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      observationVariableDbIds: ['v', 'd', 'Code', 'Nominal', 'Ordinal'],
      pageSize: 5,
      page: 0,
    });
  }
});

it('retains exact matches and reports unknown scales on partial, sparse search pages', async () => {
  const { ctx } = await server(['search/variables'], () =>
    jsonResponse(
      envelope(
        {
          data: [
            numerical,
            null,
            { ...numerical, observationVariableDbId: 'X' },
            { observationVariableDbId: 'empty', scale: {} },
            { observationVariableDbId: 'missing' },
            { observationVariableDbId: 'bad', scale: { dataType: 'Code' } },
          ],
        },
        { totalCount: 10 },
      ),
    ),
  );
  const output = await submit.handler(
    preview(['v', '100000'], ['x', '100000'], ['empty', 'BAD'], ['missing', 'BAD'], ['bad', 'BAD']),
    ctx,
  );
  expect(output.result).toMatchObject({
    flagged: 1,
    knownVariableCount: 0,
    perRowWarnings: [{ rowIndex: 0 }],
  });
  expect(rendered(output)).toContain('Scale checks unavailable for 4 of 5');
});

it('limits scalar GETs to one concurrency window and keeps successes across failed or unrelated responses', async () => {
  vi.stubEnv('BRAPI_MAX_CONCURRENT_REQUESTS', '3');
  const { ctx, reads } = await server(['variables'], (url) => {
    if (url.searchParams.get('observationVariableDbId') === 'b')
      throw serviceUnavailable('Fetch failed', { status: 503 });
    return list([numerical, { ...numerical, observationVariableDbId: 'b' }]);
  });
  const output = await submit.handler(
    preview(['v', 'BAD'], ['v', '100000'], ['b', 'BAD'], ['c', 'BAD'], ['d', 'BAD']),
    ctx,
  );
  expect(output.result).toMatchObject({
    flagged: 2,
    knownVariableCount: 0,
    perRowWarnings: [{ rowIndex: 0 }, { rowIndex: 1 }],
  });
  expect(rendered(output)).toContain('Scale checks unavailable for 3 of 4');
  expect(reads.mock.calls.map(([url]) => url.searchParams.get('observationVariableDbId'))).toEqual([
    'v',
    'b',
    'c',
  ]);
  for (const [url, init] of reads.mock.calls) {
    expect(init.method).toBe('GET');
    expect(url.pathname).toBe('/brapi/v2/variables');
    expect(url.searchParams.has('studyDbId')).toBe(false);
  }
});

it('reports skipped validation when neither route is advertised', async () => {
  const { ctx, reads } = await server([], () => list([]));
  const output = await submit.handler(preview(['x', '0']), ctx);
  expect(rendered(output)).toContain('Scale checks unavailable for 1 of 1');
  expect(reads).not.toHaveBeenCalled();
});

it.each(['Test', 'CassavaBase'])(
  'respects %s search availability without an advertised GET method',
  async (name) => {
    const { ctx, reads } = await server(
      ['POST variables', 'search/variables'],
      () => list([numerical]),
      name,
    );
    const output = await submit.handler(preview(['v', 'BAD']), ctx);
    if (name === 'Test') {
      expect(output.result).toMatchObject({ flagged: 1, knownVariableCount: 0 });
      expect(reads.mock.calls[0]?.[0].pathname).toBe('/brapi/v2/search/variables');
    } else {
      expect(reads).not.toHaveBeenCalled();
      expect(rendered(output)).toContain('Scale checks unavailable for 1 of 1');
    }
  },
);

it('rejects an empty submission or blank ID before any scale lookup', () => {
  expect(() => preview()).toThrow();
  expect(() => preview([' ', 'BAD'])).toThrow();
});

it('keeps preview and confirmation available when the scale route returns HTML', async () => {
  const { ctx, reads } = await server(
    ['search/variables'],
    () => new Response('<html>Not JSON</html>'),
  );
  const input = preview(['v', 'BAD']);
  const output = await submit.handler(input, ctx);
  expect(rendered(output)).toContain('Scale checks unavailable for 1 of 1');
  const asked = await expectInputRequired(() => submit.handler({ ...input, mode: 'apply' }, ctx));
  expect(JSON.stringify(asked.inputRequests)).toContain('0 flagged');
  expect(reads).toHaveBeenCalledTimes(2);
});

it('counts a row with both scale and unit warnings only once at confirmation', async () => {
  const { ctx } = await server(['search/variables'], () => list([numerical]));
  const input = preview(['v', 'BAD']);
  input.observations[0]!.observationUnitDbId = 'other';
  const output = await submit.handler(input, ctx);
  expect(output.result).toMatchObject({
    flagged: 1,
    perRowWarnings: [{ rowIndex: 0 }, { rowIndex: 0 }],
  });
  const asked = await expectInputRequired(() => submit.handler({ ...input, mode: 'apply' }, ctx));
  expect(JSON.stringify(asked.inputRequests)).toContain('1 flagged');
});

it('propagates caller cancellation during search', async () => {
  const { ctx, controller } = await server(['search/variables'], () => {
    controller.abort();
    throw controller.signal.reason;
  });
  await expect(submit.handler(preview(['v', '0']), ctx)).rejects.toMatchObject({
    name: 'AbortError',
  });
});

it('bounds async search polling by the time left after the POST', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('BRAPI_COMPANION_TIMEOUT_MS', '2000');
  const { ctx, reads } = await server(['search/variables'], (url) => {
    if (url.pathname.endsWith('/variables')) {
      vi.setSystemTime(Date.now() + 1500);
      return jsonResponse(envelope({ searchResultsDbId: 'job' }), 202);
    }
    return jsonResponse(envelope([numerical]));
  });
  const output = await submit.handler(preview(['v', 'BAD']), ctx);
  expect(output.result).toMatchObject({ flagged: 1, knownVariableCount: 0 });
  expect(reads.mock.calls.map(([url, , timeoutMs]) => [url.pathname, timeoutMs])).toEqual([
    ['/brapi/v2/search/variables', 2000],
    ['/brapi/v2/search/variables/job', 500],
  ]);
});

it.each([200, 503])(
  'discloses unavailable scales on search HTTP %i with no usable results',
  async (status) => {
    const { ctx, reads } = await server(['search/variables'], () => {
      if (status === 503) throw serviceUnavailable('Fetch failed', { status });
      return list([]);
    });
    const output = await submit.handler(preview(['v', 'BAD']), ctx);
    expect(output.result).toMatchObject({ flagged: 0, knownVariableCount: 0, perRowWarnings: [] });
    expect(rendered(output)).toContain('Scale checks unavailable for 1 of 1');
    expect(reads).toHaveBeenCalledTimes(1);
  },
);
