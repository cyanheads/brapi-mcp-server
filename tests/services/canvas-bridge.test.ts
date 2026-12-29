/**
 * @fileoverview Unit tests for CanvasBridge — the per-tenant default-canvas
 * resolver, dataframe naming, provenance tracking, and register/drop hooks.
 * Uses DuckDB for registration and type checks and a fake for isolated state tests.
 *
 * @module tests/services/canvas-bridge.test
 */

import { tmpdir } from 'node:os';
import type { Context } from '@cyanheads/mcp-ts-core';
import { CanvasRegistry, DataCanvas, DuckdbProvider } from '@cyanheads/mcp-ts-core/canvas';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type ServerConfig, ServerConfigSchema } from '@/config/server-config.js';
import { CanvasBridge } from '@/services/canvas-bridge/canvas-bridge.js';
import { FakeDataCanvas } from './_fake-canvas.js';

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
  genotypeCallsMaxPull: 100_000,
  canvasDropEnabled: false,
  canvasMaxRows: 100,
  canvasQueryTimeoutMs: 30_000,
  sessionIsolation: true,
};

function asCanvas(fake: FakeDataCanvas): DataCanvas {
  return fake as unknown as DataCanvas;
}

/**
 * Build N mock contexts that all see the same backing state Map. Mirrors what
 * the framework does in production under one tenantId — `StorageService` keys
 * writes by tenant, so two handlers under the same `tid` share the same view.
 * `createMockContext` gives each call its own private Map by default; this
 * helper patches them onto a shared store so multi-context collaboration
 * inside one tenant can be tested faithfully.
 */
function createSharedTenantContexts(tenantId: string, count: number): Context[] {
  const store = new Map<string, unknown>();
  const expiry = new Map<string, number>();

  const buildState = (): Context['state'] =>
    ({
      async get<T>(key: string): Promise<T | null> {
        const exp = expiry.get(key);
        if (exp !== undefined && exp <= Date.now()) {
          store.delete(key);
          expiry.delete(key);
          return null;
        }
        return (store.get(key) as T | undefined) ?? null;
      },
      async set(key: string, value: unknown, opts?: { ttl?: number }): Promise<void> {
        store.set(key, value);
        if (opts?.ttl !== undefined) expiry.set(key, Date.now() + opts.ttl * 1000);
      },
      async delete(key: string): Promise<void> {
        store.delete(key);
        expiry.delete(key);
      },
      async deleteMany(): Promise<number> {
        return 0;
      },
      async getMany<T>(): Promise<Map<string, T>> {
        return new Map();
      },
      async list(): Promise<{ items: Array<{ key: string; value: unknown }>; cursor?: string }> {
        return { items: [] };
      },
      async setMany(): Promise<void> {
        /* unused by CanvasBridge */
      },
    }) as unknown as Context['state'];

  return Array.from({ length: count }, () => {
    const ctx = createMockContext({ tenantId });
    (ctx as { state: Context['state'] }).state = buildState();
    return ctx;
  });
}

describe('CanvasBridge.getInstance', () => {
  let canvas: FakeDataCanvas;
  let bridge: CanvasBridge;

  beforeEach(() => {
    canvas = new FakeDataCanvas();
    bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
  });

  it('acquires a fresh canvas on first call and caches the canvasId', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const instance = await bridge.getInstance(ctx);
    expect(instance.isNew).toBe(true);
    const cached = await ctx.state.get<string>('brapi/canvas/default');
    expect(cached).toBe(instance.canvasId);
  });

  it('reuses the cached canvasId on subsequent calls', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const first = await bridge.getInstance(ctx);
    const second = await bridge.getInstance(ctx);
    expect(second.canvasId).toBe(first.canvasId);
    expect(second.isNew).toBe(false);
  });

  it('isolates canvases by tenant', async () => {
    const ctxA = createMockContext({ tenantId: 'tenant-a' });
    const ctxB = createMockContext({ tenantId: 'tenant-b' });
    const a = await bridge.getInstance(ctxA);
    const b = await bridge.getInstance(ctxB);
    expect(a.canvasId).not.toBe(b.canvasId);
  });

  it('recovers from a stale cached id by clearing and re-acquiring', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const original = await bridge.getInstance(ctx);
    // Simulate the cached canvas being dropped externally (TTL expiry).
    await canvas.drop(original.canvasId);
    const fresh = await bridge.getInstance(ctx);
    expect(fresh.canvasId).not.toBe(original.canvasId);
    expect(fresh.isNew).toBe(true);
    const cached = await ctx.state.get<string>('brapi/canvas/default');
    expect(cached).toBe(fresh.canvasId);
  });
});

describe('CanvasBridge with DuckDB', () => {
  function setup() {
    const provider = new DuckdbProvider({
      defaultRowLimit: 100,
      exportRootPath: tmpdir(),
      memoryLimitMb: 128,
      schemaSniffRows: 10,
    });
    const canvas = new DataCanvas(
      provider,
      new CanvasRegistry(provider, {
        absoluteCapMs: 60_000,
        maxCanvasesPerTenant: 10,
        sweeperIntervalMs: 0,
        ttlMs: 60_000,
      }),
    );
    return { canvas, provider, bridge: new CanvasBridge(canvas, baseConfig) };
  }

  it.each(['fresh', 'stale'])(
    'keeps all concurrently staged %s canvas tables reachable',
    async (scenario) => {
      const { canvas, bridge } = setup();
      const contexts = createSharedTenantContexts('concurrent', 5);
      const ctx = contexts[0]!;
      try {
        if (scenario === 'stale') {
          const dead = await bridge.getInstance(ctx);
          await canvas.drop(dead.canvasId, ctx);
        }
        const handles = await Promise.all(
          contexts.map((request, rowId) =>
            bridge.registerDataframe(request, {
              source: 'find_observations',
              baseUrl: 'https://b/v2',
              query: { rowId },
              rows: [{ rowId }],
            }),
          ),
        );
        expect(canvas.countForTenant(ctx)).toBe(1);
        const described = await bridge.describe(ctx);
        expect(described.map(({ name }) => name).sort()).toEqual(
          handles.map(({ tableName }) => tableName).sort(),
        );
        for (const [rowId, handle] of handles.entries()) {
          const data = await bridge.query(ctx, `SELECT rowId FROM ${handle.tableName}`);
          expect(data.rows).toEqual([{ rowId: String(rowId) }]);
          expect(
            described.find(({ name }) => name === handle.tableName)?.provenance?.query,
          ).toEqual({ rowId });
        }
      } finally {
        await canvas.shutdown(ctx);
      }
    },
  );

  it('releases a canvas when pointer persistence fails and allows a retry', async () => {
    const { canvas, bridge } = setup();
    const ctx = createMockContext({ tenantId: 'pointer-failure' });
    const failure = new Error('storage unavailable');
    vi.spyOn(ctx.state, 'set').mockRejectedValueOnce(failure);
    try {
      await expect(bridge.getInstance(ctx)).rejects.toBe(failure);
      expect(canvas.countForTenant(ctx)).toBe(0);
      await expect(bridge.getInstance(ctx)).resolves.toMatchObject({ isNew: true });
      expect(canvas.countForTenant(ctx)).toBe(1);
    } finally {
      await canvas.shutdown(ctx);
    }
  });

  it('keeps the shared slot recoverable after failed or cancelled acquisition', async () => {
    const { canvas, provider, bridge } = setup();
    const [ctx, cancelled] = createSharedTenantContexts('acquisition-failure', 2) as [
      Context,
      Context,
    ];
    const failure = new Error('DuckDB unavailable');
    vi.spyOn(provider, 'initCanvas').mockRejectedValueOnce(failure);
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(bridge.getInstance(ctx)).rejects.toBe(failure);
      await expect(bridge.getInstance({ ...cancelled, signal: controller.signal })).rejects.toBe(
        controller.signal.reason,
      );
      expect(await ctx.state.get('brapi/canvas/default')).toBeNull();
      expect(canvas.countForTenant(ctx)).toBe(0);
      await expect(bridge.getInstance(ctx)).resolves.toMatchObject({ isNew: true });
    } finally {
      await canvas.shutdown(ctx);
    }
  });

  it('keeps late columns, fractions, and mixed markers beyond the sniff window', async () => {
    const { canvas, bridge } = setup();
    const ctx = createMockContext();
    try {
      const { tableName } = await bridge.registerDataframe(ctx, {
        source: 'raw_get',
        baseUrl: 'https://b/v2',
        query: {},
        rows: [
          ...Array.from({ length: 10 }, () => ({ score: 1, reading: 2, note: '' })),
          { score: 1.5, reading: 'N/A', late: true, note: ['a', 'b'] },
        ],
      });
      const result = await bridge.query(ctx, `SELECT * FROM ${tableName} WHERE late`);
      expect(result.rows).toEqual([{ score: 1.5, reading: 'N/A', note: '["a","b"]', late: true }]);
    } finally {
      await canvas.shutdown(ctx);
    }
  });

  it('stages a whole number outside the BIGINT range', async () => {
    const { canvas, bridge } = setup();
    const ctx = createMockContext();
    try {
      const { tableName } = await bridge.registerDataframe(ctx, {
        source: 'raw_get',
        baseUrl: 'https://b/v2',
        query: {},
        rows: [{ reading: 1e20 }],
      });
      const result = await bridge.query(ctx, `SELECT reading FROM ${tableName}`);
      expect(result.rows).toEqual([{ reading: 1e20 }]);
    } finally {
      await canvas.shutdown(ctx);
    }
  });

  it('registers and queries an explicit empty schema with normal provenance', async () => {
    const { canvas, bridge } = setup();
    const ctx = createMockContext({ tenantId: 'empty-matrix' });
    try {
      const handle = await bridge.registerDataframe(ctx, {
        source: 'export_genotype_matrix',
        baseUrl: 'https://b/v2',
        query: { variantSetDbIds: ['empty'] },
        rows: [],
        emptySchema: [{ name: 'germplasmDbId', type: 'VARCHAR', nullable: true }],
      });
      expect(
        await bridge.query(ctx, `SELECT germplasmDbId FROM ${handle.tableName}`),
      ).toMatchObject({
        columns: ['germplasmDbId'],
        rows: [],
        rowCount: 0,
      });
      expect(await bridge.describe(ctx, { tableName: handle.tableName })).toMatchObject([
        {
          rowCount: 0,
          provenance: { source: 'export_genotype_matrix', query: { variantSetDbIds: ['empty'] } },
        },
      ]);
    } finally {
      await canvas.shutdown(ctx);
    }
  });
});

describe('CanvasBridge — multi-context tenant scoping', () => {
  let canvas: FakeDataCanvas;
  let bridge: CanvasBridge;

  beforeEach(() => {
    canvas = new FakeDataCanvas();
    bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
  });

  it('shares one canvas across two contexts in the same tenant', async () => {
    const [ctx1, ctx2] = createSharedTenantContexts('alice', 2) as [Context, Context];
    const first = await bridge.getInstance(ctx1);
    const second = await bridge.getInstance(ctx2);
    expect(second.canvasId).toBe(first.canvasId);
    expect(second.isNew).toBe(false);
  });

  it('lets a second context in the same tenant see a dataframe registered by the first', async () => {
    const [registrar, viewer] = createSharedTenantContexts('alice', 2) as [Context, Context];
    const handle = await bridge.registerDataframe(registrar, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: { studies: ['422'] },
      rows: [{ observationDbId: 'o1' }, { observationDbId: 'o2' }],
    });
    const tables = await bridge.describe(viewer, { tableName: handle.tableName });
    expect(tables).toHaveLength(1);
    expect(tables[0]?.name).toBe(handle.tableName);
    expect(tables[0]?.rowCount).toBe(2);
    expect(tables[0]?.provenance?.source).toBe('find_observations');
    expect(tables[0]?.provenance?.baseUrl).toBe('https://b/v2');
  });

  it('hides one tenant’s dataframe from another tenant even if the canvasId leaks', async () => {
    // Register a dataframe under tenant alice.
    const ctxAlice = createMockContext({ tenantId: 'alice' });
    const handle = await bridge.registerDataframe(ctxAlice, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ observationDbId: 'o1' }],
    });
    const aliceCanvas = await bridge.getInstance(ctxAlice);

    // Simulate a state-poisoning attack — plant alice's canvasId in bob's
    // tenant-scoped state. The framework's tenant gate (mirrored by
    // FakeDataCanvas.acquire) rejects the cross-tenant acquire; the bridge's
    // recovery path then carves bob a fresh canvas under his own tenantId.
    const ctxBob = createMockContext({ tenantId: 'bob' });
    await ctxBob.state.set('brapi/canvas/default', aliceCanvas.canvasId);

    const bobCanvas = await bridge.getInstance(ctxBob);
    expect(bobCanvas.canvasId).not.toBe(aliceCanvas.canvasId);

    // bob's canvas is empty — alice's df_<uuid> is unreachable.
    const bobTables = await bridge.describe(ctxBob);
    expect(bobTables).toEqual([]);
    const namedLookup = await bridge.describe(ctxBob, { tableName: handle.tableName });
    expect(namedLookup).toEqual([]);
  });
});

/**
 * Build N contexts in one tenant, each with a distinct (or undefined)
 * sessionId, sharing one backing state Map. Mirrors what the framework
 * produces under HTTP stateful: many concurrent sessions, one tenant view
 * of state, distinct sessionIds per request envelope.
 */
function createSharedTenantContextsWithSessions(
  tenantId: string,
  sessionIds: ReadonlyArray<string | undefined>,
): Context[] {
  const store = new Map<string, unknown>();
  const expiry = new Map<string, number>();
  const buildState = () =>
    ({
      async get<T>(key: string): Promise<T | null> {
        const exp = expiry.get(key);
        if (exp !== undefined && exp <= Date.now()) {
          store.delete(key);
          expiry.delete(key);
          return null;
        }
        return (store.get(key) as T | undefined) ?? null;
      },
      async set(key: string, value: unknown, opts?: { ttl?: number }): Promise<void> {
        store.set(key, value);
        if (opts?.ttl !== undefined) expiry.set(key, Date.now() + opts.ttl * 1000);
      },
      async delete(key: string): Promise<void> {
        store.delete(key);
        expiry.delete(key);
      },
      async deleteMany(): Promise<number> {
        return 0;
      },
      async getMany<T>(): Promise<Map<string, T>> {
        return new Map();
      },
      async list(): Promise<{ items: Array<{ key: string; value: unknown }>; cursor?: string }> {
        return { items: [] };
      },
      async setMany(): Promise<void> {
        /* unused */
      },
    }) as unknown as Context['state'];

  return sessionIds.map((sessionId) => {
    const opts: { tenantId: string; sessionId?: string } = { tenantId };
    if (sessionId !== undefined) opts.sessionId = sessionId;
    const ctx = createMockContext(opts);
    (ctx as { state: Context['state'] }).state = buildState();
    return ctx;
  });
}

describe('CanvasBridge — session isolation', () => {
  let canvas: FakeDataCanvas;
  let bridge: CanvasBridge;

  beforeEach(() => {
    canvas = new FakeDataCanvas();
    bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
  });

  it('carves a distinct canvas per session in the same tenant', async () => {
    const [ctxA, ctxB] = createSharedTenantContextsWithSessions('alice', ['sess-A', 'sess-B']) as [
      Context,
      Context,
    ];
    const a = await bridge.getInstance(ctxA);
    const b = await bridge.getInstance(ctxB);
    expect(a.canvasId).not.toBe(b.canvasId);
  });

  it('shares one canvas across requests in the same session', async () => {
    const [ctx1, ctx2] = createSharedTenantContextsWithSessions('alice', ['sess-A', 'sess-A']) as [
      Context,
      Context,
    ];
    const first = await bridge.getInstance(ctx1);
    const second = await bridge.getInstance(ctx2);
    expect(second.canvasId).toBe(first.canvasId);
    expect(second.isNew).toBe(false);
  });

  it('hides session A’s dataframe from session B', async () => {
    const [ctxA, ctxB] = createSharedTenantContextsWithSessions('alice', ['sess-A', 'sess-B']) as [
      Context,
      Context,
    ];
    const handle = await bridge.registerDataframe(ctxA, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: { studies: ['422'] },
      rows: [{ observationDbId: 'o1' }],
    });
    const tablesB = await bridge.describe(ctxB, { tableName: handle.tableName });
    expect(tablesB).toEqual([]);
  });

  it('falls back to the shared default canvas when sessionId is undefined (stdio path)', async () => {
    const [ctx1, ctx2] = createSharedTenantContextsWithSessions('alice', [
      undefined,
      undefined,
    ]) as [Context, Context];
    const first = await bridge.getInstance(ctx1);
    const second = await bridge.getInstance(ctx2);
    expect(second.canvasId).toBe(first.canvasId);
  });

  it('shares one canvas across distinct sessions when isolation is disabled', async () => {
    const sharedBridge = new CanvasBridge(asCanvas(canvas), {
      ...baseConfig,
      sessionIsolation: false,
    });
    const [ctxA, ctxB] = createSharedTenantContextsWithSessions('alice', ['sess-A', 'sess-B']) as [
      Context,
      Context,
    ];
    const a = await sharedBridge.getInstance(ctxA);
    const b = await sharedBridge.getInstance(ctxB);
    expect(a.canvasId).toBe(b.canvasId);
  });
});

describe('CanvasBridge.registerDataframe', () => {
  let canvas: FakeDataCanvas;
  let bridge: CanvasBridge;

  beforeEach(() => {
    canvas = new FakeDataCanvas();
    bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
  });

  it('materializes rows under df_<uuid> and persists provenance', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const rows = [
      { observationDbId: 'o1', value: '12.3' },
      { observationDbId: 'o2', value: '14.1' },
    ];

    const result = await bridge.registerDataframe(ctx, {
      source: 'find_observations',
      baseUrl: 'https://brapi.example.org/brapi/v2',
      query: { studies: ['422'] },
      rows,
    });
    expect(result.tableName.startsWith('df_')).toBe(true);
    expect(result.rowCount).toBe(2);
    expect(result.columns).toEqual(['observationDbId', 'value']);

    // expiresAt - createdAt must equal datasetTtlSeconds (24h by default) —
    // pins the README's "24h TTL caps blast radius" claim against drift.
    const elapsedSeconds = (Date.parse(result.expiresAt) - Date.parse(result.createdAt)) / 1000;
    expect(elapsedSeconds).toBe(baseConfig.datasetTtlSeconds);

    const stored = await ctx.state.get(`brapi/canvas/tablemeta/${result.tableName}`);
    expect(stored).toMatchObject({
      source: 'find_observations',
      baseUrl: 'https://brapi.example.org/brapi/v2',
      query: { studies: ['422'] },
    });
  });

  it('rejects a zero-row set the way DuckDB does — an empty row set has no columns to create', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    await expect(
      bridge.registerDataframe(ctx, {
        source: 'find_locations',
        baseUrl: 'https://b/v2',
        query: {},
        rows: [],
      }),
    ).rejects.toThrow('Table schema must contain at least one column.');
    const instance = await bridge.getInstance(ctx);
    expect(await instance.describe()).toEqual([]);
  });

  it('propagates truncated + maxRows when the spillover hit a cap', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const result = await bridge.registerDataframe(ctx, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ a: 1 }],
      truncated: true,
      maxRows: 50_000,
    });
    expect(result.truncated).toBe(true);
    expect(result.maxRows).toBe(50_000);
  });

  it('sanitizes reserved-word and digit-leading column keys, surfacing a legend', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const result = await bridge.registerDataframe(ctx, {
      source: 'find_variants',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [
        { variantDbId: 'v1', start: 100, end: 200, '12345': 'x' },
        { variantDbId: 'v2', start: 300, end: 400, '12345': 'y' },
      ],
    });
    // `end` is a reserved SQL keyword → `end_`; `12345` is digit-leading → `v_12345`.
    expect(result.columns).toContain('end_');
    expect(result.columns).toContain('v_12345');
    expect(result.columns).not.toContain('end');
    expect(result.columns).not.toContain('12345');
    expect(result.columnLegend).toEqual({ end_: 'end', v_12345: '12345' });
  });

  it('omits the column legend when every key is already a safe identifier', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const result = await bridge.registerDataframe(ctx, {
      source: 'find_germplasm',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ germplasmDbId: 'g1', germplasmName: 'Acme' }],
    });
    expect(result.columnLegend).toBeUndefined();
    expect(result.columns).toEqual(['germplasmDbId', 'germplasmName']);
  });

  it('generates unique table names across calls', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const a = await bridge.registerDataframe(ctx, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ a: 1 }],
    });
    const b = await bridge.registerDataframe(ctx, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ a: 2 }],
    });
    expect(a.tableName).not.toBe(b.tableName);
  });

  it('uses the short df_XXXXX_XXXXX format (14 chars, alphanumeric)', async () => {
    const ctx = createMockContext({ tenantId: 't1' });
    const result = await bridge.registerDataframe(ctx, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ a: 1 }],
    });
    expect(result.tableName).toMatch(/^df_[A-Z0-9]{5}_[A-Z0-9]{5}$/);
  });
});

describe('CanvasBridge.query', () => {
  /** Record the options the bridge forwards to the canvas instance's `query`. */
  function captureForwardedOptions(canvas: FakeDataCanvas): Array<Record<string, unknown>> {
    const forwarded: Array<Record<string, unknown>> = [];
    const acquire = canvas.acquire.bind(canvas);
    vi.spyOn(canvas, 'acquire').mockImplementation(async (id, ctx) => {
      const instance = await acquire(id, ctx);
      const query = instance.query.bind(instance);
      (instance as { query: typeof instance.query }).query = async (sql, opts) => {
        forwarded.push({ ...opts });
        return await query(sql, opts);
      };
      return instance;
    });
    return forwarded;
  }

  it.each([
    ['no rowLimit', {}, { rowLimit: 100 }],
    ['a rowLimit above canvasMaxRows', { rowLimit: 10_000_000 }, { rowLimit: 100 }],
    ['a rowLimit under canvasMaxRows', { rowLimit: 40 }, { rowLimit: 40 }],
    ['a preview above the cap', { preview: 5_000 }, { preview: 100, rowLimit: 100 }],
    ['a preview above rowLimit', { preview: 800, rowLimit: 50 }, { preview: 50, rowLimit: 50 }],
    ['a preview under rowLimit', { preview: 20, rowLimit: 50 }, { preview: 20, rowLimit: 50 }],
  ])('forwards %s within the canvasMaxRows ceiling', async (_label, options, expected) => {
    const canvas = new FakeDataCanvas();
    const forwarded = captureForwardedOptions(canvas);
    const bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
    await bridge.query(createMockContext({ tenantId: 't1' }), 'SELECT 1', options);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toMatchObject(expected);
    if (!('preview' in expected)) expect(forwarded[0]).not.toHaveProperty('preview');
  });

  it('passes preview and registerAs through', async () => {
    const canvas = new FakeDataCanvas();
    const bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
    const ctx = createMockContext({ tenantId: 't1' });
    const result = await bridge.query(ctx, 'SELECT 1', {
      preview: 5,
      registerAs: 'my_table',
    });
    expect(result.tableName).toBe('my_table');
  });
});

describe('CanvasBridge.describe', () => {
  it('augments TableInfo for df_-prefixed tables with stored provenance', async () => {
    const canvas = new FakeDataCanvas();
    const bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
    const ctx = createMockContext({ tenantId: 't1' });
    await bridge.registerDataframe(ctx, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: { studies: ['422'] },
      rows: [{ value: 1 }],
    });

    const tables = await bridge.describe(ctx);
    expect(tables).toHaveLength(1);
    const [table] = tables;
    expect(table?.provenance?.source).toBe('find_observations');
  });

  it('omits provenance for user-derived tables (registerAs) without provenance', async () => {
    const canvas = new FakeDataCanvas();
    const bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
    const ctx = createMockContext({ tenantId: 't1' });
    await bridge.query(ctx, 'SELECT 1', { registerAs: 'derived' });

    const tables = await bridge.describe(ctx, { tableName: 'derived' });
    expect(tables).toHaveLength(1);
    expect(tables[0]?.provenance).toBeUndefined();
  });

  // Regression for #39: the framework's DuckDB provider rejects a describe-by-name
  // with an ambiguous `table_name` Binder error (it pushes an unqualified
  // predicate into an information_schema ⋈ duckdb_tables() join). The bridge must
  // never forward a tableName — it lists all tables and filters in JS. The fake
  // below mirrors the framework failure: describe-by-name throws.
  it('describes by name via list-all + JS filter, never forwarding tableName to the framework', async () => {
    const canvas = new FakeDataCanvas();
    const bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
    const ctx = createMockContext({ tenantId: 't1' });
    const target = await bridge.registerDataframe(ctx, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ observationDbId: 'o1' }],
    });
    await bridge.registerDataframe(ctx, {
      source: 'find_studies',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ studyDbId: 's1' }, { studyDbId: 's2' }],
    });

    const describeOpts: Array<{ tableName?: string } | undefined> = [];
    const realAcquire = canvas.acquire.bind(canvas);
    vi.spyOn(canvas, 'acquire').mockImplementation(async (id, c) => {
      const instance = await realAcquire(id, c);
      const wrapped = instance as unknown as {
        describe: (opts?: { tableName?: string }) => Promise<unknown[]>;
      };
      const realDescribe = wrapped.describe.bind(wrapped);
      wrapped.describe = async (opts) => {
        describeOpts.push(opts);
        if (opts?.tableName !== undefined) {
          throw new Error('Binder Error: Ambiguous reference to column name "table_name"');
        }
        return realDescribe(opts);
      };
      return instance;
    });

    const tables = await bridge.describe(ctx, { tableName: target.tableName });
    expect(tables).toHaveLength(1);
    expect(tables[0]?.name).toBe(target.tableName);
    expect(tables[0]?.rowCount).toBe(1);
    expect(tables[0]?.provenance?.source).toBe('find_observations');
    // The underlying framework describe was only ever called list-all (no name).
    expect(describeOpts.length).toBeGreaterThan(0);
    expect(describeOpts.every((o) => o?.tableName === undefined)).toBe(true);
  });
});

describe('CanvasBridge.drop', () => {
  it('drops a named table and returns true', async () => {
    const canvas = new FakeDataCanvas();
    const bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
    const ctx = createMockContext({ tenantId: 't1' });
    await bridge.registerTable(ctx, 'staging', [{ a: 1 }]);
    const dropped = await bridge.drop(ctx, 'staging');
    expect(dropped).toBe(true);
  });

  it('returns false for unknown tables', async () => {
    const canvas = new FakeDataCanvas();
    const bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
    const ctx = createMockContext({ tenantId: 't1' });
    // Force an instance to exist so describe doesn't error.
    await bridge.getInstance(ctx);
    const dropped = await bridge.drop(ctx, 'never_existed');
    expect(dropped).toBe(false);
  });

  it('clears provenance metadata when dropping a df_-prefixed table', async () => {
    const canvas = new FakeDataCanvas();
    const bridge = new CanvasBridge(asCanvas(canvas), baseConfig);
    const ctx = createMockContext({ tenantId: 't1' });
    const handle = await bridge.registerDataframe(ctx, {
      source: 'find_observations',
      baseUrl: 'https://b/v2',
      query: {},
      rows: [{ a: 1 }],
    });

    const dropped = await bridge.drop(ctx, handle.tableName);
    expect(dropped).toBe(true);
    const stored = await ctx.state.get(`brapi/canvas/tablemeta/${handle.tableName}`);
    expect(stored).toBeNull();
  });
});
