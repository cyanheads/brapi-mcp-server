/**
 * @fileoverview Shared building blocks for `find_*` tools — Zod fragments for
 * common inputs (alias, loadLimit, extraFilters), utilities to merge named
 * filters with the passthrough map, a generic distribution aggregator, and
 * the spillover handler that turns a "too many rows" result into a canvas
 * dataframe handle.
 *
 * @module mcp-server/tools/shared/find-helpers
 */

import { type Context, type HandlerContext, z } from '@cyanheads/mcp-ts-core';
import { config as frameworkConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  requestCancelled,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { DEFAULT_OUTLINE_BUDGET_BYTES } from '@cyanheads/mcp-ts-core/utils';
import { type ResolvedConnectInput, resolveConfiguredAlias } from '@/config/alias-credentials.js';
import type { ServerConfig } from '@/config/server-config.js';
import { getServerConfig, isDataframeExportRegistered } from '@/config/server-config.js';
import {
  type BrapiClient,
  type BrapiEnvelope,
  type BrapiPagination,
  type BrapiRequestOptions,
  CALL_DEADLINE_MS,
  CALL_DEADLINE_REASON,
  callDeadlineAt,
  isPrivateAddressBlocked,
  type ResolvedAuth,
} from '@/services/brapi-client/index.js';
import { reportedErrors } from '@/services/brapi-client/status-message.js';
import type { BrapiDialect, DialectAdaptation } from '@/services/brapi-dialect/index.js';
import type {
  CanvasBridge,
  RegisterDataframeInput,
  RegisterDataframeResult,
} from '@/services/canvas-bridge/index.js';
import {
  type CapabilityLookupOptions,
  getCapabilityRegistry,
} from '@/services/capability-registry/index.js';
import { supportsMethod } from '@/services/capability-registry/supports-method.js';
import type { CapabilityProfile } from '@/services/capability-registry/types.js';
import type { RegisteredServer } from '@/services/server-registry/index.js';
import { DEFAULT_ALIAS, getServerRegistry } from '@/services/server-registry/index.js';
import { code, prose } from './markdown-literals.js';
import { PageWalk, paginationBound } from './pagination.js';

/** True when the thrown value is an upstream 404 surfaced by the BrAPI client. */
export function isUpstreamNotFound(err: unknown): boolean {
  return err instanceof McpError && err.code === JsonRpcErrorCode.NotFound;
}

/**
 * Resolve the BrAPI connection for an alias in the caller's scope. An alias
 * with no registration there but a server URL configured for it — a
 * `BRAPI_<ALIAS>_BASE_URL` (`BRAPI_DEFAULT_BASE_URL` for `default`) or an
 * enabled builtin — is registered on first use, as an argument-free
 * `brapi_connect` would register it. Any other alias throws the calling
 * tool's `'unknown_alias'` contract so the framework fills
 * `data.recovery.hint` from its `errors[]` entry.
 *
 * Every caller MUST declare an `errors[]` entry whose `reason` is
 * `'unknown_alias'`; the type signature enforces this at compile time. A
 * first-use registration can also fail `alias_base_url_invalid`,
 * `alias_base_url_unset`, `alias_login_invalid`, `private_address_blocked`, `auth_token_exchange_failed`,
 * `auth_no_access_token`, `capability_discovery_unavailable`,
 * `upstream_unauthorized`, or `upstream_forbidden` (the last three also on a
 * later call whose cached capability profile expired), which each caller
 * declares too. A token exchange that stalls fails as a `Timeout`.
 */
export async function requireRegisteredConnection(
  ctx: HandlerContext<'unknown_alias'>,
  alias: string | undefined,
): Promise<RegisteredServer> {
  const resolved = alias ?? DEFAULT_ALIAS;
  const registry = getServerRegistry();
  const connection = await registry.getOptional(ctx, resolved);
  if (connection) return connection;
  const configured = resolveConfiguredAlias(resolved);
  if (!configured) {
    throw ctx.fail(
      'unknown_alias',
      `No BrAPI connection is registered under alias '${resolved}', and the server has no base URL configured for it. Call brapi_connect with this alias and a baseUrl first.`,
      { alias: resolved },
    );
  }
  return await registry.registerOnce(ctx, resolved, () =>
    registerConfiguredAlias(ctx, resolved, configured),
  );
}

/**
 * Register a server-configured alias the way an argument-free `brapi_connect`
 * does — token exchange, capability profile, then save, so a failure persists
 * nothing — except that a cached profile is reused. A registration that
 * landed under the alias meanwhile (an explicit `brapi_connect`) is kept.
 */
async function registerConfiguredAlias(
  ctx: Context,
  alias: string,
  configured: ResolvedConnectInput,
): Promise<RegisteredServer> {
  const registry = getServerRegistry();
  const connection = await registry.resolve(ctx, { alias, ...configured });
  const lookup: CapabilityLookupOptions = {};
  if (connection.resolvedAuth) lookup.auth = connection.resolvedAuth;
  await getCapabilityRegistry().profile(connection.baseUrl, ctx, lookup);
  const registered = await registry.getOptional(ctx, alias);
  if (registered) return registered;
  await registry.save(ctx, connection);
  logConnectionRegistered(ctx, connection, { firstUse: true });
  return connection;
}

/**
 * True when the server is running over HTTP without per-client auth, in which
 * case `ctx.state` collapses every caller into the shared `default` tenant —
 * including the bearer token resolved by SGN/OAuth at connection time.
 */
function isSharedTenantHttp(): boolean {
  return frameworkConfig.mcpTransportType === 'http' && frameworkConfig.mcpAuthMode === 'none';
}

/**
 * Log a saved connection, plus a notice when the upstream credentials it
 * carries persist in the tenant namespace every HTTP client shares.
 */
export function logConnectionRegistered(
  ctx: Context,
  connection: RegisteredServer,
  details: { firstUse?: boolean } = {},
): void {
  ctx.log.info(
    details.firstUse ? 'BrAPI connection registered on first use' : 'BrAPI connection registered',
    {
      alias: connection.alias,
      baseUrl: connection.baseUrl,
      authMode: connection.authMode,
      authSource: 'env',
    },
  );
  if (isSharedTenantHttp() && connection.authMode !== 'none') {
    ctx.log.notice(
      'Connection credentials persisted under shared `default` tenant — set MCP_AUTH_MODE=jwt|oauth for per-client isolation.',
      {
        alias: connection.alias,
        baseUrl: connection.baseUrl,
        authMode: connection.authMode,
        mcpTransport: frameworkConfig.mcpTransportType,
        mcpAuthMode: frameworkConfig.mcpAuthMode,
      },
    );
  }
}

/** Upper cap on how many rows we'll pull for canvas dataframe spillover per call. */
export const MAX_SPILLOVER_ROWS = 50_000;

/** Hard cap on how many BrAPI pages we'll traverse when building a dataframe. */
export const MAX_SPILLOVER_PAGES = 50;

/**
 * Most upstream rows one spill walk can examine: the row cap, or the page cap
 * at the configured spill page size, whichever is lower. A client-side row
 * filter sees every upstream row only when the upstream total fits under it.
 */
export function spillWalkCeiling(): number {
  return Math.min(MAX_SPILLOVER_ROWS, getServerConfig().pageSize * MAX_SPILLOVER_PAGES);
}

/**
 * Wall-clock budget for one spill walk — every page, retry, and backoff after
 * the first page — inside the call deadline every upstream request shares
 * (`BRAPI_CALL_DEADLINE_MS`); the walk stops at whichever ends first. Leaves the
 * dataframe registration room under the MCP SDK client's 60 s default request
 * timeout; rows the budget cuts off leave the dataframe marked truncated.
 */
const SPILL_WALK_FRACTION = 0.8;
export const SPILL_WALK_DEADLINE_MS = CALL_DEADLINE_MS * SPILL_WALK_FRACTION;

/**
 * Byte budget for a find_* tool's inline `results[]`: the UTF-8 length of the
 * array's JSON and its escaped rendered row section, each measured separately.
 */
export const INLINE_RESULTS_BUDGET_BYTES = DEFAULT_OUTLINE_BUDGET_BYTES;

/** The bound that cut `results[]` short of the rows in memory. */
export type InlineBound = 'budget' | 'loadLimit';

export interface InlineSelection<T> {
  /** Absent when every row fit both bounds. */
  bound?: InlineBound;
  rows: T[];
}

/**
 * The leading rows that fit both `loadLimit` and {@link INLINE_RESULTS_BUDGET_BYTES},
 * whichever binds first. Keeps the first row even when it alone overruns the
 * budget, so a non-empty match never renders an empty `results[]`.
 */
export function selectInlineRows<T>(
  rows: readonly T[],
  loadLimit: number,
  render?: (rows: readonly T[]) => string,
): InlineSelection<T> {
  const limit = Math.min(rows.length, loadLimit);
  let bytes = 2; // the array's brackets
  let count = 0;
  for (; count < limit; count++) {
    const rowBytes = Buffer.byteLength(JSON.stringify(rows[count]), 'utf8') + (count > 0 ? 1 : 0); // + comma
    if (count > 0 && bytes + rowBytes > INLINE_RESULTS_BUDGET_BYTES) break;
    bytes += rowBytes;
  }
  if (render && count > 1) {
    let low = 1;
    let high = count;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (
        Buffer.byteLength(JSON.stringify(render(rows.slice(0, middle)))) <=
        INLINE_RESULTS_BUDGET_BYTES
      )
        low = middle;
      else high = middle - 1;
    }
    count = low;
  }
  const selection: InlineSelection<T> = { rows: rows.slice(0, count) };
  if (count < rows.length) selection.bound = count < limit ? 'budget' : 'loadLimit';
  return selection;
}

/**
 * Disclose a `results[]` that {@link maybeSpill} cut short: `truncated`,
 * `shown` (`results.length`), `cap` (the effective loadLimit, whichever bound
 * fired), and one notice naming the bound and the staged dataframe with the
 * tools that read it. A finder stages a dataframe exactly when a bound fires,
 * so this is the whole staging disclosure. The exception is a partial read
 * staged by `stagePartial`, whose notice is the calling tool's to write. Writes
 * nothing when no bound fired.
 * The notice shares its key with `ctx.enrich.notice` — last write wins.
 */
export function discloseInlineTrim(
  ctx: Context,
  spill: { dataframe?: DataframeHandle | undefined; inlineBound?: InlineBound; results: unknown[] },
  loadLimit: number,
  prefix?: string,
): void {
  if (!spill.inlineBound) return;
  const shown = spill.results.length;
  const notice = inlineTrimNotice(spill.inlineBound, shown, loadLimit, spill.dataframe);
  ctx.enrich.truncated({
    shown,
    cap: loadLimit,
    guidance: prefix ? `${prefix} ${notice}` : notice,
  });
}

/**
 * The notice for a `results[]` cut short by `bound`: which bound fired, then
 * the {@link stagedDataframeNotice} pointer to the dataframe holding the rest.
 * Shared by {@link discloseInlineTrim} and the one finder whose output already
 * owns the `truncated` key.
 */
export function inlineTrimNotice(
  bound: InlineBound,
  shown: number,
  loadLimit: number,
  dataframe: DataframeHandle | undefined,
  label: 'matched' | 'unranked' = 'matched',
): string {
  const fired =
    bound === 'budget'
      ? `the ${INLINE_RESULTS_BUDGET_BYTES.toLocaleString('en-US')}-byte inline budget bound before loadLimit (${loadLimit})`
      : `loadLimit (${loadLimit}) bound`;
  const staged = dataframe ? ` ${stagedDataframeNotice([dataframe])}` : '';
  return `results[] holds the first ${shown} ${label} row(s): ${fired}.${staged}`;
}

/**
 * The pointer every response that staged dataframes carries in its `notice`:
 * each table with its row count (and whether it is truncated), then
 * `brapi_dataframe_describe` and `brapi_dataframe_query` — plus
 * `brapi_dataframe_export` only where that tool is registered. `join` names how
 * two staged tables relate.
 */
export function stagedDataframeNotice(
  tables: readonly DataframeHandle[],
  options: { join?: string } = {},
): string {
  const named = tables.map(
    (t) =>
      `\`${t.tableName}\` (${t.rowCount} row${t.rowCount === 1 ? '' : 's'}${t.truncated ? ', truncated — warnings says why' : ''})`,
  );
  const one = named.length === 1;
  const list = one ? named[0] : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`;
  const [it, its] = one ? ['it', 'its'] : ['them', 'their'];
  const exportClause = isDataframeExportRegistered()
    ? `, or write ${it} to a file with brapi_dataframe_export`
    : '';
  const join = options.join ? ` — ${options.join}` : '';
  return `Staged dataframe${one ? '' : 's'} ${list}: list ${its} columns with brapi_dataframe_describe, then query ${it} with brapi_dataframe_query (SQL)${exportClause}${join}.`;
}

/**
 * Trailer render for a `warnings` enrichment field: the bullets under their own
 * `**Warnings:**` heading, so they never run on from the Applied Filters list
 * above them, and nothing at all when there are none.
 */
export function renderWarningsTrailer(warnings: readonly string[] | undefined): string {
  if (!warnings || warnings.length === 0) return '';
  return `**Warnings:**\n${warnings.map((w) => `- ${prose(w)}`).join('\n')}`;
}

/** Literal advisory text, including upstream identifiers embedded in generated hints. */
export function renderAdvisoryTrailer(value: string | undefined): string {
  return value === undefined ? '' : prose(value);
}

/**
 * Trailer render for a finder's `appliedFilters` enrichment field: one bullet
 * per filter, with server-side keys shown under the user-facing parameter
 * names in `serverToUser`.
 */
export function renderAppliedFiltersTrailer(
  serverToUser: Readonly<Record<string, string>>,
  emptyText = 'none',
): (filters: Record<string, unknown>) => string {
  return (filters) => {
    const entries = Object.entries(filters);
    if (entries.length === 0) return `**Applied Filters:** ${emptyText}`;
    const lines = entries.map(([k, v]) => {
      const display = serverToUser[k] ?? k;
      const nested = Array.isArray(v)
        ? v.some((item) => item !== null && typeof item === 'object')
        : v !== null && typeof v === 'object';
      const value = nested
        ? code(JSON.stringify(v).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029'))
        : prose(Array.isArray(v) ? v.join(', ') : v);
      return `- **${prose(display)}:** ${value}`;
    });
    return `**Applied Filters:**\n${lines.join('\n')}`;
  };
}

/**
 * The enrichment fields a finder fills through {@link discloseInlineTrim} when
 * `results[]` holds fewer rows than matched.
 */
export const InlineTrimEnrichment = {
  notice: z
    .string()
    .optional()
    .describe('Reason for empty or limited results and where to read more.'),
  truncated: z.boolean().optional().describe('True if loadLimit or byte budget cut results[].'),
  shown: z.number().int().positive().optional().describe('Length of results[] when truncated.'),
  cap: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Effective loadLimit. Fewer shown if the 24,000-byte budget bound first.'),
};

/**
 * The `format()` line a finder prints when rows exist beyond `results[]`:
 * where they are — a complete dataframe, a truncated one, or upstream rows the
 * scan never reached. The tools that read the dataframe are named once, in the
 * notice; `undefined` when `results[]` holds everything.
 */
export function renderMoreRowsLine(result: {
  dataframe?: DataframeHandle | undefined;
  hasMore: boolean;
}): string | undefined {
  if (!result.hasMore) return;
  const df = result.dataframe;
  if (!df) {
    return '⚠ More rows may exist upstream: the scan stopped before the upstream total (see warnings). Narrow the filters to cover the whole set.';
  }
  return df.truncated
    ? `⚠ More rows exist beyond results[]: dataframe \`${df.tableName}\` holds the ${df.rowCount} matched row(s) fetched and is truncated — the walk stopped before the upstream total (see warnings).`
    : `⚠ More rows exist beyond results[]: all ${df.rowCount} matched rows are in dataframe \`${df.tableName}\`.`;
}

export const AliasInput = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/)
  .optional()
  .describe(
    'Connection alias. Omit to use alias `default`. An alias registered via brapi_connect works, and so does one the server has a URL configured for (a built-in alias, an operator-configured alias, or `default` on a deployment with a default server), which connects on first use. Calls that used a non-default alias must pass that same alias here.',
  );

/**
 * An ID or filter value. An empty or whitespace-only string is rejected at the
 * schema: sent upstream it widens a filter (an ignored blank value) or
 * malforms a path (`/germplasm/%20/pedigree`).
 */
export const NonBlankString = z.string().regex(/\S/, 'Must contain a non-whitespace character.');

/**
 * A free-text match. Whitespace-only text is rejected like {@link NonBlankString};
 * an empty string stays the no-op it always was (no text filter).
 */
export const FreeTextInput = z.string().regex(/^$|\S/, 'Must not be whitespace-only.');

export const LoadLimitInput = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(
    'Cap on rows returned inline in results[]. Omit for the deployment default. results[] also stops at a 24,000-byte budget, whichever bound comes first, and keeps at least one row when any matched. When results[] holds fewer rows than matched, the matched rows are staged in a dataframe (marked truncated if the upstream walk stopped short); query it with brapi_dataframe_query (SQL) instead of paging row-by-row.',
  );

export const ExtraFiltersInput = z
  .record(z.string(), z.unknown())
  .optional()
  .describe(
    'Extra BrAPI filters adapted to the selected route. See brapi_describe_filters for endpoint keys. Named params take precedence on conflict.',
  );

/**
 * Merge named params with the user-supplied extraFilters map. Named params
 * win on conflict; conflicts are surfaced as warnings.
 */
export function mergeFilters(
  named: Record<string, unknown>,
  extra: Record<string, unknown> | undefined,
  warnings: string[],
): Record<string, unknown> {
  if (!extra) return pruneUndefined(named);
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    merged[key] = value;
  }
  for (const [key, value] of Object.entries(named)) {
    if (value === undefined) continue;
    if (key in merged && !deepEqual(merged[key], value)) {
      warnings.push(
        `extraFilters.${key} was overridden by the named param (named params take precedence).`,
      );
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Apply the dialect's GET-filter adapter, append warnings, and fail with a
 * typed `all_filters_dropped` error when no upstream scope survives. Local
 * filters are absent here and cannot reduce how much the server must send.
 * Tools that call this MUST declare `'all_filters_dropped'` in their `errors[]`
 * contract; the framework fills that entry's recovery hint on the wire, so the
 * shape stays consistent across the find_* surface. The bare-baseline call (no
 * filters supplied) is exempt:
 * `dropped` is empty so the all-dropped predicate is false.
 *
 * Returns the full {@link DialectAdaptation} so callers can read
 * `requiresEscalation` and prefer POST /search when GET would lose multi-value
 * semantics (#15). Most call sites destructure `.filters` for the route
 * resolver and forward `.requiresEscalation` verbatim.
 */
export function applyDialectFiltersOrFail(
  ctx: HandlerContext<'all_filters_dropped'>,
  dialect: BrapiDialect,
  endpoint: string,
  filters: Readonly<Record<string, unknown>>,
  warnings: string[],
  names: Readonly<Record<string, string>>,
): DialectAdaptation {
  const adapted = dialect.adaptGetFilters(endpoint, filters);
  // A GET-only loss may be recoverable on POST. Decide after discovery,
  // before issuing a request, so only the chosen route reports drops.
  if (dialect.adaptSearchBody && adapted.dropped.length) {
    const search = dialect.adaptSearchBody(endpoint, filters);
    if (search.dropped.length < adapted.dropped.length) {
      return { ...adapted, dropped: search.dropped, requiresEscalation: true };
    }
  }
  warnings.push(...adapted.warnings);
  if (adapted.dropped.length > 0 && !hasScope(adapted.filters)) {
    throw ctx.fail('all_filters_dropped', droppedScope(endpoint, adapted.dropped, names), {
      dropped: adapted.dropped,
      dialect: dialect.id,
    });
  }
  return adapted;
}

function droppedScope(
  endpoint: string,
  dropped: readonly string[],
  names?: Readonly<Record<string, string>>,
) {
  const labels = dropped.map((key) =>
    names && Object.hasOwn(names, key) && names[key] !== key ? `${names[key]} (${key})` : key,
  );
  return `No supported route can apply ${labels.join(', ')} on /${endpoint}. Local filters cannot narrow the upstream read, so an unfiltered request was avoided.`;
}

function hasScope(filters: Record<string, unknown>) {
  return Object.entries(filters).some(
    ([key, value]) =>
      !['page', 'pageSize', 'pageToken', 'sortBy', 'sortOrder'].includes(key) &&
      (!Array.isArray(value) || value.length > 0),
  );
}

export type FindRoute =
  | {
      filters: Record<string, unknown>;
      fanout?: {
        dimensions: [string, unknown[]][];
        preflightMaxTotal?: number;
        warnings: string[];
      };
      kind: 'get';
      path: string;
      service: string;
    }
  | {
      kind: 'search';
      noun: string;
      searchBody: Record<string, unknown>;
      service: string;
    };

export interface ResolveFindRouteInput {
  dialect: BrapiDialect;
  endpoint: string;
  filters: Record<string, unknown>;
  getFanoutPreflightMaxTotal?: number;
  names?: Readonly<Record<string, string>>;
  profile: CapabilityProfile;
  /**
   * Set by the dialect adapter when at least one multi-value array filter
   * was downcast to a single scalar on the GET wire. When true and a working
   * POST `/search/{noun}` is advertised, the route resolver escalates to
   * search to preserve the original multi-value semantics — without this
   * the agent would silently see a result set narrowed to the first value
   * only. See {@link DialectAdaptation.requiresEscalation}.
   */
  requiresEscalation?: boolean;
  searchBody: Record<string, unknown>;
  searchNoun?: string;
  service?: string;
  warnings: string[];
}

/**
 * Select the transport for a curated find tool from the advertised capability
 * profile. GET stays the default because it has the widest real-world support
 * and can run through dialect-specific query-string adapters. When a server
 * exposes only POST `/search/{noun}`, the same semantic filters are sent as a
 * search body instead.
 *
 * Escalation: when the dialect signals `requiresEscalation` (one or more
 * multi-value filters got downcast on the GET path) AND POST /search is
 * available and not disabled, the resolver picks search — the search body
 * preserves the multi-value semantics the GET wire shape would have lost.
 */
export function resolveFindRoute(input: ResolveFindRouteInput): FindRoute {
  const service = input.service ?? input.endpoint;
  const path = `/${input.endpoint}`;
  const searchNoun = input.searchNoun ?? input.endpoint;
  const searchService = `search/${searchNoun}`;
  const { getSupported, searchSupported, searchDisabled } = findRouteSupport(
    input.profile,
    input.dialect,
    service,
    searchNoun,
  );
  const escalate = input.requiresEscalation === true && searchSupported && !searchDisabled;

  const search = input.dialect.adaptSearchBody?.(input.endpoint, input.searchBody);
  const get = search && input.dialect.adaptGetFilters(input.endpoint, input.searchBody);
  const restoresScope = search && get && search.dropped.length < get.dropped.length;
  if (restoresScope) {
    const selected = getSupported && !escalate ? get : search;
    if (selected.dropped.length && !hasScope(selected.filters)) {
      throw validationError(droppedScope(input.endpoint, selected.dropped, input.names), {
        reason: 'all_filters_dropped',
        dialect: input.dialect.id,
        dropped: selected.dropped,
      });
    }
    input.warnings.push(...selected.warnings);
  }

  if (getSupported && !escalate) {
    const route: FindRoute = { kind: 'get', service, path, filters: input.filters };
    if (input.requiresEscalation) {
      const dimensions: [string, unknown[]][] = [];
      for (const [key, values] of Object.entries(input.searchBody)) {
        if (!Array.isArray(values) || values.length < 2) continue;
        const sample = input.dialect.adaptGetFilters(input.endpoint, { [key]: values.slice(0, 2) });
        if (!sample.requiresEscalation) continue;
        const wireKey = Object.keys(sample.filters)[0];
        if (wireKey !== undefined && Object.hasOwn(route.filters, wireKey)) {
          dimensions.push([wireKey, [...new Set(values)]]);
        }
      }
      if (dimensions.length) {
        route.fanout = {
          dimensions,
          warnings: input.warnings,
          ...(input.getFanoutPreflightMaxTotal !== undefined && {
            preflightMaxTotal: input.getFanoutPreflightMaxTotal,
          }),
        };
        dropDowncastWarnings(input.warnings);
      }
    }
    return route;
  }

  if (searchSupported && !searchDisabled) {
    dropDowncastWarnings(input.warnings);
    if (restoresScope) {
      input.warnings.push(
        `Route selected: POST /search/${searchNoun} to retain filters unavailable on GET ${path}.`,
      );
    } else if (escalate) {
      input.warnings.push(
        `Route escalated to POST /search/${searchNoun} because GET ${path} would have downcast multi-value filters under the active '${input.dialect.id}' dialect; POST /search preserves the original multi-value semantics.`,
      );
    } else {
      input.warnings.push(
        `Route selected: POST /search/${searchNoun} because GET ${path} was not advertised by this server.`,
      );
    }
    return {
      kind: 'search',
      service: searchService,
      noun: searchNoun,
      searchBody: pruneUndefined(search?.filters ?? input.searchBody),
    };
  }

  if (searchSupported && searchDisabled) {
    throw validationError(
      `BrAPI server advertises POST /search/${searchNoun}, but the active '${input.dialect.id}' dialect marks that route as known-dead.`,
      {
        service,
        searchService,
        dialectId: input.dialect.id,
        reason: 'search_endpoint_disabled',
      },
    );
  }

  throw validationError(
    `BrAPI server does not advertise a usable route for '${service}'. Expected GET ${path} or POST /search/${searchNoun}. Check brapi_server_info for the full capability list.`,
    {
      service,
      searchService,
      supportedCount: Object.keys(input.profile.supported).length,
      reason: 'missing_find_route',
    },
  );
}

/**
 * Remove the dialect's "only the first value … was sent" downcast warnings once
 * the chosen route carries every value: a GET union or a POST search body.
 */
function dropDowncastWarnings(warnings: string[]): void {
  for (let index = warnings.length - 1; index >= 0; index--) {
    if (warnings[index]?.includes('only the first value')) warnings.splice(index, 1);
  }
}

/**
 * True when {@link resolveFindRoute} picks a route for `noun` on this server
 * instead of throwing: GET `/{noun}` is advertised, or POST `/search/{noun}`
 * is advertised and the active dialect does not mark it known-dead.
 */
export function hasFindRoute(
  profile: CapabilityProfile,
  dialect: Pick<BrapiDialect, 'disabledSearchEndpoints'>,
  noun: string,
): boolean {
  const { getSupported, searchSupported, searchDisabled } = findRouteSupport(
    profile,
    dialect,
    noun,
    noun,
  );
  return getSupported || (searchSupported && !searchDisabled);
}

function findRouteSupport(
  profile: CapabilityProfile,
  dialect: Pick<BrapiDialect, 'disabledSearchEndpoints'>,
  service: string,
  searchNoun: string,
): { getSupported: boolean; searchDisabled: boolean; searchSupported: boolean } {
  return {
    getSupported: supportsMethod(profile.supported[service], 'GET'),
    searchSupported: supportsMethod(profile.supported[`search/${searchNoun}`], 'POST'),
    searchDisabled: Boolean(dialect.disabledSearchEndpoints?.has(searchNoun)),
  };
}

function pruneUndefined(record: Record<string, unknown>): Record<string, unknown> {
  const pruned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) pruned[key] = value;
  }
  return pruned;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Build request options with optional auth. */
export function buildRequestOptions(
  connection: RegisteredServer,
  params?: BrapiRequestOptions['params'],
  overrides: BrapiRequestOptions = {},
): BrapiRequestOptions {
  const opts: BrapiRequestOptions = { ...overrides };
  if (connection.resolvedAuth && !opts.auth) opts.auth = connection.resolvedAuth;
  if (params) opts.params = params;
  return opts;
}

/**
 * Build request options for a companion enrichment call (FK lookup, count
 * probe, preflight). Companions are non-critical — they decorate the response
 * but never gate it — so they get a tighter wall-clock budget and zero
 * retries: a slow upstream surfaces as a single warning instead of stretching
 * the response by 4× the per-attempt timeout.
 *
 * The dialect is threaded through so the BrapiClient translates plural ID
 * filters (`studyDbIds`, `trialDbIds`, …) at the wire edge — the v0.4.7 fix
 * for the foundational dialect-bypass class of bug. Warnings (dialect drops,
 * downcasts) flow into the same array the tool surfaces in its envelope.
 */
export function companionRequestOptions(
  connection: RegisteredServer,
  dialect: BrapiDialect,
  config: ServerConfig,
  warnings: string[],
  params?: BrapiRequestOptions['params'],
): BrapiRequestOptions {
  const opts: BrapiRequestOptions = {
    timeoutMs: config.companionTimeoutMs,
    retryMaxAttempts: 0,
    dialect,
    warnings,
  };
  if (connection.resolvedAuth) opts.auth = connection.resolvedAuth;
  if (params) opts.params = params;
  return opts;
}

/**
 * Read `metadata.pagination.totalCount` from a BrAPI list endpoint with a
 * `pageSize: 1` probe. Returns `undefined` when the server omits the count.
 * Shared by the companion-count probes on the `get_*` tools.
 */
export async function fetchTotalCount(
  client: BrapiClient,
  baseUrl: string,
  path: string,
  ctx: Context,
  options: BrapiRequestOptions,
  omission?: Pick<ValidatedScopedCountInput, 'label' | 'warnings'>,
): Promise<number | undefined> {
  const env = await client.get<unknown>(baseUrl, path, ctx, options);
  const reported = env.metadata?.pagination?.totalCount;
  const total = paginationBound(reported);
  if (omission && reported !== undefined && total === undefined)
    omission.warnings.push(
      `${omission.label} omitted: ${path} did not report a usable nonnegative integer totalCount.`,
    );
  return total;
}

/** Input to {@link fetchValidatedScopedCount}. */
export interface ValidatedScopedCountInput {
  client: BrapiClient;
  connection: RegisteredServer;
  ctx: Context;
  dialect: BrapiDialect;
  /** Output-field name used in the omission warning (e.g. `observationCount`). */
  label: string;
  /** Endpoint path to count against (e.g. `/observations`). */
  path: string;
  /** Human label for the scope in warnings (e.g. `study filter`). */
  scopeDescription: string;
  /** The scoping filter to apply (e.g. `{ studyDbIds: [studyDbId] }`). */
  scopeFilter: Record<string, unknown>;
  /** Dialect resource segment for filter adaptation (e.g. `observations`). */
  service: string;
  warnings: string[];
}

/**
 * Fetch a study/germplasm-scoped total count, omitting it when the upstream
 * can't actually scope the query — so a per-entity count is never silently
 * reported as the server-wide total. The dialect determines which probe to run:
 *
 *   1. **Dropped filter** — if the dialect drops the scope filter entirely
 *      (the server doesn't honor it), the count would be the global total;
 *      skip the probe and warn.
 *   2. **Verified filter** — when a single known mapping applies in full,
 *      run only its scoped probe.
 *   3. **Unconfirmed filter** — run the scoped probe and an unfiltered baseline
 *      in parallel; if the totals match, the scoped count can't be told apart
 *      from the global total: the upstream may have ignored the filter
 *      (accepted it on the wire but returned the unfiltered set), or the
 *      entity holds every record. Drop it and warn.
 *
 * Returns the scoped total when upstream reports it, unless a guard omits
 * the count and pushes an explanation onto `warnings`. Probes run at
 * `pageSize: 1` under the companion budget (tight timeout, no retries) — these
 * counts decorate a response, never gate it, so a slow or non-conforming
 * upstream surfaces as one missing count rather than a wrong one or a stall.
 *
 * The scope filter is adapted through the dialect here (so per-server key
 * translation / drops take effect) and sent with `buildRequestOptions` — never
 * re-threaded through the client, which would double-apply the dialect.
 */
export async function fetchValidatedScopedCount(
  input: ValidatedScopedCountInput,
): Promise<number | undefined> {
  const {
    client,
    connection,
    ctx,
    dialect,
    label,
    path,
    scopeDescription,
    scopeFilter,
    service,
    warnings,
  } = input;
  const config = getServerConfig();
  const companion = (params: BrapiRequestOptions['params']): BrapiRequestOptions =>
    buildRequestOptions(connection, params, {
      timeoutMs: config.companionTimeoutMs,
      retryMaxAttempts: 0,
    });

  const adapted = dialect.adaptGetFilters(service, scopeFilter);
  warnings.push(...adapted.warnings);

  // Guard 1: the dialect dropped the scope filter — the server doesn't honor
  // it, so any count we got back would be the global total.
  if (Object.keys(adapted.filters).length === 0) {
    warnings.push(
      `${label} omitted: the '${dialect.id}' dialect drops the ${scopeDescription} for ${path}, so a scoped count can't be computed (the server does not honor it).`,
    );
    return;
  }

  const filteredParams = {
    ...(adapted.filters as Record<
      string,
      string | number | boolean | readonly (string | number)[] | undefined
    >),
    pageSize: 1,
  };

  const [scopeKey, ...otherScopeKeys] = Object.keys(scopeFilter);
  const scoped = fetchTotalCount(
    client,
    connection.baseUrl,
    path,
    ctx,
    companion(filteredParams),
    input,
  );
  if (
    scopeKey !== undefined &&
    otherScopeKeys.length === 0 &&
    adapted.dropped.length === 0 &&
    !adapted.requiresEscalation &&
    dialect.isGetFilterMappingVerified?.(service, scopeKey)
  ) {
    return scoped;
  }

  const [filtered, baseline] = await Promise.all([
    scoped,
    fetchTotalCount(client, connection.baseUrl, path, ctx, companion({ pageSize: 1 })).catch(
      (error) => {
        if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
      },
    ),
  ]);

  if (typeof filtered !== 'number') return;

  // The scoped probe and the unfiltered baseline returned the same
  // total — an ignored filter and an entity holding every record look alike,
  // so the count can't be vouched for as scoped.
  if (typeof baseline === 'number' && baseline > 0 && filtered === baseline) {
    warnings.push(
      `${label} omitted: ${path} returned the same total (${baseline}) for both the scoped probe and an unfiltered baseline, so the ${scopeDescription} can't be confirmed — the upstream may have ignored it, or every record matches it.`,
    );
    return;
  }

  return filtered;
}

/**
 * Compute a frequency distribution for one field across a result set.
 * Accepts a field accessor that may return a scalar or array; arrays are
 * exploded. Returns `{value -> count}`; consumers sort by count when ranking.
 */
export function computeDistribution<T>(
  rows: readonly T[],
  accessor: (row: T) => string | readonly string[] | undefined | null,
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const value = accessor(row);
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      if (typeof v !== 'string' || v.length === 0) continue;
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
  }
  return Object.fromEntries([...counts.entries()].sort(([, a], [, b]) => b - a));
}

/**
 * Render the standardized header line for `find_*` tools. When a dataframe
 * spillover is present, surfaces the dataframe row count alongside the
 * in-context count and the upstream total — `{returned} of {total}` alone
 * hides the middle number and confuses readers when filters miss server-
 * side and the dataframe row count diverges from both.
 */
export function renderFindHeader(opts: {
  noun: string;
  alias: string;
  returnedCount: number;
  totalCount?: number;
  dataframe?: { rowCount: number; expiresAt?: string } | undefined;
}): string {
  if (opts.dataframe) {
    const expiry = opts.dataframe.expiresAt
      ? ` (${formatExpiresIn(opts.dataframe.expiresAt)})`
      : '';
    const totalPart =
      opts.totalCount !== undefined ? ` · ${opts.totalCount} total ${opts.noun}` : '';
    return `# ${opts.returnedCount} returned · ${opts.dataframe.rowCount} in dataframe${expiry}${totalPart} — ${code(opts.alias)}`;
  }
  if (opts.totalCount !== undefined) {
    return `# ${opts.returnedCount} of ${opts.totalCount} ${opts.noun} — ${code(opts.alias)}`;
  }
  return `# ${opts.returnedCount} ${opts.noun} — ${code(opts.alias)}`;
}

/** Bound column lists whose omitted names remain available through dataframe inspection. */
export const MAX_LIST_LINE = 400;

/**
 * Join `parts` with `, ` until `budget` characters are consumed. Always emits
 * at least one part — a line naming no value carries less than one that
 * overruns the budget slightly. Returns the rendered prefix plus how many parts
 * were left out, so callers can append their own recovery hint.
 */
export function joinWithinBudget(
  parts: readonly string[],
  budget: number,
): { omitted: number; text: string } {
  const shown: string[] = [];
  let remaining = budget;
  for (const part of parts) {
    if (shown.length > 0 && part.length + 2 > remaining) break;
    shown.push(part);
    remaining -= part.length + 2;
  }
  return { text: shown.join(', '), omitted: parts.length - shown.length };
}

const DISTRIBUTION_LIMIT = 20;

/** Counts distinct values outside each field's preview, not rows. */
export const DistributionOmitted = z
  .record(z.string(), z.number().int().positive())
  .optional()
  .describe('Distinct values omitted per field.');

/** Project only at the output boundary. Filtering and refinement use the complete counts. */
export function summarizeDistributions<K extends string>(full: Record<K, Record<string, number>>) {
  const distributions = { ...full };
  const omitted: Record<string, number> = Object.create(null);
  for (const field in full) {
    const entries = Object.entries(full[field]);
    if (entries.length <= DISTRIBUTION_LIMIT) continue;
    // Integer-like keys enumerate in numeric order, irrespective of insertion order.
    entries.sort(([, a], [, b]) => b - a);
    distributions[field] = Object.fromEntries(entries.slice(0, DISTRIBUTION_LIMIT));
    omitted[field] = entries.length - DISTRIBUTION_LIMIT;
  }
  return Object.keys(omitted).length
    ? { distributions, distributionOmitted: omitted }
    : { distributions };
}

/** Render exactly the keys returned to structured clients, including long labels. */
export function renderDistributions(
  distributions: Record<string, Record<string, number>>,
  dataframe?: DataframeHandle,
  distributionOmitted?: Record<string, number>,
): string {
  const lines: string[] = [];
  if (dataframe?.truncated) {
    const upstream =
      dataframe.totalCount === undefined ? '' : ` (the upstream reports ${dataframe.totalCount})`;
    lines.push(
      `_Computed over the ${dataframe.rowCount} row(s) in the truncated dataframe${upstream} — narrow the filters for a representative sample._`,
    );
  }
  for (const [field, counts] of Object.entries(distributions)) {
    const entries = Object.entries(counts).sort(([, a], [, b]) => b - a);
    if (entries.length === 0) continue;
    const text = entries.map(([value, count]) => `${prose(value)} (${count})`).join(', ');
    lines.push(`- **${prose(field)}:** ${text}`);
  }
  if (distributionOmitted) {
    const recovery = dataframe
      ? `aggregate dataframe \`${dataframe.tableName}\` with brapi_dataframe_query`
      : 'count values in the returned rows';
    for (const [field, count] of Object.entries(distributionOmitted)) {
      lines.push(`  ${prose(field)} …+${count} more distinct values — ${recovery}`);
    }
  }
  return lines.join('\n');
}

export interface LoadedRows<T> {
  /**
   * True when the server has rows past this page: its totalCount exceeds them,
   * or, with no declared bounds, the page came back full.
   */
  hasMore: boolean;
  /** Pages actually consumed — useful for telemetry. */
  pagesFetched: number;
  partialReason?: string;
  /** Explicit first-page request size, when decoupled from the preview limit. */
  requestedPageSize?: number;
  rows: T[];
  /** Page stride reported by the upstream for the loaded first page. */
  servedPageSize?: number;
  /** Warning for an ERROR status the server sent beside these rows. */
  serverNote?: string;
  /** Total rows advertised by the server (may be larger than `rows.length`). */
  totalCount?: number;
  /** Only applies while the walk retains this request size. */
  totalPages?: number;
}

/**
 * Build a row mapper that runs `dialect.normalizeRow` per row, when the
 * dialect declares one. Returns `undefined` on dialects with no normalizer
 * — caller can pass the result straight to a `MaybeSpillInput.rowMapper`
 * field with no extra branching.
 */
export function dialectRowMapper<T extends Record<string, unknown>>(
  dialect: BrapiDialect,
  endpoint: string,
): ((row: T) => T) | undefined {
  const normalize = dialect.normalizeRow;
  if (!normalize) return;
  return (row) => normalize(endpoint, row) as T;
}

/**
 * Pull the first page for either a GET list endpoint or POST /search route.
 * Optionally applies a per-row normalizer (typically built via
 * `dialectRowMapper`) to each row before returning so the caller sees the
 * canonical shape that matches what the dataframe materialization will hold.
 * A scalar GET union can reject rows before deduplicating on their IDs.
 */
export async function loadInitialFindPage<T>(
  client: BrapiClient,
  connection: RegisteredServer,
  route: FindRoute,
  loadLimit: number,
  ctx: Context,
  options: {
    normalizeRow?: (row: T) => T;
    pageSize?: number;
    unionRowFilter?: (row: T) => boolean;
    collection?: GetCollection<T>;
  } = {},
): Promise<LoadedRows<T>> {
  if (route.kind === 'get' && (route.fanout || options.collection)) {
    return collectGetUnion(client, connection, route, ctx, options);
  }
  const pageSize = options.pageSize ?? loadLimit;
  const page = await readFindRoutePage<T>(client, connection, route, pageSize, 0, ctx);
  const { pagination, note } = page;
  const rows = options.normalizeRow ? page.rows.map(options.normalizeRow) : page.rows;
  const totalCount = paginationBound(pagination?.totalCount);
  const totalPages = paginationBound(pagination?.totalPages);
  const step = new PageWalk().advance(0, rows.length, pageSize, pagination);
  const hasMore = step === 'more';
  const result: LoadedRows<T> = { rows, hasMore, pagesFetched: 1 };
  if (!hasMore && step !== 'last') result.partialReason = pageWarning(0, step);
  if (note) result.serverNote = note;
  if (totalPages !== undefined) result.totalPages = totalPages;
  if (options.pageSize !== undefined) result.requestedPageSize = pageSize;
  const size = paginationBound(pagination?.pageSize);
  if (size) result.servedPageSize = size;
  if (totalCount !== undefined) result.totalCount = totalCount;
  return result;
}

/** Coverage of one route in an operation-wide bounded collection. */
export interface FindRouteCoverage {
  /** Safe diagnostic for warnings. The public studyCoverage keeps the stable reason code. */
  detail?: string;
  id: string;
  pagesFetched: number;
  reason?: string;
  rowsScanned: number;
  status: 'complete' | 'partial' | 'failed' | 'unprocessed';
}

/** Report the scalar dimensions used by a GET union instead of just its first tuple. */
export function appliedFindFilters(route: FindRoute): Record<string, unknown> {
  if (route.kind === 'search') return route.searchBody;
  return route.fanout
    ? { ...route.filters, ...Object.fromEntries(route.fanout.dimensions) }
    : route.filters;
}

const FIND_ROW_IDS = new Map([
  ['/germplasm', 'germplasmDbId'],
  ['/studies', 'studyDbId'],
  ['/locations', 'locationDbId'],
  ['/images', 'imageDbId'],
  ['/observations', 'observationDbId'],
  ['/variants', 'variantDbId'],
  ['/variables', 'observationVariableDbId'],
  ['/samples', 'sampleDbId'],
  ['/callsets', 'callSetDbId'],
  ['/trials', 'trialDbId'],
  ['/programs', 'programDbId'],
  ['/people', 'personDbId'],
  ['/seasons', 'seasonDbId'],
  ['/lists', 'listDbId'],
  ['/observationunits', 'observationUnitDbId'],
  ['/events', 'eventDbId'],
  ['/pedigree', 'germplasmDbId'],
  ['/transactions', 'transactionDbId'],
  ['/crosses', 'crossDbId'],
  ['/crossingprojects', 'crossingProjectDbId'],
  ['/plannedcrosses', 'plannedCrossDbId'],
  ['/seedlots', 'seedLotDbId'],
  ['/breedingmethods', 'breedingMethodDbId'],
  ['/attributes', 'attributeDbId'],
  ['/attributevalues', 'attributeValueDbId'],
  ['/traits', 'traitDbId'],
  ['/ontologies', 'ontologyDbId'],
  ['/methods', 'methodDbId'],
  ['/scales', 'scaleDbId'],
  ['/variantsets', 'variantSetDbId'],
  ['/references', 'referenceDbId'],
  ['/referencesets', 'referenceSetDbId'],
  ['/maps', 'mapDbId'],
  ['/plates', 'plateDbId'],
]);

/** Check overlap before filtering or unioning. Duplicate IDs within one response
 * aren't evidence of overlap, but can't certify a change in stride either.
 */
export function findPageWalk(
  route: FindRoute | 'calls' | 'variants',
  bounds: PageWalk,
  pageSize: number,
) {
  const path = typeof route === 'string' ? route : route.kind === 'get' ? route.path : route.noun;
  const noun = path.split('/').filter(Boolean).at(-1);
  const key = FIND_ROW_IDS.get(`/${noun}`);
  const seen = new Map<string, number>();
  let distinct = true;
  return (page: number, rows: readonly unknown[], pagination?: BrapiPagination) => {
    const step = bounds.advance(page, rows.length, pageSize, pagination);
    if (page === 0 && step !== 'more') return step;
    if (step !== 'last' && step !== 'more' && step !== 'short_terminal') return step;
    for (const row of rows) {
      if (!row || typeof row !== 'object') {
        distinct = false;
        continue;
      }
      const record = row as Record<string, unknown>;
      const id = record[key ?? 'id'];
      const call = noun === 'calls' ? callKey(record) : undefined;
      let value: string;
      if (call !== undefined) {
        value = call;
      } else if ((typeof id === 'string' && id.trim()) || Number.isSafeInteger(id)) {
        value = `id:${String(id).trim()}`;
      } else if (!key) {
        // Extension routes may expose no stable ID. Compare the complete object across pages.
        value = `row:${stableStringify(row)}`;
      } else {
        distinct = false;
        continue;
      }
      const previous = seen.get(value);
      if (previous !== undefined && previous !== page)
        return step === 'short_terminal' ? 'page_size_changed' : 'overlapping_rows';
      if (previous === page) distinct = false;
      seen.set(value, page);
    }
    if (step === 'short_terminal') return distinct ? 'last' : 'page_size_changed';
    return step;
  };
}

/** A BrAPI Call's composite key: a variant can occur across call sets and vice versa. */
export function callKey(row: Record<string, unknown>): string | undefined {
  const { variantSetDbId, callSetDbId, variantDbId } = row;
  if (typeof callSetDbId !== 'string' || !callSetDbId.trim()) return;
  if (typeof variantDbId !== 'string' || !variantDbId.trim()) return;
  return JSON.stringify([variantSetDbId, callSetDbId, variantDbId]);
}

/** Describe why a page cannot be accepted as part of a complete walk. */
export function pageWarning(
  page: number,
  step: ReturnType<PageWalk['advance']> | 'overlapping_rows',
): string {
  if (step === 'page_size_changed' || step === 'short_terminal')
    return `page ${page} page size changed; page offsets may overlap or skip rows`;
  if (step === 'empty_page_before_total')
    return `page ${page} came back empty, short of the reported totalCount or totalPages`;
  if (step === 'wrong_page') return `the server returned the wrong page for page ${page}`;
  if (step === 'overlapping_rows')
    return `page ${page} repeated a resource ID from an earlier page`;
  return `page ${page} disagrees with the reported pagination bounds`;
}

type GetRoute = Extract<FindRoute, { kind: 'get' }>;

/** Shared by the exact and supplemental GET walks of one finder call. */
interface GetCollection<T> {
  bestEffort?: boolean;
  budget?: { pages: number; rows: number; deadlineAt?: number };
  supplement?: (
    route: GetRoute,
    first: T[],
    total: number,
  ) => { routes: GetRoute[]; stop: boolean } | undefined;
  warnings: string[];
}

/** Lazily expand scalar GET tuples in input order, without building a Cartesian array. */
export function findRouteBranches(route: FindRoute): {
  count: bigint;
  routes: Iterable<FindRoute>;
} {
  if (route.kind !== 'get' || !route.fanout) return { count: 1n, routes: [route] };
  const { path, service, filters } = route;
  const dimensions = route.fanout.dimensions.toReversed();
  const count = dimensions.reduce((total, [, values]) => total * BigInt(values.length), 1n);
  return {
    count,
    routes: (function* () {
      for (let index = 0; index < MAX_SPILLOVER_PAGES && BigInt(index) < count; index++) {
        let position = index;
        const selected = { ...filters };
        for (const [key, values] of dimensions) {
          selected[key] = values[position % values.length];
          position = Math.floor(position / values.length);
        }
        yield { kind: 'get' as const, path, service, filters: selected };
      }
    })(),
  };
}

async function collectGetUnion<T>(
  client: BrapiClient,
  connection: RegisteredServer,
  route: GetRoute,
  ctx: Context,
  options: {
    normalizeRow?: (row: T) => T;
    unionRowFilter?: (row: T) => boolean;
    collection?: GetCollection<T>;
  },
): Promise<LoadedRows<T>> {
  const fanout = route.fanout;
  const warnings = fanout?.warnings ?? options.collection?.warnings;
  let upstreamTotal: number | undefined;
  const branches = findRouteBranches(route);
  const branchFilters: Record<string, unknown>[] = [];
  function* routes() {
    for (const branch of branches.routes) {
      const id = String(branchFilters.length);
      branchFilters.push(appliedFindFilters(branch));
      yield { id, route: branch };
    }
  }
  const byRoute = new Map<string, T[]>();
  const coverage = await collectFindRoutes<T>({
    client,
    connection,
    ctx,
    routes: routes(),
    ...(warnings && { warnings }),
    ...(options.collection && { collection: options.collection }),
    ...(fanout?.preflightMaxTotal !== undefined && {
      preflightMaxTotal: fanout.preflightMaxTotal,
    }),
    ...(options.normalizeRow && { normalizeRow: options.normalizeRow }),
    consume(id, rows, total) {
      if (!fanout && !byRoute.has(id)) upstreamTotal = total;
      const branch = byRoute.get(id);
      if (branch) for (const row of rows) branch.push(row);
      else byRoute.set(id, rows);
    },
  });
  const rows: T[] = [];
  const seen = new Set<string>();
  const idKey = FIND_ROW_IDS.get(route.path);
  for (const { id } of coverage) {
    for (const row of byRoute.get(id) ?? []) {
      if (options.unionRowFilter && !options.unionRowFilter(row)) continue;
      const key = idKey && (row as Record<string, unknown>)[idKey];
      if (typeof key === 'string' || typeof key === 'number') {
        if (seen.has(String(key))) continue;
        seen.add(String(key));
      }
      rows.push(row);
    }
  }
  const incomplete = coverage.filter((item) => item.status !== 'complete');
  const skipped = branches.count - BigInt(coverage.length);
  const partial = incomplete.length > 0 || skipped > 0n;
  if (partial) {
    if (incomplete.length && fanout) {
      warnings?.push(
        `Incomplete GET combinations: ${incomplete.map(({ id, detail }) => `${JSON.stringify(branchFilters[Number(id)])} (${detail ?? 'not started'})`).join(', ')}.`,
      );
    }
    if (skipped > 0n && fanout) {
      fanout.warnings.push(
        `Skipped ${skipped} GET combinations after the first ${coverage.length} of the ordered Cartesian product ${JSON.stringify(Object.fromEntries(fanout.dimensions))}.`,
      );
    }
  }
  return {
    rows,
    hasMore: false,
    pagesFetched: coverage.reduce((total, item) => total + item.pagesFetched, 0),
    ...(partial
      ? {
          partialReason: fanout
            ? 'GET combination collection stopped early (see warnings)'
            : (incomplete[0]?.detail ?? 'GET walk budget exhausted'),
          ...(upstreamTotal !== undefined && { totalCount: upstreamTotal }),
        }
      : { totalCount: rows.length }),
  };
}

/** Quote only status and sanitized BrAPI messages, never a transport exception or response body. */
export function pageFailure(page: number, error: unknown): string {
  const data = error instanceof McpError ? error.data : undefined;
  const http = typeof data?.status === 'number' ? ` (HTTP ${data.status})` : '';
  const message = typeof data?.upstreamMessage === 'string' ? `: ${data.upstreamMessage}` : '';
  if (data?.reason === 'upstream_error_status')
    return `page ${page} failed because the server reported an error${message}`;
  const failure =
    error instanceof McpError && error.code === JsonRpcErrorCode.Timeout ? 'timed out' : 'failed';
  return `page ${page} ${failure}${http}${message}`;
}

/**
 * Drain independent routes into one caller-owned union. Page reservations and
 * row reservations are shared across workers, including requests in flight;
 * rows are consumed immediately rather than retained separately per route.
 * Every request, retry and search poll shares the operation's remaining time.
 * Only the operation's first request is retried after a timeout. A refused
 * private address ends the operation, best effort or not.
 */
export async function collectFindRoutes<T>(input: {
  client: BrapiClient;
  connection: RegisteredServer;
  ctx: Context;
  routes: Iterable<{ id: string; route: FindRoute }>;
  collection?: GetCollection<T>;
  preflightMaxTotal?: number;
  normalizeRow?: (row: T) => T;
  consume: (id: string, rows: T[], reportedTotal?: number) => void;
  /** Receives an ERROR status the server sent beside its rows. */
  warnings?: string[];
}): Promise<FindRouteCoverage[]> {
  const config = getServerConfig();
  const budget = input.collection?.budget;
  const deadline =
    budget?.deadlineAt ??
    Math.min(
      callDeadlineAt(input.ctx, config.callDeadlineMs),
      Date.now() + Math.floor(config.callDeadlineMs * SPILL_WALK_FRACTION),
    );
  const pageSize = Math.min(config.pageSize, MAX_SPILLOVER_ROWS);
  const asTask = ({ id, route }: { id: string; route: FindRoute }) => ({
    route,
    coverage: { id, status: 'unprocessed', rowsScanned: 0, pagesFetched: 0 } as FindRouteCoverage,
  });
  const tasks = Array.isArray(input.routes) ? input.routes.map(asTask) : [];
  function* streamTasks() {
    for (const route of input.routes) {
      if (
        pages >= MAX_SPILLOVER_PAGES ||
        rowsReserved >= MAX_SPILLOVER_ROWS ||
        Date.now() >= deadline
      )
        break;
      const task = asTask(route);
      tasks.push(task);
      yield task;
    }
  }
  const pending = Array.isArray(input.routes) ? tasks.values() : streamTasks();
  let pages = budget?.pages ?? 0;
  let rowsReserved = budget?.rows ?? 0;
  let firstFailure: unknown;
  let anySucceeded = false;
  const collectBranch = async (
    item: FindRouteCoverage,
    route: FindRoute,
    supplemental = false,
  ): Promise<void> => {
    let previous: string | undefined;
    const advance = findPageWalk(route, new PageWalk(), pageSize);
    for (let page = input.preflightMaxTotal === undefined ? 0 : -1; ; page++) {
      if (input.ctx.signal.aborted)
        throw requestCancelled('Find collection cancelled by the caller.');
      const remaining = deadline - Date.now();
      const preflight = page < 0;
      const requestedSize = preflight ? 1 : pageSize;
      if (
        remaining <= 0 ||
        pages >= MAX_SPILLOVER_PAGES ||
        rowsReserved + requestedSize > MAX_SPILLOVER_ROWS
      ) {
        if (remaining <= 0) {
          item.reason = 'deadline';
          item.detail = 'the shared time limit expired';
        } else if (pages >= MAX_SPILLOVER_PAGES) {
          item.reason = 'page_cap';
          item.detail = `the shared ${MAX_SPILLOVER_PAGES}-page limit was reached`;
        } else {
          item.reason = 'row_cap';
          item.detail = `the next page would exceed the shared ${MAX_SPILLOVER_ROWS}-row limit`;
        }
        break;
      }
      const first = pages === 0;
      pages++;
      rowsReserved += requestedSize;
      let read: ListPage<T>;
      try {
        read = await readFindRoutePage<T>(
          input.client,
          input.connection,
          route,
          requestedSize,
          Math.max(0, page),
          input.ctx,
          {
            timeoutMs: Math.min(
              preflight ? config.companionTimeoutMs : config.requestTimeoutMs,
              remaining,
            ),
            deadlineMs: remaining,
            retryOnTimeout: first,
            ...(preflight && { retryMaxAttempts: 0 }),
          },
        );
      } catch (error) {
        rowsReserved -= requestedSize;
        if (input.ctx.signal.aborted || isPrivateAddressBlocked(error)) throw error;
        if (!preflight) firstFailure ??= error;
        item.status = item.pagesFetched === 0 ? 'failed' : 'partial';
        item.detail = pageFailure(Math.max(page, 0), error);
        item.reason =
          error instanceof McpError && typeof error.data?.reason === 'string'
            ? error.data.reason
            : 'upstream_failure';
        break;
      }
      const { rows: rawRows, pagination } = read;
      noteOnce(input.warnings, read.note);
      rowsReserved -= Math.max(0, requestedSize - rawRows.length);
      item.pagesFetched++;
      anySucceeded = true;
      item.status = 'partial';
      const total = paginationBound(pagination?.totalCount);
      if (preflight && input.preflightMaxTotal !== undefined) {
        if (total === 0 && rawRows.length === 0) {
          item.status = 'complete';
          break;
        }
        if (total !== undefined && total > input.preflightMaxTotal) {
          const rows = rawRows.slice(0, 1);
          item.rowsScanned = rows.length;
          input.consume(item.id, input.normalizeRow ? rows.map(input.normalizeRow) : rows);
          item.reason = 'observation_preflight_bulk_limit';
          item.detail = `the reported total exceeded the ${input.preflightMaxTotal}-row preflight limit`;
          break;
        }
        continue;
      }
      const key = firstRowKey(rawRows);
      if (rawRows.length > 0 && key === previous) {
        item.reason = 'repeated_page';
        item.detail = `page ${page} repeated the previous page`;
        break;
      }
      previous = key;
      const rows = rawRows.slice(0, pageSize);
      item.rowsScanned += rows.length;
      const normalized = input.normalizeRow ? rows.map(input.normalizeRow) : rows;
      const step = advance(page, normalized, pagination);
      input.consume(item.id, normalized, total);
      if (rawRows.length > pageSize) {
        item.reason = 'oversized_page';
        item.detail = `page ${page} exceeded the requested size of ${pageSize} rows`;
        break;
      }
      if (
        input.collection?.supplement &&
        !supplemental &&
        page === 0 &&
        step === 'more' &&
        route.kind === 'get' &&
        total !== undefined &&
        total > spillWalkCeiling()
      ) {
        const plan = input.collection.supplement(route, normalized, total);
        if (plan) {
          for (const candidate of plan.routes) {
            const child = asTask({ id: item.id, route: candidate }).coverage;
            await collectBranch(child, candidate, true);
            item.pagesFetched += child.pagesFetched;
            item.rowsScanned += child.rowsScanned;
            if (child.status !== 'complete')
              input.collection.warnings.push(
                `Candidate search ${JSON.stringify(candidate.filters)} incomplete (${child.detail ?? 'not started'}).`,
              );
          }
          if (plan.stop) {
            item.reason = 'partial text scan above the walk ceiling';
            item.detail = item.reason;
            break;
          }
        }
      }
      if (step === 'more') continue;
      if (step === 'last') item.status = 'complete';
      else {
        item.reason = step;
        item.detail = pageWarning(page, step);
      }
      break;
    }
  };
  const worker = async () => {
    for (const { coverage, route } of pending) {
      if (input.ctx.signal.aborted) {
        throw requestCancelled('Find collection cancelled by the caller.');
      }
      if (route.kind !== 'get' || !route.fanout) {
        await collectBranch(coverage, route);
        continue;
      }
      const branches = findRouteBranches(route);
      let attempted = 0n;
      let complete = 0n;
      for (const branch of branches.routes) {
        const item = asTask({ id: coverage.id, route: branch }).coverage;
        await collectBranch(item, branch);
        if (item.status === 'unprocessed') {
          coverage.reason ??= item.reason ?? 'not_started';
          coverage.detail ??= item.detail ?? 'not started';
          break;
        }
        attempted++;
        coverage.pagesFetched += item.pagesFetched;
        coverage.rowsScanned += item.rowsScanned;
        if (item.status === 'complete') complete++;
        else {
          coverage.reason ??= item.reason ?? 'incomplete';
          route.fanout.warnings.push(
            `Incomplete GET combination ${JSON.stringify(appliedFindFilters(branch))}: ${item.detail ?? 'incomplete'}.`,
          );
        }
      }
      if (complete === branches.count) coverage.status = 'complete';
      else if (coverage.pagesFetched > 0) coverage.status = 'partial';
      else if (attempted > 0n) coverage.status = 'failed';
      if (attempted < branches.count) {
        route.fanout.warnings.push(
          `Skipped ${branches.count - attempted} GET combinations for study '${coverage.id}' after the first ${attempted} of the ordered Cartesian product ${JSON.stringify(Object.fromEntries(route.fanout.dimensions))}.`,
        );
      }
    }
  };
  // Settle every worker before propagating cancellation, so no sibling fetch
  // continues in the background after the operation has returned.
  const workers = Array.isArray(input.routes)
    ? Math.min(config.maxConcurrentRequests, input.routes.length)
    : config.maxConcurrentRequests;
  const settled = await Promise.allSettled(Array.from({ length: workers }, worker));
  if (input.ctx.signal.aborted) throw requestCancelled('Find collection cancelled by the caller.');
  for (const result of settled) if (result.status === 'rejected') throw result.reason;
  if (budget) Object.assign(budget, { pages, rows: rowsReserved, deadlineAt: deadline });
  if (!anySucceeded && firstFailure !== undefined && !input.collection?.bestEffort)
    throw firstFailure;
  return tasks.map((task) => task.coverage);
}

/** Read one page by GET, synchronous search or async polling under the same deadline. */
export async function fetchFindRoutePage<T>(
  client: BrapiClient,
  connection: RegisteredServer,
  route: FindRoute,
  pageSize: number,
  page: number,
  ctx: Context,
  requestOptions: BrapiRequestOptions = {},
): Promise<BrapiEnvelope<BrapiListResult<T> | T[]>> {
  if (route.kind === 'get') {
    const params: BrapiRequestOptions['params'] = {
      ...(route.filters as Record<
        string,
        string | number | boolean | readonly (string | number)[] | undefined
      >),
    };
    params.pageSize = pageSize;
    if (page > 0) params.page = page;
    return await client.get<BrapiListResult<T> | T[]>(
      connection.baseUrl,
      route.path,
      ctx,
      buildRequestOptions(connection, params, requestOptions),
    );
  }

  const deadlineAt =
    requestOptions.deadlineMs === undefined ? undefined : Date.now() + requestOptions.deadlineMs;
  const body = { ...route.searchBody, pageSize, page };
  const response = await client.postSearch<BrapiListResult<T> | T[]>(
    connection.baseUrl,
    route.noun,
    body,
    ctx,
    buildRequestOptions(connection, undefined, requestOptions),
  );
  if (response.kind === 'sync') return response.envelope;
  // The poll gets what the POST left of the page's deadline, not a fresh one.
  const pollOptions =
    deadlineAt === undefined
      ? requestOptions
      : { ...requestOptions, deadlineMs: Math.max(0, deadlineAt - Date.now()) };
  return await client.getSearchResults<BrapiListResult<T> | T[]>(
    connection.baseUrl,
    route.noun,
    response.searchResultsDbId,
    ctx,
    buildRequestOptions(connection, { pageSize, page }, pollOptions),
  );
}

/** {@link fetchFindRoutePage}, read as a list by {@link readList}. */
export async function readFindRoutePage<T>(
  client: BrapiClient,
  connection: RegisteredServer,
  route: FindRoute,
  pageSize: number,
  page: number,
  ctx: Context,
  requestOptions?: BrapiRequestOptions,
): Promise<ListPage<T>> {
  return readList(
    await fetchFindRoutePage<T>(client, connection, route, pageSize, page, ctx, requestOptions),
    connection,
    route.kind === 'get' ? `GET ${route.path}` : `POST /search/${route.noun}`,
  );
}

/** Probe a route using the same transport and a bounded companion request. */
async function probeFindRouteTotal(
  client: BrapiClient,
  connection: RegisteredServer,
  route: FindRoute,
  ctx: Context,
): Promise<number | undefined> {
  const config = getServerConfig();
  const remaining = Math.min(
    config.companionTimeoutMs,
    callDeadlineAt(ctx, config.callDeadlineMs) - Date.now(),
  );
  if (remaining <= 0) return undefined;
  try {
    const page = await fetchFindRoutePage(client, connection, route, 1, 0, ctx, {
      timeoutMs: remaining,
      deadlineMs: remaining,
      retryMaxAttempts: 0,
    });
    return paginationBound(page.metadata?.pagination?.totalCount);
  } catch (error) {
    if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
    return undefined;
  }
}

/**
 * Whether a scope filter narrowed a find route, verified by count: the same
 * route without the filter's wire `keys` must report a larger total than
 * `totalCount`. False (unverified) when the filter never reached the wire, the
 * route is a GET union with no single total to compare, or either total is
 * unknown.
 */
export async function probeScopeNarrowed(
  client: BrapiClient,
  connection: RegisteredServer,
  route: FindRoute,
  keys: readonly string[],
  totalCount: number | undefined,
  ctx: Context,
): Promise<boolean> {
  const scoped = paginationBound(totalCount);
  if (scoped === undefined || (route.kind === 'get' && route.fanout !== undefined)) {
    return false;
  }
  const params = route.kind === 'get' ? { ...route.filters } : { ...route.searchBody };
  if (!keys.some((key) => Object.hasOwn(params, key))) return false;
  for (const key of keys) delete params[key];
  const control: FindRoute =
    route.kind === 'get' ? { ...route, filters: params } : { ...route, searchBody: params };
  const baseline = await probeFindRouteTotal(client, connection, control, ctx);
  return baseline !== undefined && scoped < baseline;
}

export interface SpillInput<T> {
  bridge: CanvasBridge;
  client: BrapiClient;
  connection: RegisteredServer;
  ctx: Context;
  filters: Record<string, unknown>;
  /** First-page rows already loaded. Avoids a re-fetch. */
  firstPage: T[];
  /** Upstream-reported stride of the reusable first page. */
  firstPageServedSize?: number;
  /** Request size used for firstPage; defaults to loadLimit for legacy callers. */
  firstPageSize?: number;
  /** Page count at the initial request size. Re-slicing invalidates it. */
  firstPageTotalPages?: number;
  loadLimit: number;
  /**
   * Optional dialect-level per-row normalizer applied to each spilled page's
   * rows immediately after `extractRows` — used to coerce server-specific
   * "missing" encodings (e.g. SGN's `null` → `undefined`) into the canonical
   * shape the schemas expect. First-page rows are normalized by the loader
   * before they reach `spillToCanvas`; this is the parallel hook for the
   * page walk.
   */
  normalizeRow?: (row: T) => T;
  /**
   * Optional request overrides for spillover page pulls. The walk clips their
   * timeout to what remains of {@link SPILL_WALK_DEADLINE_MS} or the call
   * deadline, whichever ends first.
   */
  pageRequestOptions?: BrapiRequestOptions;
  path: string;
  /** Optional route selected by resolveFindRoute; defaults to GET path + filters. */
  route?: FindRoute;
  /**
   * Optional client-side predicate applied to every row (first-page + spilled)
   * before persistence. When present, only rows that pass are registered on
   * the canvas and returned in `fullRows`. The unfiltered upstream total is
   * preserved separately on the LoadedRows envelope so distributions and
   * headers can still report the true upstream size.
   */
  rowFilter?: (row: T) => boolean;
  /**
   * Optional client-side transform applied to every row (first-page + spilled)
   * before any predicate filter runs. Used to normalize sparse / duplicated
   * upstream payloads (e.g. dedup'ing CassavaBase's 11×-repeated synonym
   * arrays) so the in-context view and the canvas dataframe see the same
   * cleaned shape. Runs before `rowFilter`.
   */
  rowMapper?: (row: T) => T;
  source: string;
  /**
   * Total reported by the server on the first page; `undefined` when it
   * reported none, in which case the walk runs to an empty or short page.
   * When `firstPage` already holds the total, it is staged as-is with no page
   * request.
   */
  totalCount: number | undefined;
  /** Receives an ERROR status the server sent beside a walked page's rows. */
  warnings?: string[];
}

/** What a spill walk fetched, before any registration. */
interface SpillWalk<T> {
  /** Rows kept after `rowMapper` and `rowFilter`. */
  fullRows: T[];
  pagesFetched: number;
  /**
   * No walk ran: the rows came from a collection the loader or caller already
   * finished (a GET union, a multi-study union, embedded observations), so
   * `rowsScanned` counts its distinct rows and there is no upstream total.
   */
  preloaded?: boolean;
  /** The row cap ended the walk — the bound a truncated dataframe reports as `maxRows`. */
  reachedRowCap: boolean;
  /** Upstream rows the walk examined, before `rowFilter`. */
  rowsScanned: number;
  /** The walk examined every upstream row: it reached the total, or an empty or short page. */
  scanComplete: boolean;
  /**
   * Why the walk ended before the upstream total — a failed page, the time
   * budget, a page repeating the previous one, the row or page cap, or an
   * empty page short of the reported total.
   */
  stopReason?: string;
}

export interface SpillResult<T> extends SpillWalk<T> {
  /**
   * Absent when no row survived `rowFilter` (or the walk returned none) —
   * nothing to register. Marked truncated when the scan was incomplete.
   */
  dataframe?: RegisterDataframeResult;
}

/**
 * Shape of the dataframe handle returned inline by `find_*` tools. The
 * dataframe is the canvas table holding the matched rows `results[]` leaves out; query
 * it with `brapi_dataframe_query` for SQL access or describe it with
 * `brapi_dataframe_describe` for schema + provenance.
 */
export const DataframeHandleSchema = z.object({
  tableName: z.string().describe('Table for brapi_dataframe_describe and brapi_dataframe_query.'),
  rowCount: z.number().int().nonnegative().describe('Rows in the dataframe.'),
  columns: z.array(z.string().describe('Column name.')).describe('Every column name.'),
  columnLegend: z
    .record(z.string(), z.string())
    .optional()
    .describe('SQL name → original key for renamed columns.'),
  createdAt: z.string().describe('ISO 8601 creation time.'),
  expiresAt: z.string().describe('Provenance expiry (ISO 8601).'),
  truncated: z.boolean().optional().describe('Incomplete or skipped pull. See warnings.'),
  maxRows: z.number().int().positive().optional().describe('Row cap, only if reached.'),
  totalCount: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'Local match count or upstream total. Absent for partial local scans or unknown totals.',
    ),
});

export type DataframeHandle = z.infer<typeof DataframeHandleSchema>;

/**
 * Render a DataframeHandle as bullet lines, matching the existing find_* tool
 * format. Centralized so the truncated/maxRows fields surface consistently.
 * `expiresAt` is paired with a human-readable `expires in Xh / Xd` so the
 * agent doesn't have to subtract dates to know when the handle goes stale.
 *
 * This is a *summary* surface — it is not the authoritative carrier of the
 * schema, so `columns` is budgeted: it costs megabytes on a wide pivot (a
 * genotype matrix reaches 500,000 variant columns). The omission notice points
 * at `brapi_dataframe_query` (`SELECT * FROM <table> LIMIT 0` renders the full
 * column list, uncapped, in `content[]`) rather than at
 * `brapi_dataframe_describe`, whose own per-column listing is now budgeted the
 * same way — pointing a capped line at another capped line is circular.
 * `renamedColumns` is deliberately NOT budgeted — it is the only
 * mapping from a sanitized column back to its upstream key, with no describe
 * or re-call path behind it, and capping the sole decoder is the same defect as
 * capping the tool-level variant legend. It stays bounded in practice anyway:
 * real upstream rows carry at most a key or two needing a rename, and the two
 * matrix pivots pre-sanitize their keys before registration, so the field never
 * populates for them at all.
 */
export function renderDataframeHandle(handle: DataframeHandle): string[] {
  const { text: columns, omitted } = joinWithinBudget(handle.columns.map(prose), MAX_LIST_LINE);
  const columnsSuffix =
    omitted > 0
      ? `, …+${omitted} more — list all columns via brapi_dataframe_query: \`SELECT * FROM ${handle.tableName} LIMIT 0\``
      : '';
  const lines = [
    `- tableName: \`${handle.tableName}\` (columns via brapi_dataframe_describe, rows via brapi_dataframe_query)`,
    `- rowCount: ${handle.rowCount}`,
    `- columns: ${columns}${columnsSuffix}`,
    `- createdAt: ${handle.createdAt}`,
    `- expiresAt: ${handle.expiresAt} (${formatExpiresIn(handle.expiresAt)})`,
  ];
  if (handle.columnLegend && Object.keys(handle.columnLegend).length > 0) {
    const pairs = Object.entries(handle.columnLegend)
      .map(([safe, original]) => `${prose(safe)} → ${prose(original)}`)
      .join(', ');
    lines.push(`- renamedColumns: ${pairs} (query using the left-hand names)`);
  }
  if (handle.truncated) lines.push(`- truncated: true`);
  if (typeof handle.maxRows === 'number') lines.push(`- maxRows: ${handle.maxRows}`);
  if (typeof handle.totalCount === 'number') lines.push(`- totalCount: ${handle.totalCount}`);
  return lines;
}

/**
 * Render an absolute `expiresAt` timestamp as a relative human label
 * (`expires in 24h`, `expires in 30m`, `expired 5m ago`). Coarsens to the
 * most useful unit so the value reads at a glance.
 */
export function formatExpiresIn(expiresAt: string, now: Date = new Date()): string {
  const expiry = Date.parse(expiresAt);
  if (Number.isNaN(expiry)) return 'expiry unknown';
  const deltaMs = expiry - now.getTime();
  const absMs = Math.abs(deltaMs);
  const minutes = Math.round(absMs / 60_000);
  const hours = Math.round(absMs / 3_600_000);
  const days = Math.round(absMs / 86_400_000);
  let label: string;
  if (absMs < 60_000) label = '<1m';
  else if (minutes < 60) label = `${minutes}m`;
  else if (hours < 48) label = `${hours}h`;
  else label = `${days}d`;
  return deltaMs >= 0 ? `expires in ${label}` : `expired ${label} ago`;
}

/** Project a registered table with its known result total, when available. */
export function toDataframeHandle(
  result: RegisterDataframeResult,
  totalCount?: number,
): DataframeHandle {
  const handle: DataframeHandle = {
    tableName: result.tableName,
    rowCount: result.rowCount,
    columns: result.columns,
    createdAt: result.createdAt,
    expiresAt: result.expiresAt,
  };
  if (result.columnLegend) handle.columnLegend = result.columnLegend;
  if (result.truncated) handle.truncated = true;
  if (typeof result.maxRows === 'number') handle.maxRows = result.maxRows;
  if (typeof totalCount === 'number') handle.totalCount = totalCount;
  return handle;
}

export interface MaybeSpillInput<T> {
  /**
   * Optional annotation of the full kept set, applied once collection ends
   * (after `rowMapper` and `rowFilter`) — for a value only the whole set can
   * assign, such as a match rank. Must return one row per input row, in order.
   * Its rows are what the dataframe stages, `fullRows` returns, and
   * `inlineView` receives.
   */
  annotateRows?: (rows: T[]) => T[];
  bridge: CanvasBridge;
  client: BrapiClient;
  /** Collect the full matched set for a federated caller without staging a source table. */
  collectOnly?: boolean;
  connection: RegisteredServer;
  ctx: Context;
  filters: Record<string, unknown>;
  firstPage: LoadedRows<T>;
  /**
   * Optional reorder and projection of the matched rows before `results` is
   * cut from them — e.g. rank free-text matches first, strip empty containers.
   * The inline bounds measure the projected rows. Omitting rows stages the
   * original set even when every projected row fits.
   */
  inlineView?: (rows: T[]) => T[];
  loadLimit: number;
  /**
   * Optional dialect-level per-row normalizer applied to each spilled page's
   * rows. Mirrors `SpillInput.normalizeRow` — forwarded verbatim. First-page
   * rows must already be normalized by the loader; this only catches the
   * page walk.
   */
  normalizeRow?: (row: T) => T;
  path: string;
  /** A caller-owned completed walk stopped early; retain its partial status without fetching again. */
  preloadedStopReason?: string;
  /** The same escaped row section the formatter emits, excluding the envelope. */
  renderInline?: (rows: readonly T[], dataframe: DataframeHandle | undefined) => string;
  route?: FindRoute;
  /**
   * Optional client-side predicate applied to every row before persistence.
   * Forwarded to `spillToCanvas`. When present and no spillover happens, the
   * first-page rows are also filtered before being returned.
   */
  rowFilter?: (row: T) => boolean;
  /**
   * Optional client-side transform applied to every row (first-page + spilled)
   * before persistence and before any `rowFilter`. See {@link SpillInput.rowMapper}.
   */
  rowMapper?: (row: T) => T;
  source: string;
  /**
   * Optional request overrides for spillover page pulls. Useful when a tool
   * wants dataframe materialization to run under a tighter latency budget
   * than the first page. The walk clips their timeout to what remains of
   * {@link SPILL_WALK_DEADLINE_MS}.
   */
  spillRequestOptions?: BrapiRequestOptions;
  /** Keep a queryable copy of partial multi-anchor results even when all collected rows fit. */
  stagePartial?: boolean;
  /** Receives the warning when the spill walk stops before the upstream total. */
  warnings?: string[];
}

export interface MaybeSpillResult<T> {
  /** Present whenever `results` is shorter than `fullRows`, or `stagePartial` staged an incomplete scan. */
  dataframe?: DataframeHandle;
  /** Row set after `rowFilter` (when supplied), spilled or first-page only. */
  fullRows: T[];
  /**
   * True when rows exist beyond `results`: matched rows the inline bounds cut,
   * or upstream rows the scan never examined.
   */
  hasMore: boolean;
  /** The bound that cut `results` short of `fullRows`; absent when every row fit. */
  inlineBound?: InlineBound;
  /**
   * A collection finished before this call (a GET union, a multi-study union,
   * embedded observations) stopped early: `rowsScanned` counts the distinct
   * rows it collected, and its total is unknown. Absent for a walk's stop.
   */
  preloadedStop?: true;
  /**
   * Leading rows of `fullRows` — through `inlineView` when supplied — within
   * loadLimit and the inline byte budget.
   */
  results: T[];
  /**
   * Upstream rows examined before `rowFilter` — the spill walk's rows, or the
   * first page when no walk ran (a preloaded union counts each distinct row
   * once). Short of the upstream total (`scanComplete` false), the scan was
   * bounded and unexamined rows may still match.
   */
  rowsScanned: number;
  /**
   * Every upstream row was examined: the walk reached the reported total or,
   * with none reported, an empty or short page. A first page the caller kept
   * from walking is complete only when it holds the reported total.
   */
  scanComplete: boolean;
}

/** Full matched rows and coverage from one finder before federated presentation. */
export interface FinderCollection {
  rows: Record<string, unknown>[];
  rowsScanned: number;
  scanComplete: boolean;
  warnings: string[];
}

/**
 * Resolve a find_* call's full row set, its inline `results`, and its
 * dataframe. Walks the remaining pages when the first page shows more exist
 * (`firstPage.hasMore`); otherwise works from the first page alone. Stages a
 * dataframe when the preview omits kept rows or partial staging is requested,
 * so every kept row is inline or staged, never both in full. A walk that
 * stopped short of the upstream total adds a warning naming why; a dataframe
 * holding fewer rows than the upstream total is marked truncated.
 */
export async function maybeSpill<T extends Record<string, unknown>>(
  input: MaybeSpillInput<T>,
): Promise<MaybeSpillResult<T>> {
  const { firstPage, rowMapper, rowFilter } = input;
  const spillInput: SpillInput<T> = {
    bridge: input.bridge,
    client: input.client,
    connection: input.connection,
    path: input.path,
    filters: input.filters,
    source: input.source,
    loadLimit: input.loadLimit,
    ctx: input.ctx,
    firstPage: firstPage.rows,
    totalCount: firstPage.totalCount,
    ...(firstPage.totalPages !== undefined && { firstPageTotalPages: firstPage.totalPages }),
    ...(firstPage.requestedPageSize !== undefined
      ? { firstPageSize: firstPage.requestedPageSize }
      : {}),
    ...(firstPage.servedPageSize !== undefined
      ? { firstPageServedSize: firstPage.servedPageSize }
      : {}),
  };
  if (rowMapper) spillInput.rowMapper = rowMapper;
  if (rowFilter) spillInput.rowFilter = rowFilter;
  if (input.normalizeRow) spillInput.normalizeRow = input.normalizeRow;
  if (input.route) spillInput.route = input.route;
  if (input.spillRequestOptions) spillInput.pageRequestOptions = input.spillRequestOptions;
  if (input.warnings) spillInput.warnings = input.warnings;
  noteOnce(input.warnings, firstPage.serverNote);

  const preloadedStopReason = input.preloadedStopReason ?? firstPage.partialReason;
  const walk: SpillWalk<T> = firstPage.hasMore
    ? await walkSpillPages(spillInput)
    : {
        fullRows: applyRowTransforms(firstPage.rows, rowMapper, rowFilter),
        pagesFetched: firstPage.pagesFetched,
        preloaded: true,
        reachedRowCap: false,
        rowsScanned: firstPage.rows.length,
        scanComplete:
          preloadedStopReason === undefined &&
          (firstPage.totalCount === undefined || firstPage.rows.length >= firstPage.totalCount),
        ...(preloadedStopReason && { stopReason: preloadedStopReason }),
      };
  if (input.annotateRows) walk.fullRows = input.annotateRows(walk.fullRows);
  const preloadedStop = walk.preloaded && walk.stopReason !== undefined;

  if (input.collectOnly) {
    const warning = noteSpillStop(input.ctx, input.source, walk, firstPage.totalCount);
    if (warning) input.warnings?.push(warning);
    return {
      fullRows: walk.fullRows,
      results: walk.fullRows,
      hasMore: !walk.scanComplete,
      rowsScanned: walk.rowsScanned,
      scanComplete: walk.scanComplete,
      ...(preloadedStop && { preloadedStop }),
    };
  }

  const view = input.inlineView ? input.inlineView(walk.fullRows) : walk.fullRows;
  const renderInline = input.renderInline;
  const selectInline = (dataframe?: DataframeHandle) =>
    selectInlineRows(
      view,
      input.loadLimit,
      renderInline ? (rows) => renderInline(rows, dataframe) : undefined,
    );
  let inline = selectInline();
  const stagePartial = input.stagePartial && !walk.scanComplete;
  const dataframe =
    inline.bound || stagePartial || view.length < walk.fullRows.length
      ? await registerSpillRows(spillInput, walk)
      : undefined;
  const matchedTotal = rowFilter
    ? walk.scanComplete
      ? walk.fullRows.length
      : undefined
    : firstPage.totalCount;
  const handle = dataframe ? toDataframeHandle(dataframe, matchedTotal) : undefined;
  if (handle) inline = selectInline(handle);
  const warning = noteSpillStop(
    input.ctx,
    input.source,
    { ...walk, ...(dataframe ? { dataframe } : {}) },
    firstPage.totalCount,
  );
  if (warning) input.warnings?.push(warning);

  const result: MaybeSpillResult<T> = {
    fullRows: walk.fullRows,
    results: inline.rows,
    hasMore: inline.rows.length < walk.fullRows.length || !walk.scanComplete,
    rowsScanned: walk.rowsScanned,
    scanComplete: walk.scanComplete,
  };
  if (inline.bound) result.inlineBound = inline.bound;
  if (handle) result.dataframe = handle;
  if (preloadedStop) result.preloadedStop = true;
  return result;
}

/**
 * Log a spill walk, or a preloaded collection, that ended before the upstream
 * total and return the caller-facing warning for it; `undefined` when it ran to
 * the end. A preloaded collection is worded by its distinct rows alone: its
 * total is unknown because part of it stopped, not because the upstream
 * withheld one.
 */
export function noteSpillStop(
  ctx: Context,
  source: string,
  spill: Pick<
    SpillResult<unknown>,
    'dataframe' | 'fullRows' | 'preloaded' | 'rowsScanned' | 'stopReason'
  >,
  upstreamTotal: number | undefined,
): string | undefined {
  if (!spill.stopReason) return;
  ctx.log.warning('Spill walk stopped before the upstream total', {
    source,
    rowsScanned: spill.rowsScanned,
    totalCount: upstreamTotal,
    stopReason: spill.stopReason,
  });
  const staged = spill.dataframe
    ? spill.dataframe.maxRows !== undefined
      ? 'The dataframe holds the matches within the row cap and is marked truncated'
      : 'The dataframe holds the rows fetched so far and is marked truncated'
    : spill.fullRows.length > 0
      ? spill.fullRows.length < spill.rowsScanned
        ? 'results[] holds every match found'
        : 'results[] holds every row fetched'
      : 'No dataframe was staged: no fetched row matched';
  const stopped = spill.preloaded
    ? `Collection incomplete at ${spill.rowsScanned} distinct row(s)`
    : upstreamTotal === undefined
      ? `Dataframe walk stopped after ${spill.rowsScanned} upstream row(s) (the upstream reported no total)`
      : `Dataframe walk stopped after ${spill.rowsScanned} of ${upstreamTotal} upstream row(s)`;
  return `${stopped}: ${spill.stopReason}. ${staged}; narrow the filters or retry the call.`;
}

/**
 * Apply mapper before filter on a row set. Centralizes the order constraint
 * across the three spillover sites — early-exit, error fallback, and persist
 * — so they can't drift apart and accidentally filter raw rows the spilled
 * dataframe has already normalized.
 */
function applyRowTransforms<T>(
  rows: T[],
  mapper: ((row: T) => T) | undefined,
  filter: ((row: T) => boolean) | undefined,
): T[] {
  const mapped = mapper ? rows.map(mapper) : rows;
  return filter ? mapped.filter(filter) : mapped;
}

/**
 * Pull every remaining page up to the MAX_SPILLOVER_* caps and
 * {@link SPILL_WALK_DEADLINE_MS} (or the call deadline, when it ends first),
 * then materialize the union as a canvas dataframe. Returns the dataframe
 * metadata plus the full row set (so callers can compute honest distributions
 * from the whole result) and the pre-filter scanned count. Registers nothing
 * when no row survives. See {@link walkSpillPages} for when the walk stops.
 */
export async function spillToCanvas<T extends Record<string, unknown>>(
  input: SpillInput<T>,
): Promise<SpillResult<T>> {
  const walk = await walkSpillPages(input);
  const dataframe = await registerSpillRows(input, walk);
  return dataframe ? { ...walk, dataframe } : walk;
}

/**
 * Register a walk's kept rows as a dataframe, marked truncated when the scan
 * stopped short of the upstream total (`maxRows` only when the row cap did).
 * Returns `undefined` for an empty row set: it has no columns, and the canvas
 * cannot create a zero-column table.
 */
async function registerSpillRows<T extends Record<string, unknown>>(
  input: SpillInput<T>,
  walk: SpillWalk<T>,
): Promise<RegisterDataframeResult | undefined> {
  if (walk.fullRows.length === 0) return;
  const registerInput: RegisterDataframeInput = {
    source: input.source,
    baseUrl: input.connection.baseUrl,
    query: input.filters,
    rows: walk.fullRows,
  };
  if (!walk.scanComplete) {
    registerInput.truncated = true;
    // The page cap stops a small-pageSize walk well below the row cap, so
    // `maxRows` is set only when the row cap is the bound that fired.
    if (walk.reachedRowCap) registerInput.maxRows = MAX_SPILLOVER_ROWS;
  }
  return await input.bridge.registerDataframe(input.ctx, registerInput);
}

/**
 * Walk the pages after the first. With a reported total, the walk keeps
 * requesting pages while they return rows and the total is unreached, so an
 * upstream that caps pageSize below the requested one is walked to the end;
 * with none reported, it stops at the first empty or short page
 * ({@link PageWalk}). A failed page, the time budget, a page repeating the
 * previous one, the row or page cap, or an empty page short of the reported
 * total ends it early: the rows fetched so far are kept and `stopReason` says
 * why. Caller cancellation rejects instead.
 */
async function walkSpillPages<T extends Record<string, unknown>>(
  input: SpillInput<T>,
): Promise<SpillWalk<T>> {
  const config = getServerConfig();
  const total = input.totalCount;
  const pageSize = Math.min(config.pageSize, MAX_SPILLOVER_ROWS);
  const holdsAll = total !== undefined && input.firstPage.length >= total;

  // When pageSize differs from the first-page fetch size (loadLimit), the
  // BrAPI page=1 offset jumps to pageSize rows in — skipping rows loadLimit..pageSize-1.
  // Re-fetch from page 0 at pageSize to keep offsets consistent. Reuse
  // firstPage when it already holds every row, or when loadLimit === pageSize
  // (offsets already aligned).
  const reuseFirstPage = holdsAll || (input.firstPageSize ?? input.loadLimit) === pageSize;
  const firstPage = input.firstPage.slice(0, MAX_SPILLOVER_ROWS);
  let rows: T[] = reuseFirstPage ? firstPage : [];
  let pagesFetched = reuseFirstPage ? 1 : 0;
  let stopReason: string | undefined;
  const route = input.route ?? getRouteForPath(input.path, input.filters);
  const walkBudgetMs = Math.floor(config.callDeadlineMs * SPILL_WALK_FRACTION);
  const walkDeadlineAt = Date.now() + walkBudgetMs;
  const callAt = callDeadlineAt(input.ctx, config.callDeadlineMs);
  const deadlineAt = Math.min(walkDeadlineAt, callAt);
  const baseTimeoutMs = input.pageRequestOptions?.timeoutMs ?? config.requestTimeoutMs;
  const budgetLabel =
    callAt < walkDeadlineAt
      ? `this call's ${config.callDeadlineMs / 1000} s deadline for upstream requests`
      : `the ${walkBudgetMs / 1000} s dataframe walk time budget`;
  let previousFirstRow = reuseFirstPage ? firstRowKey(input.firstPage) : undefined;
  const bounds = new PageWalk(
    total,
    reuseFirstPage ? input.firstPageTotalPages : undefined,
    reuseFirstPage ? input.firstPageServedSize : undefined,
  );
  const advance = findPageWalk(route, bounds, pageSize);
  if (reuseFirstPage) advance(0, rows);
  /** An empty page, or with no reported total a short one: the upstream has no rows past it. */
  let reachedEnd = holdsAll && firstPage.length === input.firstPage.length;
  let page = pagesFetched;

  for (; !holdsAll && rows.length < MAX_SPILLOVER_ROWS; page++) {
    if (page >= MAX_SPILLOVER_PAGES) break;
    if (input.ctx.signal.aborted) {
      throw requestCancelled('Dataframe walk cancelled by the caller.', { source: input.source });
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      stopReason = `${budgetLabel} ran out before page ${page}`;
      break;
    }
    const clippedByBudget = remainingMs < baseTimeoutMs;
    let read: ListPage<T>;
    try {
      read = await readFindRoutePage<T>(
        input.client,
        input.connection,
        route,
        pageSize,
        page,
        input.ctx,
        {
          ...input.pageRequestOptions,
          timeoutMs: Math.min(baseTimeoutMs, remainingMs),
          deadlineMs: remainingMs,
          retryOnTimeout: false,
        },
      );
    } catch (err) {
      if (input.ctx.signal.aborted) throw err;
      stopReason = isBudgetTimeout(err, clippedByBudget)
        ? `${budgetLabel} ran out during page ${page}`
        : `page ${page} failed (${formatSpillError(err)})`;
      break;
    }
    // Changing the request size for the last page would change its offset.
    const received = read.rows;
    noteOnce(input.warnings, read.note);
    const remaining = MAX_SPILLOVER_ROWS - rows.length;
    let pageRows = received.length > remaining ? received.slice(0, remaining) : received;
    if (input.normalizeRow) pageRows = pageRows.map(input.normalizeRow);
    const firstRow = firstRowKey(pageRows);
    if (firstRow !== undefined && firstRow === previousFirstRow) {
      stopReason = `page ${page} repeated the previous page, so the upstream server is not paging this route`;
      break;
    }
    previousFirstRow = firstRow;
    for (const row of pageRows) rows.push(row);
    if (pageRows.length > 0) pagesFetched += 1;
    if (received.length > remaining) break;
    const step = advance(page, pageRows, read.pagination);
    if (step === 'more') continue;
    reachedEnd = step === 'last';
    if (!reachedEnd) stopReason = pageWarning(page, step);
    break;
  }

  // A walk that stopped before passing the in-memory first page stages that page:
  // both are prefixes of the same upstream order.
  if (rows.length < firstPage.length) rows = firstPage;

  const scanComplete = !stopReason && reachedEnd;
  const reachedRowCap = !scanComplete && rows.length >= MAX_SPILLOVER_ROWS;
  if (!scanComplete && !stopReason) {
    if (reachedRowCap) {
      stopReason = `the ${MAX_SPILLOVER_ROWS.toLocaleString('en-US')}-row dataframe cap was reached`;
    } else {
      stopReason = `the ${MAX_SPILLOVER_PAGES}-page walk cap was reached`;
    }
  }

  const walk: SpillWalk<T> = {
    fullRows: applyRowTransforms(rows, input.rowMapper, input.rowFilter),
    pagesFetched,
    reachedRowCap,
    rowsScanned: rows.length,
    scanComplete,
  };
  if (stopReason) walk.stopReason = stopReason;
  return walk;
}

/** Identity of a page by its first row — equal keys on consecutive pages mean `page` was ignored. */
export function firstRowKey(rows: readonly unknown[]): string | undefined {
  return rows.length > 0 ? JSON.stringify(rows[0]) : undefined;
}

/**
 * A page timeout the walk's own budget caused: its timeout was clipped to the
 * budget, or a deadline (the walk's, as `retry_deadline_exceeded`, or the
 * call's) expired across its retries or async-search polls.
 */
function isBudgetTimeout(err: unknown, clippedByBudget: boolean): boolean {
  if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.Timeout) return false;
  const reason = err.data?.reason;
  return clippedByBudget || reason === 'retry_deadline_exceeded' || reason === CALL_DEADLINE_REASON;
}

function formatSpillError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err.length > 0) return err;
  return 'upstream page fetch failed';
}

function getRouteForPath(path: string, filters: Record<string, unknown>): FindRoute {
  return {
    kind: 'get',
    path,
    service: path.replace(/^\/+/, ''),
    filters,
  };
}

/** BrAPI list endpoints return `{data: T[], ...}`. Some omit the wrapper. */
export interface BrapiListResult<T> {
  data?: T[];
  [key: string]: unknown;
}

export function extractRows<T>(result: BrapiListResult<T> | T[]): T[] {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.data)) return result.data;
  return [];
}

/** One list response: its rows, its bounds, and a warning when it also reported an error. */
export interface ListPage<T> {
  note?: string;
  pagination?: BrapiPagination;
  rows: T[];
}

/**
 * Read a list response. A server can answer HTTP 200 with an ERROR status and
 * no list at all: that read failed, and its missing rows prove nothing, so it
 * throws. An ERROR status beside a list keeps the rows and returns a `note`.
 */
export function readList<T>(
  envelope: BrapiEnvelope<BrapiListResult<T> | T[]>,
  connection: RegisteredServer,
  request: string,
): ListPage<T> {
  const { metadata, result } = envelope;
  const page: ListPage<T> = {
    rows: extractRows<T>(result),
    ...(metadata?.pagination && { pagination: metadata.pagination }),
  };
  const reported = reportedErrors(metadata, connection.resolvedAuth);
  if (!reported) return page;
  const upstreamMessage = reported.message;
  if (Array.isArray(result) || Array.isArray(result?.data)) {
    page.note = `The server reported an error with its answer to ${request}, so rows may be missing or unfiltered${upstreamMessage ? `: ${upstreamMessage}` : '.'}`;
    return page;
  }
  throw serviceUnavailable(
    `${request} reported an error without a list${upstreamMessage ? ` — ${upstreamMessage}` : '.'}`,
    {
      reason: 'upstream_error_status',
      ...(upstreamMessage && { upstreamMessage }),
      recovery: {
        hint: 'Read the message from the server, then change the filters or check access before retrying.',
      },
    },
  );
}

/** Pages of one walk repeat the same server message. Say it once. */
export function noteOnce(warnings: string[] | undefined, note: string | undefined): void {
  if (note && warnings && !warnings.includes(note)) warnings.push(note);
}

/**
 * Extract a homogeneous record-row set from a raw BrAPI envelope `result`.
 * Returns the array when `result` is itself a list of objects, or when
 * `result.data` is — covering both bare-array and BrAPI-list-envelope shapes.
 * Returns `null` for non-list shapes (single object, scalar, primitive
 * arrays) so callers — notably `raw_get` / `raw_search` — can skip spillover
 * and pass the upstream payload through unchanged. Empty arrays are list-
 * shaped but carry no rows; the caller uses `length === 0` to decide whether
 * to register a dataframe.
 */
export function extractListRows<T extends Record<string, unknown>>(result: unknown): T[] | null {
  const candidate: unknown[] | null = Array.isArray(result)
    ? result
    : result && typeof result === 'object' && Array.isArray((result as { data?: unknown }).data)
      ? (result as { data: unknown[] }).data
      : null;
  if (candidate === null) return null;
  if (candidate.length === 0) return [];
  const allObjects = candidate.every(
    (row) => typeof row === 'object' && row !== null && !Array.isArray(row),
  );
  return allObjects ? (candidate as T[]) : null;
}

/** Return the input as a non-empty string, or undefined. Used in distribution accessors. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Drop entries from a `synonyms` array that are structurally identical to an
 * entry already kept. Some Breedbase deployments (notably CassavaBase) return
 * each registered synonym repeated 11× per germplasm record — the bloat is
 * purely upstream and carries no information beyond the unique set.
 *
 * Identity is taken via a stable serialization (keys sorted recursively) so
 * that two entries with the same fields but different property insertion
 * order are recognized as duplicates — observed live: CassavaBase emits two
 * key orderings on the same record. Two entries that genuinely differ on
 * any field (e.g. same `synonym` text but different `type`) still hash to
 * distinct keys and are both kept. When no duplicates are present the
 * input row is returned by reference — the helper is allocation-free on
 * the common case.
 */
export function dedupSynonymsByIdentity<T extends Record<string, unknown>>(row: T): T {
  if (!Array.isArray(row.synonyms)) return row;
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const entry of row.synonyms) {
    const key = stableStringify(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  if (out.length === row.synonyms.length) return row;
  return { ...row, synonyms: out };
}

/**
 * Order-invariant `JSON.stringify` for structural identity hashing. Sorts
 * object keys recursively so insertion order doesn't affect the output.
 * Arrays preserve element order — order is semantically meaningful there.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** Return the input as a non-empty string array, or undefined. */
export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return;
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/**
 * Axis interpretation for GeoJSON Point coordinates:
 *   - `spec` — RFC 7946 standard `[lon, lat, alt?]` (default)
 *   - `swapped` — a dialect's declared `[lat, lon, alt?]` Point convention
 *     (e.g. the BrAPI Community Test Server).
 */
export type CoordinateAxisOrder = 'spec' | 'swapped';

/**
 * Extract WGS84 coordinates from a BrAPI v2 record. Modern servers carry
 * coordinates as a GeoJSON Feature (`coordinates.geometry.coordinates =
 * [lon, lat, alt?]`); some legacy and mixed-mode servers also expose
 * top-level `latitude`/`longitude`/`altitude`. Returns `undefined` only
 * when both shapes are missing or malformed. Accepts `unknown` so callers
 * can pass Zod-passthrough rows without an explicit cast.
 *
 * `axisOrder` controls how a GeoJSON `Point.coordinates` array is read.
 * Legacy top-level `latitude`/`longitude` fields are unambiguous by name
 * and are not affected.
 */
export function extractCoordinates(
  record: unknown,
  axisOrder: CoordinateAxisOrder = 'spec',
): { latitude: number; longitude: number; altitude?: number } | undefined {
  if (typeof record !== 'object' || record === null) return;
  const r = record as Record<string, unknown>;
  const geometry = (r.coordinates as { geometry?: unknown } | null | undefined)?.geometry;
  const geoCoords = (geometry as { coordinates?: unknown } | null | undefined)?.coordinates;
  if (Array.isArray(geoCoords) && geoCoords.length >= 2) {
    const [a, b, alt] = geoCoords;
    if (typeof a === 'number' && typeof b === 'number') {
      const isPoint = (geometry as { type?: unknown } | null | undefined)?.type === 'Point';
      const [lon, lat] = axisOrder === 'swapped' && isPoint ? [b, a] : [a, b];
      const result: { latitude: number; longitude: number; altitude?: number } = {
        latitude: lat,
        longitude: lon,
      };
      if (typeof alt === 'number') result.altitude = alt;
      return result;
    }
  }
  const lat = r.latitude;
  const lon = r.longitude;
  if (typeof lat === 'number' && typeof lon === 'number') {
    const result: { latitude: number; longitude: number; altitude?: number } = {
      latitude: lat,
      longitude: lon,
    };
    const alt = r.altitude;
    if (typeof alt === 'number') result.altitude = alt;
    return result;
  }
  return;
}

/**
 * One filter → distribution mapping for `checkFilterMatchRates`. Used to
 * detect upstream servers that silently ignore a filter and return the
 * unfiltered set instead of the requested subset.
 */
export interface FilterMatchCheck {
  /** Compare case-insensitively (default: false). */
  caseInsensitive?: boolean;
  /** Distribution computed from the returned rows for the corresponding field. */
  distribution: Record<string, number>;
  /** Maps two spellings of one value to the same key. Replaces `caseInsensitive`. */
  normalize?: (value: string) => string;
  /** User-facing filter name (e.g. "seasons"). Surfaces in the warning. */
  paramName: string;
  /** Requested values from the agent. Undefined or empty means skip this check. */
  requestedValues: readonly (string | number | boolean)[] | undefined;
  /**
   * Warn when any returned row carries a value outside the requested set.
   * Equality filters should usually set this because one matching row is not
   * enough evidence that the upstream honored the filter.
   */
  requireEveryRowMatch?: boolean;
}

/**
 * Verify that requested filter values appear in the returned distributions.
 * When the upstream silently drops a filter, all requested values miss the
 * distribution — the warning lets the agent (and the user) know the result
 * set may not actually match the query. Skips checks where the distribution
 * is empty (no signal) or where no values were requested.
 */
export function checkFilterMatchRates(
  warnings: string[],
  fullRowCount: number,
  checks: readonly FilterMatchCheck[],
): void {
  if (fullRowCount === 0) return;
  for (const check of checks) {
    if (!check.requestedValues || check.requestedValues.length === 0) continue;
    const distKeys = Object.keys(check.distribution);
    if (distKeys.length === 0) continue;

    const norm = check.normalize ?? ((v: string) => (check.caseInsensitive ? v.toLowerCase() : v));
    const haystack = new Set(distKeys.map(norm));
    const requested = new Set(check.requestedValues.map((v) => norm(String(v))));
    const matched = [...requested].some((v) => haystack.has(v));
    if (matched && check.requireEveryRowMatch) {
      const unexpectedCount = Object.entries(check.distribution).reduce(
        (sum, [value, count]) => (requested.has(norm(value)) ? sum : sum + count),
        0,
      );
      if (unexpectedCount > 0) {
        const sample = distKeys
          .filter((v) => !requested.has(norm(v)))
          .slice(0, 5)
          .join(', ');
        const overflow = distKeys.filter((v) => !requested.has(norm(v))).length > 5 ? ', …' : '';
        warnings.push(
          `Filter '${check.paramName}' requested ${JSON.stringify(check.requestedValues)} but ${unexpectedCount} returned row(s) carried other values (${sample}${overflow}) — the server may not honor this filter.`,
        );
      }
      continue;
    }
    if (matched) continue;

    const sample = distKeys.slice(0, 5).join(', ');
    const overflow = distKeys.length > 5 ? `, …+${distKeys.length - 5} more` : '';
    warnings.push(
      `Filter '${check.paramName}' requested ${JSON.stringify(check.requestedValues)} but no returned row matches — the server may not honor this filter. Observed values: ${sample}${overflow}.`,
    );
  }
}

/**
 * Build a `FilterMatchCheck` for an FK identifier filter — the user's input
 * values are compared against a fresh distribution computed over `fieldName`
 * on the returned rows. Surfaces silently-ignored FK filters as warnings
 * without polluting the public `result.distributions` shape with raw DbId
 * frequencies (which carry no semantic meaning to the agent).
 */
export function fkMatchCheck(
  paramName: string,
  requestedValues: readonly (string | number | boolean)[] | undefined,
  rows: readonly Record<string, unknown>[],
  fieldName: string,
  options: { requireEveryRowMatch?: boolean } = {},
): FilterMatchCheck {
  return {
    paramName,
    requestedValues,
    distribution: computeDistribution(rows, (r) => asString(r[fieldName])),
    ...options,
  };
}

/**
 * Generate `FilterMatchCheck` entries for every key in `extraFilters` that
 * can be cross-referenced against a top-level column on the returned rows.
 * Catches the wrong-results class of bug where the agent passes a filter the
 * upstream silently ignores (e.g. `locationName` on `/studies` — not a valid
 * filter key, server returns the unfiltered baseline). The named-param
 * verification path treats requested values as authoritative; this helper
 * extends that same check across `extraFilters` so the post-hoc validator
 * runs uniformly regardless of how the filter entered the call.
 *
 * Column inference is intentionally narrow — exact match, then a trailing-`s`
 * strip (`locationDbIds → locationDbId`, `locationNames → locationName`).
 * Keys that don't resolve to a column, or whose column holds no string value
 * on any returned row (an array of IDs, an object, a number, null throughout),
 * produce a single grouped warning ("could not verify these extraFilters
 * keys: …") so the agent knows the trace can't speak to whether they were
 * honored — `checkFilterMatchRates` skips an empty distribution silently.
 */
export function buildExtraFilterChecks(
  extraFilters: Record<string, unknown> | undefined,
  rows: readonly Record<string, unknown>[],
  warnings: string[],
): FilterMatchCheck[] {
  if (!extraFilters) return [];
  const checks: FilterMatchCheck[] = [];
  const unverified: string[] = [];
  const sample = rows[0];
  for (const [key, value] of Object.entries(extraFilters)) {
    if (value == null) continue;
    const requested = toRequestedValues(value);
    if (!requested) continue;
    const field = sample ? inferRowField(key, sample) : undefined;
    const distribution = field ? computeDistribution(rows, (r) => asString(r[field])) : undefined;
    if (!distribution || Object.keys(distribution).length === 0) {
      unverified.push(key);
      continue;
    }
    checks.push({
      paramName: `extraFilters.${key}`,
      requestedValues: requested,
      distribution,
      caseInsensitive: true,
      requireEveryRowMatch: true,
    });
  }
  if (unverified.length > 0) {
    warnings.push(
      `Could not verify these extraFilters keys against returned rows: ${unverified.map((k) => `'${k}'`).join(', ')}. The server may have silently ignored them — check brapi_describe_filters for the valid filter keys on this endpoint.`,
    );
  }
  return checks;
}

function toRequestedValues(value: unknown): readonly (string | number | boolean)[] | undefined {
  const candidates = Array.isArray(value) ? value : [value];
  const scalars = candidates.filter(
    (v): v is string | number | boolean =>
      typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
  );
  return scalars.length > 0 ? scalars : undefined;
}

function inferRowField(filterKey: string, sample: Record<string, unknown>): string | undefined {
  if (filterKey in sample) return filterKey;
  if (filterKey.endsWith('s')) {
    const candidate = filterKey.slice(0, -1);
    if (candidate in sample) return candidate;
  }
  return;
}

export interface RefinementHintOptions {
  /**
   * Filter parameter names available on the calling tool. Used to suggest
   * concrete narrowers when no distribution has enough cardinality to
   * pick a specific value. Skipped when omitted.
   */
  availableFilters?: readonly string[];
  /** Text-ranked previews retain unranked context in the table. */
  textMatchCount?: number;
}

/**
 * Compose a refinement hint from where a `find_*` call's matched rows ended up.
 * With every matched row in a complete dataframe, the hint points there: SQL
 * narrows the set without a re-pull. With a truncated dataframe, or a scan that
 * stopped short of the upstream total, it suggests narrowing the filters — the
 * highest-cardinality distribution's top value, else the tool's filter names.
 * Returns undefined when `results[]` holds every matched row of a complete
 * scan, a zero-match scan included. Never suggests raising `loadLimit`: it
 * bounds `results[]`, not how much of the upstream set is scanned or staged.
 */
export function buildRefinementHint(
  spill: Pick<MaybeSpillResult<unknown>, 'dataframe' | 'fullRows' | 'scanComplete'>,
  distributions: Record<string, Record<string, number>>,
  options: RefinementHintOptions = {},
): string | undefined {
  const { dataframe } = spill;
  if (!dataframe && spill.scanComplete) return;
  let best: { field: string; topValue: string; count: number; cardinality: number } | undefined;
  for (const [field, counts] of Object.entries(distributions)) {
    const entries = Object.entries(counts).sort(([, a], [, b]) => b - a);
    if (entries.length < 2) continue;
    const top = entries[0];
    if (!top) continue;
    const [topValue, count] = top;
    if (!best || entries.length > best.cardinality) {
      best = { field, topValue, count, cardinality: entries.length };
    }
  }
  if (dataframe && !dataframe.truncated) {
    const example = best
      ? ` — the ${best.field} distribution spans ${best.cardinality} values, and \`${best.topValue}\` covers ${best.count} row(s)`
      : '';
    const label = options.textMatchCount === undefined ? 'matched' : 'fetched';
    return `All ${spill.fullRows.length} ${label} rows are in dataframe \`${dataframe.tableName}\`: narrow them there with brapi_dataframe_query rather than re-pulling${example}.`;
  }
  const where = dataframe
    ? `Dataframe \`${dataframe.tableName}\` is partial`
    : 'Unscanned upstream rows may still match';
  const lead = `${where}: the scan stopped before the upstream total (see warnings). Narrow the filters`;
  if (best) {
    return `${lead} — the ${best.field} distribution spans ${best.cardinality} values, and narrowing to \`${best.topValue}\` would cut to ~${best.count} row(s).`;
  }
  if (options.availableFilters && options.availableFilters.length > 0) {
    return `${lead} — try ${options.availableFilters.map((f) => `\`${f}\``).join(', ')}.`;
  }
  return `${lead}.`;
}

/**
 * Inline JSON over this many characters renders as a `<N keys, Xkb — …>`
 * placeholder instead of the raw stringified value. Picked to keep a single
 * bulleted row under one display line while still showing small objects
 * (`{traitDbId: "...", traitName: "..."}`) inline. Rendering every oversized
 * value in full is not an option at the row scale these helpers run at — a
 * `loadLimit`-sized page of GeoJSON-heavy rows reaches megabytes, and
 * `content[]` carries it a second time on top of `structuredContent`.
 */
const MAX_INLINE_JSON = 240;

/**
 * Render a value for the row/line passthrough surface. Scalars are stringified
 * via `String(value)`; objects/arrays are JSON-encoded and replaced with a
 * size-aware placeholder when they exceed {@link MAX_INLINE_JSON}.
 *
 * When the caller's result spilled, the placeholder names the dataframe rather
 * than `structuredContent`. That matters for correctness, not just wording:
 * the dataframe stores the value untruncated (object-shaped columns register
 * as DuckDB `JSON` and round-trip through `JSON.stringify`), and
 * `brapi_dataframe_query` reaches it from a content-only client — which
 * `structuredContent` never does. Callers whose rows are not in a dataframe
 * (the `get_*` detail tools, `get_germplasm`'s parent/attribute companions)
 * must pass nothing: pointing those at a dataframe would name a table that
 * does not contain the record.
 */
function renderPassthroughValue(value: unknown, dataframe?: DataframeHandle): string {
  if (typeof value !== 'object') return prose(value);
  const json = JSON.stringify(value);
  if (json.length <= MAX_INLINE_JSON) return prose(json);
  const kb = (json.length / 1024).toFixed(1);
  const size = Array.isArray(value)
    ? `${value.length} entries`
    : `${Object.keys(value as Record<string, unknown>).length} keys`;
  const where = dataframe
    ? `query \`${dataframe.tableName}\` via brapi_dataframe_query`
    : 'see structuredContent';
  return `<${size}, ${kb}KB — ${where}>`;
}

/**
 * Collect `key=value` strings for every top-level key in a passthrough row
 * that was not explicitly rendered by the caller. Ensures format() /
 * structuredContent parity — server fields beyond the declared schema are
 * still emitted to text-only clients (Claude Desktop sees content[] only).
 * Large nested objects (over `MAX_INLINE_JSON` chars when stringified) collapse
 * to a size-aware placeholder.
 *
 * `dataframe` is the calling `find_*` result's handle, when it spilled — the
 * rows rendered inline are a prefix of the rows it holds, so the placeholder
 * can name it as the retrieval path. Omit it for records the dataframe does
 * not contain.
 */
export function collectPassthroughParts(
  row: Record<string, unknown>,
  renderedKeys: ReadonlySet<string>,
  dataframe?: DataframeHandle,
): string[] {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    if (renderedKeys.has(key) || value === undefined || value === null) continue;
    parts.push(`${prose(key)}=${renderPassthroughValue(value, dataframe)}`);
  }
  return parts;
}

/**
 * Append `- **key:** value` lines for every top-level key in a passthrough
 * record that was not explicitly rendered. Companion to
 * `collectPassthroughParts` for detail-view (get_*) tools that use a
 * line-per-field layout instead of bullet-part lists. Honors the same inline
 * JSON cap.
 *
 * Takes no dataframe: its three callers (`get_study`, `get_germplasm`,
 * `get_image`) fetch a single record by ID and never register one, so an
 * oversized field on those tools still resolves only to `structuredContent`.
 * Re-calling the sibling `get_*` tool is not a recovery path for a `find_*`
 * row either — that lands back on this helper and re-renders the same
 * placeholder. Closing that gap needs a mechanism these helpers do not have
 * (see the `outline-on-overflow` technique, which suits the single-document
 * shape of the `get_*` tools).
 */
export function appendPassthroughLines(
  lines: string[],
  record: Record<string, unknown>,
  renderedKeys: ReadonlySet<string>,
): void {
  for (const [key, value] of Object.entries(record)) {
    if (renderedKeys.has(key) || value === undefined || value === null) continue;
    lines.push(`- **${prose(key)}:** ${renderPassthroughValue(value)}`);
  }
}

export type { BrapiEnvelope, BrapiPagination, ResolvedAuth, ServerConfig };
