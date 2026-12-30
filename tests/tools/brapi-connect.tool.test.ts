/**
 * @fileoverview End-to-end tests for the `brapi_connect` tool. Wires the
 * real ServerRegistry + CapabilityRegistry + BrapiClient with a stubbed
 * fetcher so the orientation envelope is composed from realistic upstream
 * responses without hitting a live server.
 *
 * @module tests/tools/brapi-connect.tool.test
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resetConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ServerConfig, ServerConfigSchema } from '@/config/server-config.js';
import { brapiConnect } from '@/mcp-server/tools/definitions/brapi-connect.tool.js';
import { brapiServerInfo } from '@/mcp-server/tools/definitions/brapi-server-info.tool.js';
import { type Fetcher, initBrapiClient, resetBrapiClient } from '@/services/brapi-client/index.js';
import {
  initBrapiDialectRegistry,
  resetBrapiDialectRegistry,
} from '@/services/brapi-dialect/index.js';
import {
  initCapabilityRegistry,
  resetCapabilityRegistry,
} from '@/services/capability-registry/index.js';
import { initServerRegistry, resetServerRegistry } from '@/services/server-registry/index.js';
import { runWireContract } from './_tool-test-helpers.js';

const BASE_URL = 'https://brapi.example.org/brapi/v2';

const baseConfig: ServerConfig = {
  ...ServerConfigSchema.parse({}),
  defaultApiKeyHeader: 'Authorization',
  datasetTtlSeconds: 86_400,
  loadLimit: 200,
  maxConcurrentRequests: 4,
  retryMaxAttempts: 0,
  retryBaseDelayMs: 1,
  referenceCacheTtlSeconds: 3_600,
  requestTimeoutMs: 1_000,
  callDeadlineMs: 50_000,
  companionTimeoutMs: 500,
  searchPollTimeoutMs: 5_000,
  searchPollIntervalMs: 1,
  allowPrivateIps: false,
  enableWrites: false,
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function envelope(result: unknown, pagination?: { totalCount: number }) {
  return {
    metadata: pagination ? { pagination } : {},
    result,
  };
}

/** Captured before any test stubs `globalThis.fetch`; used only to reach local stub servers. */
const realFetch = globalThis.fetch;

/** Global fetch that rejects everything except the given local origin. */
function unmockedGlobalFetch(allowOrigin?: string) {
  return vi.fn((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    return allowOrigin && url.startsWith(allowOrigin)
      ? realFetch(input, init)
      : Promise.reject(new Error(`Unmocked global fetch: ${url}`));
  });
}

/** Env vars any test here may set; blanked per test so a developer `.env` never leaks in. */
const BLANKED_ENV = [
  'BRAPI_DEFAULT_BASE_URL',
  'BRAPI_DEFAULT_USERNAME',
  'BRAPI_DEFAULT_PASSWORD',
  'BRAPI_DEFAULT_API_KEY',
  'BRAPI_DEFAULT_BEARER_TOKEN',
  'BRAPI_CASSAVA_BASE_URL',
  'BRAPI_CASSAVA_USERNAME',
  'BRAPI_CASSAVA_PASSWORD',
  'BRAPI_CGIAR_BASE_URL',
  'BRAPI_CGIAR_BEARER_TOKEN',
  'BRAPI_PROD_BASE_URL',
  'BRAPI_PROD_API_KEY',
  'BRAPI_PROD_API_KEY_HEADER',
];

describe('brapi_connect tool', () => {
  let fetcher: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetcher = vi.fn(async (url: string) => {
      throw new Error(`Unmocked fetcher call: ${url}`);
    });
    vi.stubGlobal('fetch', unmockedGlobalFetch());
    initBrapiClient(baseConfig, fetcher as unknown as Fetcher);
    initCapabilityRegistry(baseConfig);
    initBrapiDialectRegistry();
    initServerRegistry(baseConfig);
    // Bun auto-loads .env, which can leak BRAPI_* vars into tests. Clear the
    // ones any test in this suite might unintentionally pick up.
    for (const key of BLANKED_ENV) vi.stubEnv(key, '');
  });

  afterEach(() => {
    resetBrapiClient();
    resetCapabilityRegistry();
    resetBrapiDialectRegistry();
    resetServerRegistry();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('rejects incomplete logins on explicit connect and first use before any request', async () => {
    vi.stubEnv('BRAPI_CASSAVA_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_CASSAVA_USERNAME', 'SYNTHUSER');
    for (const tool of [brapiConnect, brapiServerInfo]) {
      const result = await runWireContract(tool, { alias: 'cassava' });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ConfigurationError,
          data: {
            reason: 'alias_login_invalid',
            recovery: { hint: expect.stringContaining('BRAPI_CASSAVA_PASSWORD') },
          },
        },
      });
      expect(JSON.stringify(result.content)).toContain('BRAPI_CASSAVA_PASSWORD');
      expect(JSON.stringify(result)).not.toContain('SYNTHUSER');
      expect(fetcher).not.toHaveBeenCalled();
    }
  });

  it('registers the connection, loads the capability profile, and composes the orientation envelope', async () => {
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/serverinfo')) {
        return jsonResponse(
          envelope({
            serverName: 'Test BrAPI',
            organizationName: 'Test Org',
            calls: [
              { service: 'studies', methods: ['GET'], versions: ['2.1'] },
              { service: 'germplasm', methods: ['GET'], versions: ['2.1'] },
              { service: 'search/studies', methods: ['POST'], versions: ['2.1'] },
            ],
          }),
        );
      }
      if (u.pathname.endsWith('/commoncropnames')) {
        return jsonResponse(envelope({ data: ['Cassava', 'Yam'] }));
      }
      if (u.pathname.endsWith('/studies')) {
        return jsonResponse(envelope({ data: [] }, { totalCount: 42 }));
      }
      if (u.pathname.endsWith('/germplasm')) {
        return jsonResponse(envelope({ data: [] }, { totalCount: 312 }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    const input = brapiConnect.input.parse({ baseUrl: BASE_URL });

    const result = await brapiConnect.handler(input, ctx);

    expect(result.alias).toBe('default');
    expect(result.baseUrl).toBe(BASE_URL);
    expect(result.server.name).toBe('Test BrAPI');
    expect(result.server.brapiVersion).toBe('2.1');
    expect(result.auth.mode).toBe('none');
    expect(result.capabilities.supportedCount).toBe(3);
    expect(result.capabilities.supported).toContain('studies');
    expect(result.capabilities.notableGaps).toContain('observations');
    expect(result.content.crops).toEqual(['Cassava', 'Yam']);
    expect(result.content.studyCount).toBe(42);
    expect(result.content.germplasmCount).toBe(312);
    expect(result.content.programCount).toBeUndefined(); // programs not in /calls
    // Spec dialect (no quirks) for a generic test server.
    expect(result.dialect.id).toBe('spec');
    expect(result.dialect.source).toBe('fallback');
    expect(result.dialect.envVar).toBe('BRAPI_DEFAULT_DIALECT');
    expect(result.dialect.disabledSearchEndpoints).toEqual([]);
    expect(result.dialect.notes).toEqual([]);
    // studies via GET, germplasm via GET; no variables or locations route.
    expect(result.nextToolSuggestions).toEqual([
      {
        toolName: 'brapi_find_studies',
        reason: 'The server exposes studies; start here to find study DbIds.',
        args: { alias: 'default' },
      },
      {
        toolName: 'brapi_find_germplasm',
        reason: 'The server exposes germplasm; start here to find germplasm DbIds.',
        args: { alias: 'default' },
      },
    ]);
    const text = (brapiConnect.format!(result)[0] as { text: string }).text;
    for (const suggestion of result.nextToolSuggestions) {
      expect(text).toContain(`\`${suggestion.toolName}\` \`{"alias":"default"}\``);
    }
  });

  it('surfaces the cassavabase dialect with disabled-search nouns when /serverinfo names CassavaBase', async () => {
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/serverinfo')) {
        return jsonResponse(
          envelope({
            serverName: 'CassavaBase',
            calls: [{ service: 'studies', methods: ['GET'], versions: ['2.1'] }],
          }),
        );
      }
      if (u.pathname.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });

    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    const result = await brapiConnect.handler(brapiConnect.input.parse({ baseUrl: BASE_URL }), ctx);

    expect(result.dialect.id).toBe('cassavabase');
    expect(result.dialect.source).toBe('server-name');
    expect(result.dialect.disabledSearchEndpoints).toContain('germplasm');
    expect(result.dialect.disabledSearchEndpoints).toContain('studies');
    expect(result.dialect.disabledSearchEndpoints).not.toContain('calls');
    expect(result.dialect.notes.some((note) => note.includes('SGN/Breedbase'))).toBe(true);
  });

  it('honors BRAPI_<ALIAS>_DIALECT env override and reflects source=env-override', async () => {
    vi.stubEnv('BRAPI_DEFAULT_DIALECT', 'spec');
    fetcher.mockImplementation(async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/serverinfo')) {
        return jsonResponse(
          envelope({
            serverName: 'CassavaBase', // would otherwise resolve to cassavabase
            calls: [{ service: 'studies', methods: ['GET'], versions: ['2.1'] }],
          }),
        );
      }
      if (u.pathname.endsWith('/commoncropnames')) return jsonResponse(envelope({ data: [] }));
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });

    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    const result = await brapiConnect.handler(brapiConnect.input.parse({ baseUrl: BASE_URL }), ctx);

    expect(result.dialect.id).toBe('spec');
    expect(result.dialect.source).toBe('env-override');
    expect(result.dialect.disabledSearchEndpoints).toEqual([]);
    expect(result.dialect.notes).toEqual([]);
  });

  it('rejects every caller login before any request and never echoes a secret', async () => {
    for (const auth of [
      { mode: 'none' },
      { mode: 'bearer', token: 'caller-secret' },
      { mode: 'sgn', username: 'user', password: 'caller-secret' },
      { mode: 'api_key', apiKey: 'caller-secret' },
      { mode: 'oauth2', clientId: 'client', clientSecret: 'caller-secret' },
    ]) {
      const result = await runWireContract(brapiConnect, { baseUrl: BASE_URL, auth });
      expect(result.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(JSON.stringify(result.content)).toContain('auth');
      expect(JSON.stringify(result)).not.toContain('caller-secret');
      expect(fetcher).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    }
  });

  it('uses the configured default for exact empty strings only', async () => {
    vi.stubEnv('BRAPI_DEFAULT_BASE_URL', BASE_URL);
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );
    const result = await runToolContract(brapiConnect, { alias: '', baseUrl: '' });
    expect(result.structuredContent).toMatchObject({ alias: 'default', baseUrl: BASE_URL });
    expect(JSON.stringify(result.content)).toContain(BASE_URL);
    for (const key of ['alias', 'baseUrl']) {
      expect((await runToolContract(brapiConnect, { [key]: '  ' })).isError).toBe(true);
    }
  });

  it('attaches the bearer header on the upstream /serverinfo call', async () => {
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );

    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    vi.stubEnv('BRAPI_DEFAULT_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_DEFAULT_BEARER_TOKEN', 'tok-123');
    const input = brapiConnect.input.parse({ baseUrl: BASE_URL });
    await brapiConnect.handler(input, ctx);

    const serverInfoCall = fetcher.mock.calls.find((c) => String(c[0]).endsWith('/serverinfo'));
    expect(serverInfoCall).toBeDefined();
    const headers = (serverInfoCall![3] as { headers: Record<string, string> }).headers;
    expect(headers.Authorization).toBe('Bearer tok-123');
  });

  it('supports a custom alias and keeps connections separate', async () => {
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );

    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    await brapiConnect.handler(
      brapiConnect.input.parse({ baseUrl: BASE_URL, alias: 'cassava' }),
      ctx,
    );
    await brapiConnect.handler(brapiConnect.input.parse({ baseUrl: BASE_URL, alias: 'yam' }), ctx);

    // Both aliases persisted in state.
    const cassava = await ctx.state.get('brapi/conn/cassava');
    const yam = await ctx.state.get('brapi/conn/yam');
    expect(cassava).toBeDefined();
    expect(yam).toBeDefined();
  });

  it('rejects invalid base URLs via ValidationError', async () => {
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    await expect(
      brapiConnect.handler(
        {
          baseUrl: 'ftp://example.com' as unknown as string,
          alias: 'default',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError });
  });

  it('falls back to BRAPI_DEFAULT_BASE_URL when agent omits baseUrl', async () => {
    vi.stubEnv('BRAPI_DEFAULT_BASE_URL', 'https://env-default.example.org/brapi/v2');
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );

    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    const result = await brapiConnect.handler(brapiConnect.input.parse({}), ctx);

    expect(result.baseUrl).toBe('https://env-default.example.org/brapi/v2');
    expect(result.auth.mode).toBe('none');
  });

  it('derives bearer auth from BRAPI_<ALIAS>_BEARER_TOKEN env var', async () => {
    vi.stubEnv('BRAPI_CGIAR_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_CGIAR_BEARER_TOKEN', 'env-tok');
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );

    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    const result = await brapiConnect.handler(brapiConnect.input.parse({ alias: 'cgiar' }), ctx);

    expect(result.baseUrl).toBe(BASE_URL);
    expect(result.auth.mode).toBe('bearer');
    const serverInfoCall = fetcher.mock.calls.find((c) => String(c[0]).endsWith('/serverinfo'));
    const headers = (serverInfoCall![3] as { headers: Record<string, string> }).headers;
    expect(headers.Authorization).toBe('Bearer env-tok');
  });

  it('derives api_key auth from BRAPI_<ALIAS>_API_KEY env var with custom header', async () => {
    vi.stubEnv('BRAPI_PROD_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_PROD_API_KEY', 'k123');
    vi.stubEnv('BRAPI_PROD_API_KEY_HEADER', 'X-API-Key');
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );

    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    const result = await brapiConnect.handler(brapiConnect.input.parse({ alias: 'prod' }), ctx);

    expect(result.auth.mode).toBe('api_key');
    const serverInfoCall = fetcher.mock.calls.find((c) => String(c[0]).endsWith('/serverinfo'));
    const headers = (serverInfoCall![3] as { headers: Record<string, string> }).headers;
    expect(headers['X-API-Key']).toBe('k123');
  });

  it('keeps two configured logins on one server separate', async () => {
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    for (const alias of ['one', 'two']) {
      vi.stubEnv(`BRAPI_${alias.toUpperCase()}_BASE_URL`, BASE_URL);
      vi.stubEnv(`BRAPI_${alias.toUpperCase()}_BEARER_TOKEN`, `token-${alias}`);
      const result = await brapiConnect.handler(
        brapiConnect.input.parse({ alias, baseUrl: '' }),
        ctx,
      );
      expect(result.auth.mode).toBe('bearer');
      expect(JSON.stringify([result, brapiConnect.format!(result)])).not.toContain(
        `token-${alias}`,
      );
    }
    for (const alias of ['one', 'two']) {
      expect(await ctx.state.get(`brapi/conn/${alias}`)).toMatchObject({
        resolvedAuth: { headerValue: `Bearer token-${alias}` },
      });
    }
  });

  it('throws ValidationError when no baseUrl is set anywhere', async () => {
    // Bun auto-loads .env, so explicitly clear any baseUrl env var that may
    // be present from the developer's local .env.
    vi.stubEnv('BRAPI_DEFAULT_BASE_URL', '');
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    await expect(brapiConnect.handler(brapiConnect.input.parse({}), ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/No baseUrl provided/),
      data: { reason: 'base_url_required', recovery: { hint: expect.stringContaining('baseUrl') } },
    });
  });

  it('renders base_url_required with actionable recovery before any request', async () => {
    const result = await runToolContract(brapiConnect, { alias: 'unknown' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: {
          reason: 'base_url_required',
          recovery: { hint: expect.stringContaining('configured or built-in alias') },
        },
      },
    });
    expect(JSON.stringify(result.content)).toContain('base_url_required');
    expect(JSON.stringify(result.content)).toContain('baseUrl');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('format() produces a readable markdown summary covering every surface', () => {
    const envelope = {
      alias: 'default',
      baseUrl: BASE_URL,
      server: { name: 'Test BrAPI', brapiVersion: '2.1', organizationName: 'Test Org' },
      auth: { mode: 'bearer' as const, headerName: 'Authorization' },
      capabilities: {
        supportedCount: 3,
        supported: ['germplasm', 'search/studies', 'studies'],
        notableGaps: ['observations', 'locations'],
      },
      dialect: {
        id: 'spec',
        source: 'fallback' as const,
        envVar: 'BRAPI_DEFAULT_DIALECT',
        disabledSearchEndpoints: [],
        notes: [],
      },
      content: { crops: ['Cassava'], studyCount: 42 },
      nextToolSuggestions: [
        {
          toolName: 'brapi_find_germplasm' as const,
          reason: 'The server exposes germplasm; start here to find germplasm DbIds.',
          args: { alias: 'default' },
        },
      ],
      notes: ['Test note'],
      fetchedAt: '2026-04-23T00:00:00.000Z',
    };
    const blocks = brapiConnect.format!(envelope);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain(
      '- `brapi_find_germplasm` `{"alias":"default"}` — The server exposes germplasm; start here to find germplasm DbIds.',
    );
    expect(text).toContain('Test BrAPI');
    expect(text).toContain('2.1');
    expect(text).toContain('Cassava');
    expect(text).toContain('42');
    expect(text).toContain('observations, locations');
    expect(text).toContain('Test note');
    // Dialect block surfaces id, source, and pin override.
    expect(text).toContain('spec');
    expect(text).toContain('fallback');
    expect(text).toContain('BRAPI_DEFAULT_DIALECT');
  });

  it('advertises only the anonymous-read builtins and the shared-namespace caveat', () => {
    expect(brapiConnect.input.shape.alias.description).toContain('`bti-cassava`');
    expect(brapiConnect.input.shape.alias.description).not.toMatch(/t3-/);
    expect(brapiConnect.input.shape).not.toHaveProperty('auth');
    expect(brapiConnect.description).toMatch(/re-registering an alias re-points/i);
  });
});

describe('brapi_connect against an auth-walled server (real socket)', () => {
  type Route = (req: IncomingMessage, res: ServerResponse) => void;
  const socketConfig: ServerConfig = { ...baseConfig, allowPrivateIps: true };
  let server: Server;
  let baseUrl: string;
  let hits: string[];
  let routes: Record<string, Route>;

  const ok =
    (result: unknown): Route =>
    (_req, res) => {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ metadata: {}, result }));
    };
  const status =
    (code: number): Route =>
    (_req, res) => {
      res.writeHead(code).end(`HTTP ${code}`);
    };
  const walled =
    (code: number, ok200: Route): Route =>
    (req, res) =>
      req.headers.authorization === 'Bearer good' ? ok200(req, res) : status(code)(req, res);

  beforeEach(async () => {
    hits = [];
    routes = {};
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://stub').pathname.replace(/^\/brapi\/v2/, '');
      hits.push(path);
      (routes[path] ?? status(404))(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    baseUrl = `${origin}/brapi/v2`;
    vi.stubGlobal('fetch', unmockedGlobalFetch(origin));
    initBrapiClient(socketConfig);
    initCapabilityRegistry(socketConfig);
    initBrapiDialectRegistry();
    initServerRegistry(socketConfig);
    for (const key of BLANKED_ENV) vi.stubEnv(key, '');
  });

  afterEach(async () => {
    resetBrapiClient();
    resetCapabilityRegistry();
    resetBrapiDialectRegistry();
    resetServerRegistry();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function cachedProfileKeys(ctx: ReturnType<typeof createMockContext>) {
    return (await ctx.state.list('brapi/capability/')).items.map((i) => i.key);
  }

  it('fails with upstream_unauthorized on a 401 /serverinfo, caching nothing', async () => {
    routes['/serverinfo'] = walled(401, ok({ calls: [{ service: 'studies', methods: ['GET'] }] }));
    routes['/commoncropnames'] = ok({ data: ['Wheat'] });
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    const error = await Promise.resolve(
      brapiConnect.handler(brapiConnect.input.parse({ baseUrl, alias: 'walled' }), ctx),
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Unauthorized,
      data: { reason: 'upstream_unauthorized', status: 401 },
    });
    expect(hits).toEqual(['/serverinfo']);
    expect(await cachedProfileKeys(ctx)).toEqual([]);

    vi.stubEnv('BRAPI_WALLED_BASE_URL', baseUrl);
    vi.stubEnv('BRAPI_WALLED_BEARER_TOKEN', 'good');
    const result = await brapiConnect.handler(brapiConnect.input.parse({ alias: 'walled' }), ctx);
    expect(result.auth.mode).toBe('bearer');
    expect(result.capabilities.supported).toEqual(['studies']);
    expect(result.content.crops).toEqual(['Wheat']);
  });

  it('fails with upstream_forbidden on a 403 /serverinfo', async () => {
    routes['/serverinfo'] = status(403);
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    await expect(
      brapiConnect.handler(brapiConnect.input.parse({ baseUrl }), ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
      data: { reason: 'upstream_forbidden' },
    });
    expect(await cachedProfileKeys(ctx)).toEqual([]);
  });

  it.each([
    [401, 'upstream_unauthorized', JsonRpcErrorCode.Unauthorized],
    [403, 'upstream_forbidden', JsonRpcErrorCode.Forbidden],
  ] as const)(
    'fills a credentials recovery hint on the wire for a %i /serverinfo',
    async (code, reason, rpcCode) => {
      routes['/serverinfo'] = status(code);

      const result = await runToolContract(
        brapiConnect,
        { baseUrl },
        { context: { tenantId: 't1' } },
      );

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: rpcCode,
          data: { reason, recovery: { hint: expect.stringMatching(/credentials/i) } },
        },
      });
    },
  );

  it('reports both discovery 404s and the versioned base URL on the wire', async () => {
    const root = new URL(baseUrl).origin;
    routes['/serverinfo'] = status(404);
    routes['/calls'] = status(404);

    const result = await runToolContract(
      brapiConnect,
      { alias: 'missing', baseUrl: root },
      { context: { tenantId: 't1' } },
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'capability_discovery_not_found',
          recovery: { hint: expect.stringContaining(`${root}/brapi/v2`) },
        },
      },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining(`${root}/brapi/v2`),
        }),
      ]),
    );
  });

  it('fails the same way when only the /calls fallback answers 401', async () => {
    routes['/serverinfo'] = ok({ serverName: 'Walled BrAPI' });
    routes['/calls'] = status(401);
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    await expect(
      brapiConnect.handler(brapiConnect.input.parse({ baseUrl }), ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Unauthorized,
      data: { reason: 'upstream_unauthorized' },
    });
    expect(hits).toEqual(['/serverinfo', '/calls']);
    expect(await cachedProfileKeys(ctx)).toEqual([]);
  });

  it('still connects when only /commoncropnames answers 401', async () => {
    routes['/serverinfo'] = ok({ calls: [{ service: 'studies', methods: ['GET'] }] });
    routes['/commoncropnames'] = status(401);
    routes['/studies'] = (_req, res) => {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ metadata: { pagination: { totalCount: 7 } }, result: { data: [] } }));
    };
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    const result = await brapiConnect.handler(brapiConnect.input.parse({ baseUrl }), ctx);
    expect(result.capabilities.supported).toEqual(['studies']);
    expect(result.content.crops).toEqual([]);
    expect(result.content.studyCount).toBe(7);
    expect(result.notes.some((n) => n.includes('/commoncropnames'))).toBe(true);
  });

  it('fails retryable when /serverinfo and /calls answer 5xx, registering and caching nothing', async () => {
    routes['/serverinfo'] = status(503);
    routes['/calls'] = status(503);
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    const definition = {
      ...brapiConnect,
      handler(input, contractCtx) {
        return brapiConnect.handler(input, { ...contractCtx, state: ctx.state });
      },
    } satisfies typeof brapiConnect;
    const result = await runToolContract(
      definition,
      { baseUrl, alias: 'flaky' },
      { context: { tenantId: 't1' } },
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'capability_discovery_unavailable',
          retryable: true,
          failedEndpoints: ['/serverinfo', '/calls'],
          recovery: { hint: expect.stringContaining('Retry brapi_connect') },
        },
      },
    });
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    expect(text).toContain('/serverinfo');
    expect(text).toContain('/calls');
    expect(text).toMatch(/reason capability_discovery_unavailable · retryable/);
    expect(hits).toEqual(['/serverinfo', '/calls']);
    expect(await ctx.state.get('brapi/conn/flaky')).toBeNull();
    expect(await cachedProfileKeys(ctx)).toEqual([]);
  });

  it.each([
    ['no auth', undefined],
    ['SGN auth', { mode: 'sgn', username: 'u', password: 'p' }],
  ] as const)(
    'with %s, refuses a base URL on a private address with its declared hint, caching and registering nothing',
    async (_label, auth) => {
      if (auth) {
        vi.stubEnv('BRAPI_PRIV_BASE_URL', baseUrl);
        vi.stubEnv('BRAPI_PRIV_USERNAME', auth.username);
        vi.stubEnv('BRAPI_PRIV_PASSWORD', auth.password);
      }
      routes['/serverinfo'] = ok({ calls: [{ service: 'studies', methods: ['GET'] }] });
      routes['/token'] = ok({ access_token: 't' });
      const guarded: ServerConfig = { ...socketConfig, allowPrivateIps: false };
      initBrapiClient(guarded);
      initCapabilityRegistry(guarded);
      initServerRegistry(guarded);
      const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
      const definition = {
        ...brapiConnect,
        handler: (parsed, contractCtx) =>
          brapiConnect.handler(parsed, { ...contractCtx, state: ctx.state }),
      } satisfies typeof brapiConnect;

      const result = await runToolContract(
        definition,
        { baseUrl, alias: 'priv' },
        { context: { tenantId: 't1' } },
      );

      const declared = brapiConnect.errors?.find((e) => e.reason === 'private_address_blocked');
      expect(declared).toBeDefined();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'private_address_blocked', recovery: { hint: declared?.recovery } },
        },
      });
      expect(hits).toEqual([]);
      expect(await ctx.state.get('brapi/conn/priv')).toBeNull();
      expect(await cachedProfileKeys(ctx)).toEqual([]);
    },
  );

  describe('a failed connect leaves registration state untouched', () => {
    const STUDIES = ok({ calls: [{ service: 'studies', methods: ['GET'] }] });

    it('does not register an alias whose profile fetch answers 401', async () => {
      routes['/serverinfo'] = status(401);
      const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

      await expect(
        brapiConnect.handler(brapiConnect.input.parse({ baseUrl, alias: 'fresh' }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'upstream_unauthorized' } });
      expect(await ctx.state.get('brapi/conn/fresh')).toBeNull();
      expect(await cachedProfileKeys(ctx)).toEqual([]);
    });

    it('does not register an alias whose profile fetch answers 403', async () => {
      routes['/serverinfo'] = status(403);
      const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

      await expect(
        brapiConnect.handler(brapiConnect.input.parse({ baseUrl, alias: 'fresh' }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'upstream_forbidden' } });
      expect(await ctx.state.get('brapi/conn/fresh')).toBeNull();
    });

    it('keeps the previous working registration and its cached profile after a 401 reconnect', async () => {
      routes['/serverinfo'] = walled(401, STUDIES);
      routes['/commoncropnames'] = ok({ data: ['Wheat'] });
      const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

      vi.stubEnv('BRAPI_WALLED_BASE_URL', baseUrl);
      vi.stubEnv('BRAPI_WALLED_BEARER_TOKEN', 'good');
      await brapiConnect.handler(brapiConnect.input.parse({ baseUrl, alias: 'walled' }), ctx);
      vi.stubEnv('BRAPI_WALLED_BEARER_TOKEN', '');
      const before = await ctx.state.get('brapi/conn/walled');
      const profilesBefore = await cachedProfileKeys(ctx);
      expect(before).toMatchObject({ authMode: 'bearer' });
      expect(profilesBefore).toHaveLength(1);

      await expect(
        brapiConnect.handler(brapiConnect.input.parse({ baseUrl, alias: 'walled' }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'upstream_unauthorized' } });

      expect(await ctx.state.get('brapi/conn/walled')).toEqual(before);
      expect(await cachedProfileKeys(ctx)).toEqual(profilesBefore);

      // The surviving registration still works without another connect.
      const hitsBefore = hits.length;
      const info = await brapiServerInfo.handler(brapiServerInfo.input.parse({ alias: 'walled' }), {
        ...createMockContext({ tenantId: 't1', errors: brapiServerInfo.errors }),
        state: ctx.state,
      });
      expect(info.auth.mode).toBe('bearer');
      expect(info.capabilities.supported).toEqual(['studies']);
      expect(hits.slice(hitsBefore)).not.toContain('/serverinfo');
    });

    it('keeps the previous registration when a token exchange fails', async () => {
      routes['/serverinfo'] = STUDIES;
      routes['/token'] = status(500);
      const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

      await brapiConnect.handler(brapiConnect.input.parse({ baseUrl, alias: 'sgn' }), ctx);
      const before = await ctx.state.get('brapi/conn/sgn');
      expect(before).toMatchObject({ authMode: 'none' });
      vi.stubEnv('BRAPI_SGN_BASE_URL', baseUrl);
      vi.stubEnv('BRAPI_SGN_USERNAME', 'u');
      vi.stubEnv('BRAPI_SGN_PASSWORD', 'p');
      await expect(
        brapiConnect.handler(brapiConnect.input.parse({ baseUrl, alias: 'sgn' }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'auth_token_exchange_failed' } });
      expect(await ctx.state.get('brapi/conn/sgn')).toEqual(before);
    });
  });
});

describe('brapi_connect env credential pairing', () => {
  let fetcher: ReturnType<typeof vi.fn>;
  let globalFetch: ReturnType<typeof unmockedGlobalFetch>;

  beforeEach(() => {
    fetcher = vi.fn(async (url: string) => {
      throw new Error(`Unmocked fetcher call: ${url}`);
    });
    globalFetch = unmockedGlobalFetch();
    vi.stubGlobal('fetch', globalFetch);
    initBrapiClient(baseConfig, fetcher as unknown as Fetcher);
    initCapabilityRegistry(baseConfig);
    initBrapiDialectRegistry();
    initServerRegistry(baseConfig);
    for (const key of BLANKED_ENV) vi.stubEnv(key, '');
  });

  afterEach(() => {
    resetBrapiClient();
    resetCapabilityRegistry();
    resetBrapiDialectRegistry();
    resetServerRegistry();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('refuses a mismatched caller baseUrl before any /token exchange or upstream request', async () => {
    vi.stubEnv('BRAPI_CASSAVA_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_CASSAVA_USERNAME', 'envuser');
    vi.stubEnv('BRAPI_CASSAVA_PASSWORD', 'envpass');
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    const error = await Promise.resolve(
      brapiConnect.handler(
        brapiConnect.input.parse({ alias: 'cassava', baseUrl: 'https://other.example/brapi/v2' }),
        ctx,
      ),
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
      data: {
        reason: 'auth_base_url_mismatch',
        retryable: false,
        recovery: { hint: expect.stringContaining('Omit `baseUrl`') },
      },
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
    expect(await ctx.state.get('brapi/conn/cassava')).toBeNull();
  });

  it('refuses a caller baseUrl carrying userinfo without echoing it, even for a credentialed alias', async () => {
    vi.stubEnv('BRAPI_CASSAVA_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_CASSAVA_USERNAME', 'envuser');
    vi.stubEnv('BRAPI_CASSAVA_PASSWORD', 'envpass');
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    const error = await Promise.resolve(
      brapiConnect.handler(
        brapiConnect.input.parse({
          alias: 'cassava',
          baseUrl: 'https://someone:url-secret@other.example/brapi/v2',
        }),
        ctx,
      ),
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
    const { message, data } = error as { message: string; data?: unknown };
    expect(JSON.stringify({ message, data })).not.toContain('url-secret');
    expect(fetcher).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
    expect(await ctx.state.get('brapi/conn/cassava')).toBeNull();
  });

  it('keeps the previous registration for the alias after a mismatch refusal', async () => {
    vi.stubEnv('BRAPI_CGIAR_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_CGIAR_BEARER_TOKEN', 'env-tok');
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });
    await brapiConnect.handler(brapiConnect.input.parse({ alias: 'cgiar' }), ctx);
    const before = await ctx.state.get('brapi/conn/cgiar');
    const callsBefore = fetcher.mock.calls.length;

    await expect(
      brapiConnect.handler(
        brapiConnect.input.parse({ alias: 'cgiar', baseUrl: 'https://other.example/brapi/v2' }),
        ctx,
      ),
    ).rejects.toMatchObject({ data: { reason: 'auth_base_url_mismatch' } });
    expect(await ctx.state.get('brapi/conn/cgiar')).toEqual(before);
    expect(fetcher.mock.calls.length).toBe(callsBefore);
  });

  it('keeps the env credentials when the caller baseUrl names the configured server', async () => {
    vi.stubEnv('BRAPI_CGIAR_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_CGIAR_BEARER_TOKEN', 'env-tok');
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    const result = await brapiConnect.handler(
      brapiConnect.input.parse({ alias: 'cgiar', baseUrl: `${BASE_URL}/` }),
      ctx,
    );
    expect(result.auth.mode).toBe('bearer');
    const serverInfoCall = fetcher.mock.calls.find((c) => String(c[0]).endsWith('/serverinfo'));
    expect((serverInfoCall![3] as { headers: Record<string, string> }).headers.Authorization).toBe(
      'Bearer env-tok',
    );
  });

  it('refuses alias credentials with no URL of their own before any request', async () => {
    vi.stubEnv('BRAPI_DEFAULT_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_CGIAR_BEARER_TOKEN', 'orphan-tok');
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    const error = await Promise.resolve(
      brapiConnect.handler(brapiConnect.input.parse({ alias: 'cgiar' }), ctx),
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      data: {
        reason: 'alias_base_url_unset',
        retryable: false,
        recovery: { hint: expect.stringContaining('BRAPI_CGIAR_BASE_URL') },
      },
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
    expect(await ctx.state.get('brapi/conn/cgiar')).toBeNull();
  });

  it('refuses a configured base URL that is not a URL, naming its variable, before any request', async () => {
    vi.stubEnv('BRAPI_CGIAR_BASE_URL', 'notaurl');

    const result = await runToolContract(
      brapiConnect,
      { alias: 'cgiar' },
      { context: { tenantId: 't1' } },
    );
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ConfigurationError,
        data: {
          reason: 'alias_base_url_invalid',
          retryable: false,
          recovery: { hint: expect.stringContaining('BRAPI_CGIAR_BASE_URL') },
        },
      },
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('connects anonymously when only default credentials exist for another server', async () => {
    vi.stubEnv('BRAPI_DEFAULT_BASE_URL', 'https://default.example/brapi/v2');
    vi.stubEnv('BRAPI_DEFAULT_BEARER_TOKEN', 'default-tok');
    fetcher.mockImplementation(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );
    const ctx = createMockContext({ tenantId: 't1', errors: brapiConnect.errors });

    const result = await brapiConnect.handler(
      brapiConnect.input.parse({ alias: 'elsewhere', baseUrl: BASE_URL }),
      ctx,
    );
    expect(result.auth.mode).toBe('none');
    for (const call of fetcher.mock.calls) {
      const headers = (call[3] as { headers: Record<string, string> }).headers;
      expect(headers.Authorization).toBeUndefined();
    }
  });
});

describe('brapi_connect session isolation for configured credentials', () => {
  const isolatedConfig: ServerConfig = { ...baseConfig, sessionIsolation: true };
  let fetcher: ReturnType<typeof vi.fn>;
  let globalFetch: ReturnType<typeof unmockedGlobalFetch>;

  function setDeployment(env: Record<string, string>, config: ServerConfig = isolatedConfig) {
    resetConfig(env);
    initServerRegistry(config);
  }

  beforeEach(() => {
    fetcher = vi.fn(async () =>
      jsonResponse(envelope({ calls: [{ service: 'studies', methods: ['GET'] }] })),
    );
    globalFetch = unmockedGlobalFetch();
    vi.stubGlobal('fetch', globalFetch);
    initBrapiClient(baseConfig, fetcher as unknown as Fetcher);
    initCapabilityRegistry(baseConfig);
    initBrapiDialectRegistry();
    for (const key of BLANKED_ENV) vi.stubEnv(key, '');
    setDeployment({ MCP_TRANSPORT_TYPE: 'http', MCP_AUTH_MODE: 'none' });
  });

  afterEach(() => {
    resetConfig();
    resetBrapiClient();
    resetCapabilityRegistry();
    resetBrapiDialectRegistry();
    resetServerRegistry();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function bearerInput() {
    vi.stubEnv('BRAPI_MINE_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_MINE_BEARER_TOKEN', 'configured-tok');
    return brapiConnect.input.parse({ alias: 'mine' });
  }

  it('rejects caller credentials on shared HTTP before token exchange', async () => {
    const result = await runWireContract(
      brapiConnect,
      { baseUrl: BASE_URL, alias: 'mine', auth: { mode: 'sgn', username: 'u', password: 'p' } },
      { context: { tenantId: 'default' } },
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: -32602, data: { reason: 'invalid_arguments' } },
    });
    expect(globalFetch).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('scopes the login to its session when one is present', async () => {
    const ctx = createMockContext({
      tenantId: 'default',
      sessionId: 'sess-1',
      errors: brapiConnect.errors,
    });
    const result = await brapiConnect.handler(bearerInput(), ctx);
    expect(result.auth.mode).toBe('bearer');
    expect(await ctx.state.get('brapi/conn/sess/sess-1/mine')).not.toBeNull();
  });

  it('keeps the previous keyless registration after refusing caller credentials', async () => {
    const ctx = createMockContext({ tenantId: 'default', errors: brapiConnect.errors });
    await brapiConnect.handler(brapiConnect.input.parse({ baseUrl: BASE_URL, alias: 'mine' }), ctx);
    const before = await ctx.state.get('brapi/conn/mine');
    expect(before).toMatchObject({ authMode: 'none' });

    const definition = {
      ...brapiConnect,
      handler: (input, wireCtx) => brapiConnect.handler(input, { ...wireCtx, state: ctx.state }),
    } satisfies typeof brapiConnect;
    const result = await runWireContract(definition, {
      alias: 'mine',
      baseUrl: BASE_URL,
      auth: { mode: 'none' },
    });
    expect(result.isError).toBe(true);
    expect(await ctx.state.get('brapi/conn/mine')).toEqual(before);
  });

  it('allows keyless connections without a session', async () => {
    const ctx = createMockContext({ tenantId: 'default', errors: brapiConnect.errors });
    const result = await brapiConnect.handler(brapiConnect.input.parse({ baseUrl: BASE_URL }), ctx);
    expect(result.auth.mode).toBe('none');
  });

  it('allows operator env credentials without a session', async () => {
    vi.stubEnv('BRAPI_CGIAR_BASE_URL', BASE_URL);
    vi.stubEnv('BRAPI_CGIAR_BEARER_TOKEN', 'env-tok');
    const ctx = createMockContext({ tenantId: 'default', errors: brapiConnect.errors });
    const result = await brapiConnect.handler(brapiConnect.input.parse({ alias: 'cgiar' }), ctx);
    expect(result.auth.mode).toBe('bearer');
  });

  it('allows configured credentials over stdio', async () => {
    setDeployment({ MCP_TRANSPORT_TYPE: 'stdio', MCP_AUTH_MODE: 'none' });
    const ctx = createMockContext({ tenantId: 'default', errors: brapiConnect.errors });
    await expect(brapiConnect.handler(bearerInput(), ctx)).resolves.toMatchObject({
      auth: { mode: 'bearer' },
    });
  });

  it('allows configured credentials on an auth-scoped deployment', async () => {
    setDeployment({
      MCP_TRANSPORT_TYPE: 'http',
      MCP_AUTH_MODE: 'jwt',
      MCP_AUTH_SECRET_KEY: 'x'.repeat(32),
    });
    const ctx = createMockContext({ tenantId: 'tenant-a', errors: brapiConnect.errors });
    await expect(brapiConnect.handler(bearerInput(), ctx)).resolves.toMatchObject({
      auth: { mode: 'bearer' },
    });
  });

  it('allows configured credentials when session isolation is off', async () => {
    setDeployment(
      { MCP_TRANSPORT_TYPE: 'http', MCP_AUTH_MODE: 'none' },
      { ...baseConfig, sessionIsolation: false },
    );
    const ctx = createMockContext({ tenantId: 'default', errors: brapiConnect.errors });
    await expect(brapiConnect.handler(bearerInput(), ctx)).resolves.toMatchObject({
      auth: { mode: 'bearer' },
    });
  });
});

describe('two logins on one server', () => {
  const ADMIN = 'Bearer SYNTHADMIN';
  let fetcher: ReturnType<typeof vi.fn<Fetcher>>;
  let tokens: number;

  beforeEach(() => {
    tokens = 0;
    fetcher = vi.fn<Fetcher>(async (url, _timeoutMs, _ctx, init) => {
      const path = new URL(String(url)).pathname;
      const admin = new Headers(init?.headers).get('authorization') === ADMIN;
      if (path.endsWith('/serverinfo')) {
        const methods = admin ? ['GET', 'POST'] : ['GET'];
        return jsonResponse(
          envelope({
            serverName: admin ? 'Admin view' : 'Guest view',
            calls: [{ service: 'observations', methods, versions: ['2.1'] }],
          }),
        );
      }
      return jsonResponse(envelope({ data: [] }, { totalCount: 0 }));
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ access_token: `SYNTHTOKEN${++tokens}` })),
    );
    initBrapiClient(baseConfig, fetcher);
    initCapabilityRegistry(baseConfig);
    initBrapiDialectRegistry();
    initServerRegistry(baseConfig);
    for (const key of BLANKED_ENV) vi.stubEnv(key, '');
    for (const alias of ['ADM', 'GST', 'SGN']) vi.stubEnv(`BRAPI_${alias}_BASE_URL`, BASE_URL);
    vi.stubEnv('BRAPI_ADM_BEARER_TOKEN', 'SYNTHADMIN');
    vi.stubEnv('BRAPI_GST_BEARER_TOKEN', 'SYNTHGUEST');
    vi.stubEnv('BRAPI_SGN_USERNAME', 'SYNTHUSER');
    vi.stubEnv('BRAPI_SGN_PASSWORD', 'SYNTHPASS');
  });

  afterEach(() => {
    resetBrapiClient();
    resetCapabilityRegistry();
    resetBrapiDialectRegistry();
    resetServerRegistry();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const context = (sessionId?: string) =>
    createMockContext({
      tenantId: 't1',
      errors: brapiConnect.errors,
      ...(sessionId && { sessionId }),
    });
  const connect = (alias: string, ctx: ReturnType<typeof context>) =>
    brapiConnect.handler(brapiConnect.input.parse({ alias }), ctx);
  const info = (alias: string, ctx: ReturnType<typeof context>, forceRefresh = false) => {
    const { fail, recoveryFor } = createMockContext({ errors: brapiServerInfo.errors });
    return brapiServerInfo.handler(brapiServerInfo.input.parse({ alias, forceRefresh }), {
      ...ctx,
      fail,
      recoveryFor,
    });
  };
  const discoveries = () =>
    fetcher.mock.calls.filter(([url]) => String(url).endsWith('/serverinfo')).length;

  it.each([
    ['adm', 'gst'],
    ['gst', 'adm'],
  ])('connecting %s and then %s leaves each its own view of the server', async (first, second) => {
    const names = { adm: 'Admin view', gst: 'Guest view' } as Record<string, string>;
    const ctx = context();
    await connect(first, ctx);
    await connect(second, ctx);
    const before = discoveries();
    expect((await info(first, ctx)).server.name).toBe(names[first]);
    expect((await info(second, ctx)).server.name).toBe(names[second]);
    expect(discoveries()).toBe(before);
  });

  it('forceRefresh fetches the profile of its own login again and keeps the other one', async () => {
    const ctx = context();
    await connect('adm', ctx);
    await connect('gst', ctx);
    const before = discoveries();
    expect((await info('adm', ctx, true)).server.name).toBe('Admin view');
    expect(discoveries()).toBe(before + 1);
    expect((await info('gst', ctx)).server.name).toBe('Guest view');
    expect(discoveries()).toBe(before + 1);
  });

  it('shares one profile between sessions on one alias, though each gets its own token', async () => {
    const one = context('sess-1');
    const two = { ...context('sess-2'), state: one.state };
    await connect('sgn', one);
    await info('sgn', two);
    expect(tokens).toBe(2);
    expect(discoveries()).toBe(1);
  });

  it('keeps the login out of every key it stores', async () => {
    const ctx = context();
    for (const alias of ['adm', 'gst', 'sgn']) await connect(alias, ctx);
    const { items } = await ctx.state.list('brapi/');
    const keys = items.map((item) => item.key);
    expect(keys.filter((key) => key.startsWith('brapi/capability/'))).toHaveLength(3);
    expect(keys.join('\n')).not.toContain('SYNTH');
  });

  it('refuses an alias with two logins on the wire before any request', async () => {
    vi.stubEnv('BRAPI_ADM_API_KEY', 'SYNTHKEY');
    const result = await runToolContract(brapiConnect, { alias: 'adm' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'alias_login_invalid', recovery: { hint: expect.any(String) } },
      },
    });
    const surface = JSON.stringify(result);
    expect(surface).toContain('must keep one');
    expect(surface).not.toContain('SYNTH');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
