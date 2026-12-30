/**
 * @fileoverview CanvasBridge — server-side adapter over the framework's
 * `DataCanvas` primitive. Owns three concerns the framework leaves to the
 * consumer: (1) default canvas resolution (per-session under
 * `BRAPI_SESSION_ISOLATION=true` with a present `ctx.sessionId`, per-tenant
 * otherwise; the agent never passes `canvas_id`, the bridge caches and reuses
 * it via `ctx.state`), (2) generating SQL-safe `df_<uuid>` table names for
 * spilled find_* results, and (3) tracking originating-source provenance so
 * `brapi_dataframe_describe` can surface it.
 *
 * Canvas is mandatory — `core.canvas` must be configured (DuckDB) for the
 * server to start. There is no on/off toggle; spillover always lands on the
 * canvas.
 *
 * @module services/canvas-bridge/canvas-bridge
 */

import { lstatSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  assertNoSystemCatalogs,
  type CanvasInstance,
  type ColumnSchema,
  type DataCanvas,
  type ExportResult,
  type ExportTarget,
  inferSchemaFromRows,
  type QueryResult,
  type RegisterTableResult,
  type TableInfo,
} from '@cyanheads/mcp-ts-core/canvas';
import { idGenerator } from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import { sanitizeRowColumns } from '@/mcp-server/tools/shared/canvas-columns.js';
import type { CanvasTableMeta, DescribedTable } from './types.js';

/**
 * State keys holding the default canvasId (opaque 10-char token).
 *
 * `DEFAULT_CANVAS_KEY` keys the per-tenant default canvas — the
 * tenant-shared workspace; used for stdio, stateless HTTP without opt-in,
 * and any deployment where `BRAPI_SESSION_ISOLATION=false`.
 *
 * `SESSION_CANVAS_PREFIX` keys per-session canvases when isolation is on
 * and `ctx.sessionId` is present. Each session gets its own canvas and
 * therefore its own `df_<uuid>` namespace, so concurrent HTTP callers
 * under `MCP_AUTH_MODE=none` don't see each other's spilled rows.
 */
const DEFAULT_CANVAS_KEY = 'brapi/canvas/default';
const SESSION_CANVAS_PREFIX = 'brapi/canvas/sess/';

/** Prefix for per-table provenance entries — keyed by canvas table name. */
const TABLE_META_PREFIX = 'brapi/canvas/tablemeta/';

/** Scoped to one canvas lifetime. Legacy path-only entries cannot establish ownership. */
const ExportReceipt = z.object({ path: z.string(), stamp: z.string() });

/** The provider replaces its target by atomic rename. A later export has its own inode. */
function fileStamp(path: string): string | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || !info.ino || !info.ctimeNs || !info.mtimeNs) return;
  return `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`;
}

/** Auto-registered dataframe-table prefix. Anything else is user-derived (registerAs). */
const DATAFRAME_TABLE_PREFIX = 'df_';

/** Input to {@link CanvasBridge.registerDataframe}. */
export interface RegisterDataframeInput {
  /** Originating BrAPI baseUrl. */
  baseUrl: string;
  /** SQL types fixed by the producer even when a column contains only nulls or integers. */
  columnTypes?: ReadonlyMap<string, ColumnSchema['type']>;
  /** Known columns to register when this result has no rows to infer from. */
  emptySchema?: ColumnSchema[];
  /** Cap that fired before the upstream was exhausted. Omit when no cap fired. */
  maxRows?: number;
  /** Original filter map / query — provenance for reproducibility. */
  query: unknown;
  /** Row payload to materialize. */
  rows: Record<string, unknown>[];
  /** Originating tool (e.g. `find_observations`). */
  source: string;
  /** True when the producer hit a row/page cap before exhausting upstream. */
  truncated?: boolean;
}

/** Result of {@link CanvasBridge.registerDataframe} — the dataframe handle. */
export interface RegisterDataframeResult {
  /**
   * Maps each sanitized column name back to its original upstream key, for
   * columns renamed to clear the SQL-safe-identifier gate (e.g. `end` → `end_`).
   * Present only when at least one column was renamed.
   */
  columnLegend?: Record<string, string>;
  columns: string[];
  createdAt: string;
  expiresAt: string;
  maxRows?: number;
  rowCount: number;
  tableName: string;
  truncated?: boolean;
}

/**
 * Bridge for `core.canvas` that adds default-canvas semantics — session-scoped
 * under `BRAPI_SESSION_ISOLATION=true` with a present `ctx.sessionId`,
 * tenant-scoped otherwise.
 */
export class CanvasBridge {
  constructor(
    private readonly canvas: DataCanvas,
    private readonly serverConfig: ServerConfig,
  ) {}

  /**
   * Acquire the default canvas for the current request. The framework shares
   * creation and stale-pointer recovery across requests using the same
   * tenant and state key.
   *
   * Scope follows `BRAPI_SESSION_ISOLATION`: when true (default) and
   * `ctx.sessionId` is present, the canvas is session-scoped — the cache key
   * folds the session ID in, so concurrent HTTP sessions in the same tenant
   * end up on distinct canvases. When isolation is disabled or no session ID
   * is available (stdio, stateless HTTP without opt-in), falls back to the
   * tenant-shared canvas.
   */
  async getInstance(ctx: Context): Promise<CanvasInstance> {
    return await this.canvas.acquireShared(ctx, { stateKey: this.defaultCanvasKey(ctx) });
  }

  /**
   * Resolve the cache key for the default-canvas pointer. Session-scoped when
   * `BRAPI_SESSION_ISOLATION=true` and `ctx.sessionId` is present; per-tenant
   * otherwise. See `getInstance` for the full scoping rules.
   */
  private defaultCanvasKey(ctx: Context): string {
    return this.isSessionScoped(ctx)
      ? `${SESSION_CANVAS_PREFIX}${ctx.sessionId}`
      : DEFAULT_CANVAS_KEY;
  }

  /**
   * True when this request resolves a canvas private to its MCP session —
   * `BRAPI_SESSION_ISOLATION=true` and a `ctx.sessionId` present. Every
   * dataframe on that canvas was registered within the same session, so
   * listing it exposes no other caller's tables.
   */
  isSessionScoped(ctx: Context): boolean {
    return this.serverConfig.sessionIsolation && Boolean(ctx.sessionId);
  }

  /**
   * Materialize a spilled `find_*` result as a canvas dataframe. Generates a
   * `df_<uuid>` table name, registers the rows with an all-nullable schema,
   * persists provenance metadata in `ctx.state`, and returns the full
   * dataframe handle.
   */
  async registerDataframe(
    ctx: Context,
    input: RegisterDataframeInput,
  ): Promise<RegisterDataframeResult> {
    const tableName = generateDataframeName();
    const ttl = this.serverConfig.datasetTtlSeconds;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttl * 1000);
    const createdAt = now.toISOString();
    const expiresAtIso = expiresAt.toISOString();

    const instance = await this.getInstance(ctx);
    // Sanitize raw upstream column keys to SQL-safe identifiers before
    // registration — a reserved word (`end` on /variants) or digit-leading key
    // would otherwise be rejected by the framework's assertValidIdentifier gate.
    // `columnLegend` records any rename so callers can map safe → original.
    const { rows: safeRows, legend: columnLegend } = sanitizeRowColumns(input.rows);
    // Infer over every row so columns first seen beyond the sniff window survive.
    const schema =
      safeRows.length === 0 ? (input.emptySchema ?? []) : inferSchemaFromRows(safeRows);
    if (input.columnTypes) {
      for (const column of schema) {
        const type = input.columnTypes.get(column.name);
        if (type) column.type = type;
      }
    }
    const registered = await instance.registerTable(tableName, safeRows, {
      schema,
      signal: ctx.signal,
    });

    const tableMeta: CanvasTableMeta = {
      source: input.source,
      baseUrl: input.baseUrl,
      query: input.query,
      createdAt,
      expiresAt: expiresAtIso,
    };
    await ctx.state.set(tableMetaKey(tableName), tableMeta, { ttl });
    ctx.log.debug('Canvas dataframe registered', {
      tableName,
      rowCount: registered.rowCount,
      source: input.source,
    });

    const result: RegisterDataframeResult = {
      tableName,
      rowCount: registered.rowCount,
      columns: registered.columns,
      createdAt,
      expiresAt: expiresAtIso,
    };
    if (input.truncated) result.truncated = true;
    if (typeof input.maxRows === 'number') result.maxRows = input.maxRows;
    if (Object.keys(columnLegend).length > 0) result.columnLegend = columnLegend;
    return result;
  }

  /**
   * Run a SQL query against the default canvas (see `getInstance` for the
   * session-vs-tenant scoping rules). Caps `rowLimit` to
   * `BRAPI_CANVAS_MAX_ROWS` so a missing/excessive caller value can't bypass
   * the response-size budget, and caps `preview` to that effective `rowLimit`
   * so a larger preview serves up to the ceiling — the framework canvas
   * rejects a preview above the row limit outright. Cancellation flows through
   * `ctx.signal`; the timeout wraps the AbortSignal with a wall-clock cap.
   *
   * Pre-gate: rejects SQL that reaches into DuckDB's system catalogs
   * (`information_schema`, `pg_catalog`, `sqlite_master`, `duckdb_*` metadata
   * functions). Under shared-tenant deployments the canvas hosts every
   * caller's dataframes; without this gate, `SELECT * FROM information_schema.tables`
   * leaks the full df_<uuid> namespace and bypasses brapi_dataframe_describe's
   * possession-required policy.
   */
  async query(
    ctx: Context,
    sql: string,
    options: { preview?: number; registerAs?: string; rowLimit?: number } = {},
  ): Promise<QueryResult> {
    assertNoSystemCatalogs(sql);
    const instance = await this.getInstance(ctx);
    const rowLimit = this.queryRowLimit(options.rowLimit);
    const queryOpts: {
      preview?: number;
      registerAs?: string;
      rowLimit: number;
      signal: AbortSignal;
    } = {
      rowLimit,
      signal: composeSignal(ctx.signal, this.serverConfig.canvasQueryTimeoutMs),
    };
    if (options.preview !== undefined) queryOpts.preview = Math.min(options.preview, rowLimit);
    if (options.registerAs !== undefined) queryOpts.registerAs = options.registerAs;
    return await instance.query(sql, queryOpts);
  }

  /** Effective response row ceiling, shared with the query tool's disclosure. */
  queryRowLimit(requested?: number): number {
    return Math.min(requested ?? this.serverConfig.canvasMaxRows, this.serverConfig.canvasMaxRows);
  }

  /**
   * Register an explicitly-named table (used by the rare consumer that wants
   * to push rows directly without going through the spillover path).
   */
  async registerTable(
    ctx: Context,
    name: string,
    rows: Record<string, unknown>[],
  ): Promise<RegisterTableResult> {
    const instance = await this.getInstance(ctx);
    return await instance.registerTable(name, rows);
  }

  /** Drop a single canvas table by name. Returns true when found and removed. */
  async drop(ctx: Context, name: string): Promise<boolean> {
    const instance = await this.getInstance(ctx);
    const dropped = await instance.drop(name);
    if (dropped) {
      await ctx.state.delete(tableMetaKey(name));
      await this.unlinkTrackedExports(ctx, exportPathsKey(instance.canvasId, name));
    }
    return dropped;
  }

  /** Pair direct and projected exports with the source table, never the temporary projection. */
  async export(
    ctx: Context,
    tableName: string,
    target: ExportTarget,
    sourceName: string,
  ): Promise<ExportResult> {
    const instance = await this.getInstance(ctx);
    const result = await instance.export(tableName, target, { signal: ctx.signal });
    const path = result.path;
    if (!path) return result;
    let stamp: string | undefined;
    try {
      stamp = fileStamp(path);
    } catch {
      ctx.log.debug('Export identity unavailable. Explicit drop will leave the file in place.');
      return result;
    }
    if (!stamp) return result;
    const key = exportPathsKey(instance.canvasId, sourceName);
    const meta = await ctx.state.get<CanvasTableMeta>(tableMetaKey(sourceName));
    const remainingTtlSeconds = meta
      ? Math.max(1, Math.floor((Date.parse(meta.expiresAt) - Date.now()) / 1000))
      : this.serverConfig.datasetTtlSeconds;
    const existing = await ctx.state.get<unknown>(key);
    const entries = ExportReceipt.array().safeParse(existing);
    const receipts = entries.success ? entries.data.filter((entry) => entry.path !== path) : [];
    receipts.push({ path, stamp });
    await ctx.state.set(key, receipts, { ttl: remainingTtlSeconds });
    return result;
  }

  private async unlinkTrackedExports(ctx: Context, key: string): Promise<void> {
    const root = this.serverConfig.exportDir;
    if (!root) return;
    const entries = ExportReceipt.array().safeParse(await ctx.state.get<unknown>(key));
    if (!entries.success) return;
    for (const { path, stamp } of entries.data) {
      if (dirname(path) !== resolve(root)) continue;
      try {
        // Keep the identity check and unlink in one turn so another call can't interleave.
        if (fileStamp(path) === stamp) unlinkSync(path);
      } catch {
        ctx.log.debug('Could not verify or remove a paired export.');
      }
    }
    await ctx.state.delete(key);
  }

  /**
   * Describe one or all canvas tables, augmenting the framework's `TableInfo`
   * with originating-source provenance for auto-registered tables.
   */
  async describe(ctx: Context, options: { tableName?: string } = {}): Promise<DescribedTable[]> {
    const instance = await this.getInstance(ctx);
    // Always list every table and narrow by name in JS rather than forwarding a
    // `tableName` to the framework's describe-by-name path. That path pushes an
    // unqualified `table_name` predicate into a catalog query that LEFT JOINs
    // `information_schema.tables` with `duckdb_tables()` — both expose
    // `table_name`, so DuckDB rejects it as ambiguous. Forwarding a name breaks
    // every describe-by-name AND every dataframe_query (its internal type-probe
    // describes the freshly-registered result by name, so even `SELECT 1`
    // fails). The list-all query filters on the unambiguous `table_schema`
    // alone, so it stays safe; we select the requested table here. Bounded by
    // the per-session dataframe count. Tracked upstream for a root-cause fix in
    // the mcp-ts-core DuckDB provider.
    const tables = await instance.describe({ signal: ctx.signal });
    const selected =
      options.tableName === undefined ? tables : tables.filter((t) => t.name === options.tableName);
    return Promise.all(selected.map((t) => this.augmentTableInfo(ctx, t)));
  }

  private async augmentTableInfo(ctx: Context, table: TableInfo): Promise<DescribedTable> {
    const out: DescribedTable = {
      name: table.name,
      rowCount: table.rowCount,
      columns: table.columns.map((c) => ({
        name: c.name,
        type: c.type,
        ...(c.nullable !== undefined ? { nullable: c.nullable } : {}),
      })),
    };
    if (table.approxSizeBytes !== undefined) out.approxSizeBytes = table.approxSizeBytes;
    if (table.name.startsWith(DATAFRAME_TABLE_PREFIX)) {
      const meta = await ctx.state.get<CanvasTableMeta>(tableMetaKey(table.name));
      if (meta) out.provenance = meta;
    }
    return out;
  }
}

/**
 * Generate a fresh canvas-safe dataframe name in the form
 * `df_XXXXX_XXXXX` — 10 random chars from `A–Z 0–9`, split into two 5-char
 * groups by `_` for readability. Keyspace is ~3.7×10^15 (36^10), unguessable
 * for the (tenant, session)-bucketed capability-token model and short enough
 * that the name renders cleanly in inline tool output.
 */
function generateDataframeName(): string {
  const left = idGenerator.generateRandomString(5);
  const right = idGenerator.generateRandomString(5);
  return `${DATAFRAME_TABLE_PREFIX}${left}_${right}`;
}

function tableMetaKey(tableName: string): string {
  return `${TABLE_META_PREFIX}${tableName}`;
}

function exportPathsKey(canvasId: string, tableName: string): string {
  return `brapi/canvas/exports/${canvasId}/${tableName}`;
}

/**
 * Compose the caller's AbortSignal with a wall-clock timeout. Returns the
 * caller's signal directly when no timeout is configured or the parent is
 * already aborted (no point wrapping a dead signal — and doing so would leak
 * the timer until it fires, since the cleanup listener can't fire on an
 * already-aborted signal). Mirrors the manual-AbortController pattern from
 * the framework's `fetchWithTimeout` — `AbortSignal.timeout()` is avoided
 * because it can fail in Bun stdio due to realm mismatch.
 */
function composeSignal(parent: AbortSignal, timeoutMs: number): AbortSignal {
  if (timeoutMs <= 0 || parent.aborted) return parent;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Dataframe query timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  // Forward parent abort; `signal: controller.signal` auto-removes this
  // listener if the controller aborts first (timer fire), so it can't fire
  // a second time when the parent later aborts.
  parent.addEventListener('abort', () => controller.abort(parent.reason), {
    once: true,
    signal: controller.signal,
  });
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return controller.signal;
}

let _bridge: CanvasBridge | undefined;

/**
 * Initialize the singleton bridge. The framework canvas is mandatory — the
 * caller is responsible for ensuring `core.canvas` is defined before this
 * runs (`createApp` setup hook should fail closed when it isn't).
 */
export function initCanvasBridge(canvas: DataCanvas, serverConfig: ServerConfig): CanvasBridge {
  _bridge = new CanvasBridge(canvas, serverConfig);
  return _bridge;
}

export function getCanvasBridge(): CanvasBridge {
  if (!_bridge) {
    throw new Error('CanvasBridge not initialized — call initCanvasBridge() in setup()');
  }
  return _bridge;
}

/** Test-only — clear the singleton between suites. */
export function resetCanvasBridge(): void {
  _bridge = undefined;
}
