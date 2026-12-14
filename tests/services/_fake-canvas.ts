/**
 * @fileoverview Lightweight fakes for `DataCanvas` and `CanvasInstance`.
 * Drives bridge tests without pulling in DuckDB. Mirrors the framework
 * surface enough for the bridge's call paths — register/drop/describe/query
 * are covered; export honors path targets by writing a small JSON marker
 * file (enough for the export tool to verify the path round-trip without
 * actually shelling out to DuckDB COPY).
 *
 * @module tests/services/_fake-canvas
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import type {
  CanvasInstance,
  ExportResult,
  ExportTarget,
  QueryResult,
  RegisterRows,
  RegisterTableResult,
  TableInfo,
} from '@cyanheads/mcp-ts-core/canvas';
import { conflict, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';

interface FakeTable {
  columns: string[];
  rows: Record<string, unknown>[];
}

/** Internal state for a single fake canvas. */
interface FakeCanvasState {
  canvasId: string;
  expiresAt: string;
  exportRoot?: string;
  tables: Map<string, FakeTable>;
  tenantId: string;
}

/**
 * Structural fake for `DataCanvas`. Tracks canvases by canvasId, returns
 * NotFound for unknown ids, supports registerTable/drop/describe/clear.
 * `query` is a minimal pass-through — registerAs lands a derived table so
 * follow-up describe() finds it.
 *
 * Pass `fake as unknown as DataCanvas` when constructing a `CanvasBridge` —
 * the framework class has private fields we don't replicate.
 */
export class FakeDataCanvas {
  readonly canvases = new Map<string, FakeCanvasState>();
  /** Sandbox root that path-target exports resolve against. */
  exportRoot: string | undefined;
  private idCounter = 0;

  constructor(opts: { exportRoot?: string } = {}) {
    if (opts.exportRoot !== undefined) this.exportRoot = opts.exportRoot;
  }

  async acquire(
    maybeId: string | undefined,
    ctx: Pick<Context, 'tenantId'>,
  ): Promise<CanvasInstance> {
    const tenantId = ctx.tenantId ?? 'default';
    if (maybeId !== undefined) {
      const existing = this.canvases.get(maybeId);
      if (!existing || existing.tenantId !== tenantId) {
        throw notFound(`Canvas ${maybeId} not found.`, { reason: 'canvas_not_found' });
      }
      existing.expiresAt = futureIso(24);
      return makeInstance(existing, /* isNew */ false, this.exportRoot);
    }
    this.idCounter += 1;
    const canvasId = `fake_${this.idCounter.toString(36).padStart(6, '0')}`;
    const state: FakeCanvasState = {
      canvasId,
      tenantId,
      expiresAt: futureIso(24),
      tables: new Map(),
    };
    this.canvases.set(canvasId, state);
    return makeInstance(state, /* isNew */ true, this.exportRoot);
  }

  async acquireShared(ctx: Context, options: { stateKey: string }): Promise<CanvasInstance> {
    ctx.signal.throwIfAborted();
    const cached = await ctx.state.get<string>(options.stateKey);
    if (cached && this.canvases.get(cached)?.tenantId === ctx.tenantId) {
      return await this.acquire(cached, ctx);
    }
    const instance = await this.acquire(undefined, ctx);
    try {
      await ctx.state.set(options.stateKey, instance.canvasId);
    } catch (error) {
      await this.drop(instance.canvasId);
      throw error;
    }
    return instance;
  }

  async drop(canvasId: string): Promise<boolean> {
    return this.canvases.delete(canvasId);
  }

  countForTenant(ctx: Pick<Context, 'tenantId'>): number {
    const tenantId = ctx.tenantId ?? 'default';
    let count = 0;
    for (const state of this.canvases.values()) if (state.tenantId === tenantId) count++;
    return count;
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  async shutdown(): Promise<void> {
    this.canvases.clear();
  }
}

function makeInstance(
  state: FakeCanvasState,
  isNew: boolean,
  exportRoot: string | undefined,
): CanvasInstance {
  return {
    canvasId: state.canvasId,
    tenantId: state.tenantId,
    expiresAt: state.expiresAt,
    isNew,

    async registerTable(
      name: string,
      rows: RegisterRows,
      options?: { schema?: readonly { name: string }[] },
    ): Promise<RegisterTableResult> {
      const materialized = await materialize(rows);
      if (state.tables.has(name)) {
        throw conflict(`Table ${name} already exists.`, { reason: 'table_conflict' });
      }
      const columns = options?.schema
        ? options.schema.map((col) => col.name)
        : Object.keys(materialized[0] ?? {});
      // DuckDB builds `CREATE TABLE` from the schema and rejects one with no
      // columns — an empty row set (or an empty explicit schema) fails there.
      if (columns.length === 0) {
        throw validationError('Table schema must contain at least one column.', {
          tableName: name,
        });
      }
      state.tables.set(name, { columns, rows: materialized });
      return { tableName: name, rowCount: materialized.length, columns };
    },

    async query(
      _sql: string,
      opts?: { registerAs?: string; preview?: number },
    ): Promise<QueryResult> {
      // Minimal stub — return empty rows by default; if registerAs is set,
      // create an empty derived table so describe() has something to find.
      const rows: Record<string, unknown>[] = [];
      if (opts?.registerAs && !state.tables.has(opts.registerAs)) {
        state.tables.set(opts.registerAs, { columns: [], rows: [] });
      }
      const result: QueryResult = { rows, rowCount: 0, columns: [] };
      if (opts?.registerAs) result.tableName = opts.registerAs;
      return result;
    },

    async export(tableName: string, target: ExportTarget): Promise<ExportResult> {
      const table = state.tables.get(tableName);
      if (!table) {
        throw notFound(`Canvas does not contain a table named "${tableName}".`, {
          reason: 'table_not_found',
          tableName,
        });
      }
      if ('path' in target) {
        if (exportRoot === undefined) {
          throw notFound('Fake canvas has no exportRoot configured.', {
            reason: 'export_root_unset',
          });
        }
        if (isAbsolute(target.path) || target.path.includes('..')) {
          throw notFound('Path outside sandbox.', { reason: 'export_path_escapes' });
        }
        const root = resolve(exportRoot);
        await mkdir(root, { recursive: true });
        const absolute = resolve(root, target.path);
        const payload = JSON.stringify({
          format: target.format,
          rows: table.rows,
        });
        await writeFile(absolute, payload, 'utf8');
        return {
          format: target.format,
          path: absolute,
          rowCount: table.rows.length,
          sizeBytes: Buffer.byteLength(payload, 'utf8'),
        };
      }
      return { format: target.format, rowCount: table.rows.length, sizeBytes: 0 };
    },

    async describe(opts?: { tableName?: string }): Promise<TableInfo[]> {
      const out: TableInfo[] = [];
      for (const [name, table] of state.tables) {
        if (opts?.tableName && opts.tableName !== name) continue;
        out.push({
          kind: 'table',
          name,
          rowCount: table.rows.length,
          columns: table.columns.map((c) => ({ name: c, type: 'VARCHAR' })),
        });
      }
      return out;
    },

    async drop(name: string): Promise<boolean> {
      return state.tables.delete(name);
    },

    async clear(): Promise<number> {
      const count = state.tables.size;
      state.tables.clear();
      return count;
    },
  } as unknown as CanvasInstance;
}

async function materialize(rows: RegisterRows): Promise<Record<string, unknown>[]> {
  if (Array.isArray(rows)) return rows as Record<string, unknown>[];
  const out: Record<string, unknown>[] = [];
  for await (const row of rows as AsyncIterable<Record<string, unknown>>) out.push(row);
  return out;
}

function futureIso(hours: number): string {
  return new Date(Date.now() + hours * 3_600_000).toISOString();
}
