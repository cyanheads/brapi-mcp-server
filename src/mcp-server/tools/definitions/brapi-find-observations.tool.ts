/**
 * @fileoverview `brapi_find_observations` — pull observation records filtered
 * by study, germplasm, variable, season, or observation unit. Matches the
 * find_* pattern: paged single pull capped at loadLimit, distributions across
 * variable/study/germplasm/level, dataframe spillover when loadLimit or the
 * inline byte budget cuts results[] short of the matched rows.
 *
 * @module mcp-server/tools/definitions/brapi-find-observations.tool
 */

import { type Context, type HandlerContext, tool, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  type McpError,
  requestCancelled,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig, type ServerConfig } from '@/config/server-config.js';
import {
  type BrapiClient,
  callDeadlineAt,
  getBrapiClient,
  isDialectAllDropped,
} from '@/services/brapi-client/index.js';
import {
  type BrapiDialect,
  prefersEmbeddedObservations,
  resolveDialect,
} from '@/services/brapi-dialect/index.js';
import { getCanvasBridge } from '@/services/canvas-bridge/index.js';
import { DISCOVERY_NOT_FOUND_ERROR } from '@/services/capability-registry/capability-registry.js';
import { getCapabilityRegistry } from '@/services/capability-registry/index.js';
import type { RegisteredServer } from '@/services/server-registry/index.js';
import {
  AliasInput,
  appliedFindFilters,
  applyDialectFiltersOrFail,
  asString,
  type BrapiListResult,
  buildExtraFilterChecks,
  buildRefinementHint,
  checkFilterMatchRates,
  collectPassthroughParts,
  companionRequestOptions,
  computeDistribution,
  DataframeHandleSchema,
  DistributionOmitted,
  dialectRowMapper,
  discloseInlineTrim,
  ExtraFiltersInput,
  extractRows,
  type FinderCollection,
  type FindRoute,
  fkMatchCheck,
  InlineTrimEnrichment,
  type LoadedRows,
  LoadLimitInput,
  loadInitialFindPage,
  MAX_SPILLOVER_PAGES,
  MAX_SPILLOVER_ROWS,
  maybeSpill,
  mergeFilters,
  NonBlankString,
  renderAdvisoryTrailer,
  renderAppliedFiltersTrailer,
  renderDataframeHandle,
  renderDistributions,
  renderFindHeader,
  renderMoreRowsLine,
  renderWarningsTrailer,
  requireRegisteredConnection,
  resolveFindRoute,
  stagedDataframeNotice,
  summarizeDistributions,
} from '../shared/find-helpers.js';
import { literal } from '../shared/markdown-literals.js';
import {
  collectEmbeddedObservations,
  describeError,
  type RawObservationRow,
  recoverableObservationError,
  seasonLabel,
} from '../shared/observations.js';
import { paginationBound } from '../shared/pagination.js';

const ObservationRowSchema = z
  .object({
    observationDbId: z.string().nullish().describe('Server-side identifier for the observation.'),
    observationUnitDbId: z
      .string()
      .nullish()
      .describe('FK to the observation unit (plot / plant / sample) that carries the measurement.'),
    observationUnitName: z.string().nullish().describe('Display name of the observation unit.'),
    observationVariableDbId: z
      .string()
      .nullish()
      .describe('FK to the observation variable (trait) measured.'),
    observationVariableName: z
      .string()
      .nullish()
      .describe('Display name of the observation variable.'),
    studyDbId: z.string().nullish().describe('FK to the study the observation belongs to.'),
    studyName: z.string().nullish().describe('Display name of the study.'),
    germplasmDbId: z
      .string()
      .nullish()
      .describe('FK to the germplasm the observation was taken on.'),
    germplasmName: z.string().nullish().describe('Display name of the germplasm.'),
    observationLevel: z.string().nullish().describe('Unit level — e.g. "plot", "plant", "field".'),
    season: z
      .union([
        z.string().describe('Season identifier as a flat string (older BrAPI servers).'),
        z
          .object({})
          .passthrough()
          .describe(
            'BrAPI v2.1 season object — seasonDbId, year, season, or seasonName; fields vary by server.',
          ),
        z.null().describe('Field present but null on the upstream.'),
      ])
      .optional()
      .describe('Season as a flat string or a structured object, depending on the server.'),
    value: z
      .string()
      .nullish()
      .describe('Recorded measurement value (stringified per BrAPI spec).'),
    observationTimeStamp: z.string().nullish().describe('ISO 8601 timestamp of the observation.'),
    collector: z.string().nullish().describe('Name or ID of the person who collected the value.'),
    uploadedBy: z.string().nullish().describe('Name or ID of the user who uploaded the record.'),
  })
  .passthrough()
  .describe('One BrAPI observation record.');

const OutputSchema = z.object({
  alias: z.string().describe('Connection alias the call used.'),
  results: z
    .array(ObservationRowSchema)
    .describe(
      'Leading matched observation rows, up to loadLimit and a 24,000-byte budget, whichever binds first.',
    ),
  hasMore: z.boolean().describe('True when more rows exist beyond the returned set.'),
  distributions: z
    .object({
      observationVariableName: z
        .record(z.string(), z.number())
        .describe('Variable name → count of observations for that trait.'),
      studyName: z
        .record(z.string(), z.number())
        .describe('Study name → count of observations in that study.'),
      germplasmName: z
        .record(z.string(), z.number())
        .describe('Germplasm name → count of observations on that germplasm.'),
      observationLevel: z
        .record(z.string(), z.number())
        .describe('Unit level (plot / plant / field) → count of observations at that level.'),
      season: z
        .record(z.string(), z.number())
        .describe('Season label → count of observations in that season.'),
    })
    .describe('20 most frequent values per field across fetched matches.'),
  distributionOmitted: DistributionOmitted,
  dataframe: DataframeHandleSchema.optional().describe(
    'The matched rows, staged as a dataframe when results[] holds fewer.',
  ),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * Upstream observation totals above this threshold trigger the preflight
 * bail-out: the bulk pull is skipped and the user is told to narrow the
 * query. Empirically, CassavaBase unanchored observation queries above
 * ~5k rows stall past the default request timeout.
 */
const PREFLIGHT_BULK_THRESHOLD = 5_000;

const OBSERVATION_PREFLIGHT_RECOVERY =
  'Narrow with `studies`, `trials`, `observationUnits`, or `observations`. To discover contributing study IDs where supported, call `brapi_germplasm_performance` for the target germplasm and use its `studyDbIds` to retry.';

const SERVER_TO_USER: Record<string, string> = {
  // Plurals — BrAPI v2.1 spec, used by the `spec` dialect.
  studyDbIds: 'studies',
  germplasmDbIds: 'germplasm',
  observationVariableDbIds: 'variables',
  observationUnitDbIds: 'observationUnits',
  observationDbIds: 'observations',
  seasonDbIds: 'seasons',
  programDbIds: 'programs',
  trialDbIds: 'trials',
  observationLevels: 'observationLevels',
  // Singulars — emitted by SGN-family dialects (cassavabase, etc.).
  studyDbId: 'studies',
  germplasmDbId: 'germplasm',
  observationVariableDbId: 'variables',
  observationUnitDbId: 'observationUnits',
  observationDbId: 'observations',
  seasonDbId: 'seasons',
  programDbId: 'programs',
  trialDbId: 'trials',
  observationLevel: 'observationLevels',
  // Range scalars — same on the wire either way.
  observationTimeStampRangeStart: 'timestampFrom',
  observationTimeStampRangeEnd: 'timestampTo',
};

const CalendarDay = z.iso.date();
const Instant = z.iso.datetime({ offset: true });
const TIMESTAMP_HINT =
  'Use an ISO 8601 date or date-time, for example 2024-02-29 or 2024-02-29T10:30:00Z.';
/** Date, time, seconds, offset hours and offset minutes. SGN appends Z after an offset, so the offset wins. */
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(?:Z|([+-]\d{2})(?::?(\d{2}))?Z?)?$/i;

/**
 * Epoch milliseconds of a date bound or a row's timestamp. A missing zone is
 * UTC on every host. The calendar and clock ranges are checked on the canonical form.
 */
function observationTime(value: unknown, endOfDay = false): number | undefined {
  if (typeof value !== 'string') return;
  if (CalendarDay.safeParse(value).success) return Date.parse(value) + (endOfDay ? 86_399_999 : 0);
  const [, day, time, seconds = ':00', hours, minutes = '00'] = TIMESTAMP.exec(value) ?? [];
  const instant = `${day}T${time}${seconds}${hours ? `${hours}:${minutes}` : 'Z'}`;
  return day && Instant.safeParse(instant).success ? Date.parse(instant) : undefined;
}

const DAY_MS = 86_400_000;
const FIRST_DAY = Date.parse('0001-01-01');
const LAST_DAY = Date.parse('9999-12-31');

/**
 * Whole-day bounds for a dialect with `observationDayBounds`: one day wider on
 * each side, since a server's day can differ from the UTC day, and always a
 * pair, since one bound alone is ignored.
 */
function dayBounds(from: number | undefined, to: number | undefined) {
  const day = (time: number) =>
    new Date(Math.min(Math.max(time, FIRST_DAY), LAST_DAY)).toISOString().slice(0, 10);
  return {
    observationTimeStampRangeStart: day(from === undefined ? FIRST_DAY : from - DAY_MS),
    observationTimeStampRangeEnd: day(to === undefined ? LAST_DAY : to + DAY_MS),
  };
}

const TimestampInput = NonBlankString.refine(
  (value) => observationTime(value) !== undefined,
  TIMESTAMP_HINT,
).optional();

const InputSchema = z.object({
  alias: AliasInput,
  studies: z.array(NonBlankString).optional().describe('Filter by studyDbIds.'),
  germplasm: z.array(NonBlankString).optional().describe('Filter by germplasmDbIds.'),
  variables: z.array(NonBlankString).optional().describe('Filter by observationVariableDbIds.'),
  observationUnits: z.array(NonBlankString).optional().describe('Filter by observationUnitDbIds.'),
  observations: z.array(NonBlankString).optional().describe('Filter by observationDbIds.'),
  seasons: z.array(NonBlankString).optional().describe('Filter by seasonDbIds (e.g. "2022").'),
  programs: z.array(NonBlankString).optional().describe('Filter by programDbIds.'),
  trials: z.array(NonBlankString).optional().describe('Filter by trialDbIds.'),
  observationLevels: z
    .array(NonBlankString)
    .optional()
    .describe('Observation unit level (plot, plant, field, etc.).'),
  timestampFrom: TimestampInput.describe(
    'Inclusive ISO 8601 lower bound. Dates and times without offsets use UTC.',
  ),
  timestampTo: TimestampInput.describe(
    'Inclusive ISO 8601 upper bound. A date includes its entire UTC day.',
  ),
  loadLimit: LoadLimitInput,
  extraFilters: ExtraFiltersInput,
});

export const brapiFindObservations = tool('brapi_find_observations', {
  description:
    'Pull observation records filtered by study, germplasm, variable, season, or observation unit. SGN/Breedbase uses advertised embedded units for study or germplasm scopes. Other GET observation queries without a study, trial, observation unit, or observation anchor run a one-row count probe and skip the bulk pull when the probe fails or reports more than 5,000 rows. results[] holds the leading matches up to loadLimit and a 24,000-byte budget; when those bounds cut it short, read the staged dataframe with brapi_dataframe_describe and brapi_dataframe_query (SQL).',
  annotations: { readOnlyHint: true, openWorldHint: true },
  errors: [
    {
      reason: 'upstream_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'An uncaught BrAPI data request answered HTTP 404',
      recovery:
        'Check brapi_server_info for supported endpoints and verify the requested identifiers before retrying brapi_find_observations.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'An uncaught BrAPI data request exhausted retries after HTTP 429',
      recovery:
        'Wait before retrying brapi_find_observations; reduce concurrent requests to this BrAPI server.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'missing_find_route',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither the GET list nor a usable POST search route is advertised',
      recovery: 'Check brapi_server_info and choose a connection advertising this finder endpoint.',
      thrownBy: 'service',
    },
    {
      reason: 'search_endpoint_disabled',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Only a POST search route marked unusable by the active dialect is advertised',
      recovery: 'Choose a connection with a supported GET route or a usable POST search endpoint.',
      thrownBy: 'service',
    },
    {
      reason: 'unknown_alias',
      code: JsonRpcErrorCode.NotFound,
      when: 'No connection is registered under the requested alias, and the server has no base URL configured for it to connect on first use',
      recovery:
        'Run brapi_connect with this alias and a `baseUrl`, or pass an alias the brapi_connect `alias` field lists as built-in or operator-configured, before calling brapi_find_observations.',
      thrownBy: 'service',
    },
    {
      reason: 'auth_token_exchange_failed',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Connecting the alias on first use, the SGN or OAuth token exchange against the BrAPI /token endpoint failed',
      recovery:
        'Ask the operator to check the credentials configured for this alias and that the server exposes /token.',
      thrownBy: 'service',
    },
    {
      reason: 'auth_no_access_token',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Connecting the alias on first use, the token endpoint answered without returning an access token',
      recovery:
        'Ask the operator to check that the credentials configured for this alias are valid and that the upstream IdP issues access tokens for this grant.',
      thrownBy: 'service',
    },
    DISCOVERY_NOT_FOUND_ERROR,
    {
      reason: 'capability_discovery_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Neither /serverinfo nor /calls listed any call, and at least one of them timed out, was unreachable, or answered 429 or a 5xx other than 501, so nothing was cached',
      recovery:
        'The BrAPI server is slow or unreachable right now. Retry brapi_find_observations in a minute; if it keeps failing, the server may be down.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'The BrAPI server answered HTTP 401: it requires credentials, or rejected the ones sent',
      recovery:
        'Use an alias with a configured login or ask the operator to configure credentials for this alias, then retry brapi_find_observations.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The BrAPI server answered HTTP 403: the credentials sent, or their absence, lack access',
      recovery:
        'Use an alias with access or ask the operator to check the permissions for this alias, then retry brapi_find_observations.',
      thrownBy: 'service',
    },
    {
      reason: 'alias_base_url_invalid',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The base URL configured on the server for this alias is not an absolute http(s) URL, or carries credentials, a query string or a fragment',
      recovery:
        'Ask the operator to set the base URL configured for this alias to an absolute http(s) URL, then retry brapi_find_observations.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_base_url_unset',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'A login is configured on the server for this alias, but no base URL',
      recovery:
        'Ask the operator to set the base URL for this alias, then retry brapi_find_observations.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_login_invalid',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'This alias has an incomplete login, multiple logins or credentials that cannot be sent in a header',
      recovery:
        'Ask the operator to keep one valid login for this alias, then retry brapi_find_observations.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'private_address_blocked',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The base URL configured for this alias, or its token URL, is on a private or reserved address this server may not reach',
      recovery:
        'Ask the operator to point this alias at a publicly routable host, or to allow private addresses on this server, then retry brapi_find_observations.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'all_filters_dropped',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The unsupported filters leave no scope for the upstream request. Local filters cannot narrow that read.',
      recovery:
        'Drop the unsupported filters and rescope by germplasm, variables, observationUnits, observations, seasons, programs, or trials — these filter paths are honored on the active dialect.',
      thrownBy: 'service',
    },
  ] as const,
  input: InputSchema,
  inputAliases: {
    studyDbId: 'studies',
    studyDbIds: 'studies',
    germplasmDbId: 'germplasm',
    germplasmDbIds: 'germplasm',
    observationVariableDbId: 'variables',
    observationVariableDbIds: 'variables',
    observationUnitDbId: 'observationUnits',
    observationUnitDbIds: 'observationUnits',
    observationDbId: 'observations',
    observationDbIds: 'observations',
    seasonDbId: 'seasons',
    seasonDbIds: 'seasons',
    programDbId: 'programs',
    programDbIds: 'programs',
    trialDbId: 'trials',
    trialDbIds: 'trials',
    observationTimeStampRangeStart: 'timestampFrom',
    observationTimeStampRangeEnd: 'timestampTo',
  },
  output: OutputSchema,

  // Agent-facing success-path context: pagination totals, the exact filter map
  // sent to the server, guidance when the result set is large, and empty-result
  // notices. Populated via ctx.enrich() so it reaches both structuredContent
  // and the content[] trailer without living in the domain return.
  enrichment: {
    totalCount: z
      .number()
      .int()
      .nonnegative()
      .describe(
        'Upstream observation total, or the matched observations collected on embedded-unit and client-filtered routes; warnings disclose incomplete scans.',
      ),
    returnedCount: z.number().int().nonnegative().describe('Length of results[].'),
    appliedFilters: z
      .record(z.string(), z.unknown())
      .describe(
        'Upstream filter map, or separate upstreamRequests and clientSide criteria when rows are also checked here.',
      ),
    refinementHint: z
      .string()
      .optional()
      .describe('Suggested refinement when the result set is large.'),
    ...InlineTrimEnrichment,
    warnings: z
      .array(z.string())
      .describe('Advisory messages (filter overrides, partial data, capability gaps).'),
  },

  enrichmentTrailer: {
    refinementHint: { render: renderAdvisoryTrailer },
    appliedFilters: { render: renderAppliedFiltersTrailer(SERVER_TO_USER) },
    warnings: { render: renderWarningsTrailer },
  },

  handler: (input, ctx) => findObservations(input, ctx, false),

  format: (result) => {
    const lines: string[] = [];
    lines.push(
      renderFindHeader({
        noun: 'observations',
        alias: result.alias,
        returnedCount: result.results.length,
        dataframe: result.dataframe,
      }),
    );
    lines.push('');
    const moreRows = renderMoreRowsLine(result);
    if (moreRows) lines.push(moreRows, '');
    lines.push('## Distributions');
    lines.push(
      renderDistributions(result.distributions, result.dataframe, result.distributionOmitted) ||
        '_No values to summarize._',
    );
    lines.push('');
    lines.push(renderObservationsRows(result));
    if (result.dataframe) {
      lines.push('');
      lines.push('## Dataframe handle');
      lines.push(...renderDataframeHandle(result.dataframe));
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** Run the single-source finder or collect its matched rows for federation. */
export function findObservations(
  input: z.output<typeof InputSchema>,
  ctx: HandlerContext<'unknown_alias' | 'all_filters_dropped'>,
  collectOnly: true,
): Promise<FinderCollection>;
export function findObservations(
  input: z.output<typeof InputSchema>,
  ctx: HandlerContext<'unknown_alias' | 'all_filters_dropped'>,
  collectOnly: false,
): Promise<Output>;
export async function findObservations(
  input: z.output<typeof InputSchema>,
  ctx: HandlerContext<'unknown_alias' | 'all_filters_dropped'>,
  collectOnly: boolean,
): Promise<Output | FinderCollection> {
  const capabilities = getCapabilityRegistry();
  const client = getBrapiClient();
  const bridge = getCanvasBridge();
  const config = getServerConfig();

  const warnings: string[] = [];
  const merged = mergeFilters(
    {
      studyDbIds: input.studies,
      germplasmDbIds: input.germplasm,
      observationVariableDbIds: input.variables,
      observationUnitDbIds: input.observationUnits,
      observationDbIds: input.observations,
      seasonDbIds: input.seasons,
      programDbIds: input.programs,
      trialDbIds: input.trials,
      observationLevels: input.observationLevels,
      observationTimeStampRangeStart: input.timestampFrom,
      observationTimeStampRangeEnd: input.timestampTo,
    },
    input.extraFilters,
    warnings,
  );

  const from = observationTime(merged.observationTimeStampRangeStart);
  const to = observationTime(merged.observationTimeStampRangeEnd, true);
  if (
    (merged.observationTimeStampRangeStart !== undefined && from === undefined) ||
    (merged.observationTimeStampRangeEnd !== undefined && to === undefined)
  ) {
    throw validationError(TIMESTAMP_HINT);
  }
  const exactRange = {
    ...(from !== undefined && { observationTimeStampRangeStart: new Date(from).toISOString() }),
    ...(to !== undefined && { observationTimeStampRangeEnd: new Date(to).toISOString() }),
  };
  Object.assign(merged, exactRange);

  const connection = await requireRegisteredConnection(ctx, input.alias);

  const capabilityLookup: { auth?: typeof connection.resolvedAuth } = {};
  if (connection.resolvedAuth) capabilityLookup.auth = connection.resolvedAuth;
  const profile = await capabilities.profile(connection.baseUrl, ctx, capabilityLookup);

  const dialect = await resolveDialect(connection, ctx, capabilityLookup);

  if (input.germplasm?.length && Object.hasOwn(merged, 'germplasmDbId')) {
    delete merged.germplasmDbId;
    warnings.push('extraFilters.germplasmDbId was overridden by the named germplasm filter.');
  }
  const hasTimeRange = from !== undefined || to !== undefined;
  const checkTimes = hasTimeRange && dialect.observationDayBounds === true;
  /** The merged filters as this server reads them. */
  const requested = checkTimes ? { ...merged, ...dayBounds(from, to) } : merged;
  const studyIds = scopeIds(merged.studyDbIds ?? merged.studyDbId);
  const germplasmIds = scopeIds(merged.germplasmDbIds ?? merged.germplasmDbId);
  const embeddedRoute =
    prefersEmbeddedObservations(dialect, profile.supported) &&
    (studyIds.length > 0 || germplasmIds.length > 0);
  const fallbackGermplasm =
    !embeddedRoute && germplasmIds.length ? new Set(germplasmIds) : undefined;
  const adapted = embeddedRoute
    ? { filters: requested, requiresEscalation: false }
    : applyDialectFiltersOrFail(ctx, dialect, 'observations', requested, warnings, SERVER_TO_USER);
  const filters = adapted.filters;
  const hasAnchor = [
    'studyDbId',
    'studyDbIds',
    'trialDbId',
    'trialDbIds',
    'observationUnitDbId',
    'observationUnitDbIds',
    'observationDbId',
    'observationDbIds',
  ].some((key) => scopeIds(filters[key]).length > 0);
  const route: FindRoute = embeddedRoute
    ? { kind: 'get', path: '/observationunits', service: 'observationunits', filters }
    : resolveFindRoute({
        profile,
        dialect,
        endpoint: 'observations',
        filters,
        searchBody: requested,
        warnings,
        ...(!hasAnchor && { getFanoutPreflightMaxTotal: PREFLIGHT_BULK_THRESHOLD }),
        ...(adapted.requiresEscalation ? { requiresEscalation: true } : {}),
      });

  const loadLimit = input.loadLimit ?? config.loadLimit;
  const normalizeRow = dialectRowMapper<Record<string, unknown>>(dialect, 'observations');
  const loadObservations = (pageSize: number) =>
    loadInitialFindPage<Record<string, unknown>>(
      client,
      connection,
      route,
      pageSize,
      ctx,
      normalizeRow ? { normalizeRow } : {},
    );

  /**
   * Danger pattern: querying `/observations` without one of the four
   * anchors (study, trial, observation-unit, observation). On large
   * servers (CassavaBase, T3) any unanchored variant —
   * `?germplasmDbId=X`, `?observationVariableDbId=X`, `?seasonDbId=X`,
   * or a bare `/observations` — joins across the full observations
   * table and stalls past the request timeout. Probe with `pageSize=1`
   * using companion-call options (short timeout, zero retries) so a
   * stalled count operation surfaces as a single warning instead of
   * pinning the response. Outcomes:
   *   1. probe stalls/fails → warn and skip the bulk pull entirely
   *   2. probe returns a count above the threshold → warn, return only
   *      the preflight page's rows (one, unless the upstream ignored pageSize)
   *   3. probe returns a count under the threshold → fall through to
   *      the normal bulk pull
   *
   * Empirically verified on cassavabase.org/brapi/v2:
   *   - `?germplasmDbId=X`              alone: timeout (>60 s)
   *   - `?observationVariableDbId=X`    alone: timeout (>60 s)
   *   - bare `/observations`                  : timeout (>30 s)
   *   - `?studyDbId=X` (anchored)             : ~15 s OK
   */
  let firstPage: Awaited<ReturnType<typeof loadObservations>> | undefined;
  let bulkPullSkipped = false;
  let embeddedPartial = false;
  let undated = 0;
  const undatedIds = new Set<string>();
  /** Check one row against the exact bounds. A row whose time can't be read is counted once and left out. */
  const inTimeRange = (row: { observationDbId?: unknown; observationTimeStamp?: unknown }) => {
    if (!hasTimeRange) return true;
    const time = observationTime(row.observationTimeStamp);
    if (time === undefined) {
      const id = asString(row.observationDbId);
      if (!id || !undatedIds.has(id)) undated++;
      if (id) undatedIds.add(id);
      return false;
    }
    return (from === undefined || time >= from) && (to === undefined || time <= to);
  };
  const embeddedRequests: Record<string, unknown>[] = [];
  if (embeddedRoute) {
    const rows: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    const anchors = studyIds.length ? studyIds : germplasmIds;
    const key = studyIds.length ? 'studyDbIds' : 'germplasmDbIds';
    const deadline = callDeadlineAt(ctx, config.callDeadlineMs);
    let pagesFetched = 0;
    let next = 0;
    let failure: McpError | undefined;
    const claimPage = () => {
      if (pagesFetched >= MAX_SPILLOVER_PAGES) return false;
      pagesFetched++;
      return true;
    };
    while (
      next < anchors.length &&
      rows.length < MAX_SPILLOVER_ROWS &&
      pagesFetched < MAX_SPILLOVER_PAGES
    ) {
      if (next > 0 && Date.now() >= deadline) break;
      const width = Math.min(config.maxConcurrentRequests, MAX_SPILLOVER_PAGES - pagesFetched);
      const batch = anchors.slice(next, next + width);
      const pulls = await Promise.allSettled(
        batch.map(async (id) => {
          const filters = studyIds.length
            ? { ...requested, studyDbIds: [id] }
            : { germplasmDbIds: [id] };
          const notes: string[] = [];
          const pull = await collectEmbeddedObservations({
            client,
            connection,
            config,
            ctx,
            dialect,
            filters,
            loadLimit: MAX_SPILLOVER_ROWS - rows.length,
            claimPage,
            warnings: notes,
            keep(row) {
              return (
                !seen.has(row.observationDbId ?? '') &&
                matchesEmbeddedObservation(row, merged) &&
                inTimeRange(row)
              );
            },
          });
          return { pull, notes };
        }),
      );
      if (ctx.signal.aborted)
        throw requestCancelled('Observation collection cancelled by the caller.');
      next += batch.length;
      for (const [i, outcome] of pulls.entries()) {
        const id = batch[i];
        if (outcome.status === 'rejected') {
          const error: unknown = outcome.reason;
          if (!recoverableObservationError(error)) throw error;
          failure ??= error;
          embeddedPartial = true;
          warnings.push(
            `Failed to read ${key} '${id}' (${describeError(error)}). Retry this ID separately.`,
          );
          continue;
        }
        const { pull, notes } = outcome.value;
        embeddedRequests.push(pull.appliedFilters);
        warnings.push(...notes);
        let partial = !!pull.truncation;
        for (const row of pull.rawRows) {
          if (row.observationDbId && seen.has(row.observationDbId)) continue;
          if (rows.length >= MAX_SPILLOVER_ROWS) {
            partial = true;
            break;
          }
          if (row.observationDbId) seen.add(row.observationDbId);
          rows.push(normalizeRow ? normalizeRow(row) : row);
        }
        if (partial) {
          embeddedPartial = true;
          warnings.push(
            `Incomplete ${key} '${id}'. Retry this ID separately with narrower filters.`,
          );
        }
      }
    }
    if (!embeddedRequests.length && failure) throw failure;
    if (next < anchors.length) {
      embeddedPartial = true;
      warnings.push(
        `Collection budget exhausted. Retry unprocessed ${key}: ${JSON.stringify(anchors.slice(next))}.`,
      );
    }
    firstPage = {
      rows,
      hasMore: false,
      pagesFetched,
      ...(!embeddedPartial && { totalCount: rows.length }),
    };
  }
  if (!embeddedRoute && !hasAnchor && route.kind === 'get' && !route.fanout) {
    const probe = await probeObservationCount({
      client,
      connection,
      route,
      dialect,
      config,
      warnings,
      ctx,
    });
    if (probe === null) {
      warnings.push(
        `Observations preflight count probe stalled — the upstream count operation appears unbounded for this query shape, indicating a likely full-table scan. Bulk pull skipped to avoid a long hang. ${OBSERVATION_PREFLIGHT_RECOVERY}`,
      );
      firstPage = { rows: [], hasMore: false, pagesFetched: 0 };
      bulkPullSkipped = true;
    } else if (
      typeof probe.totalCount === 'number' &&
      probe.totalCount > PREFLIGHT_BULK_THRESHOLD
    ) {
      warnings.push(
        `Preflight detected ${probe.totalCount} observations matching this query (no study / trial / observationUnit / observation anchor). Bulk pull skipped to avoid an upstream timeout. ${OBSERVATION_PREFLIGHT_RECOVERY} Returning only the ${probe.rows.length} row(s) the preflight request returned.`,
      );
      firstPage = normalizeRow ? { ...probe, rows: probe.rows.map(normalizeRow) } : probe;
      bulkPullSkipped = true;
    }
  }
  firstPage ??= await loadObservations(loadLimit);

  /** Checks this route needs beyond what the server filtered. Embedded rows are already checked. */
  const checkRowTimes = checkTimes && !embeddedRoute;
  const spill = await maybeSpill({
    /** A skipped bulk pull works from the preflight page alone — no walk; the upstream total keeps hasMore honest. */
    firstPage: bulkPullSkipped ? { ...firstPage, hasMore: false } : firstPage,
    client,
    connection,
    path: '/observations',
    filters,
    route,
    source: 'find_observations',
    renderInline: (rows, dataframe) =>
      renderObservationsRows({ results: rows as Output['results'], dataframe }),
    loadLimit,
    ctx,
    bridge,
    warnings,
    collectOnly,
    stagePartial: embeddedPartial,
    ...(embeddedPartial
      ? { preloadedStopReason: 'embedded observation scan stopped early (see warnings)' }
      : bulkPullSkipped && firstPage.totalCount === undefined
        ? { preloadedStopReason: 'preflight skipped the bulk observation pull' }
        : {}),
    ...((fallbackGermplasm || checkRowTimes) && {
      rowFilter: (row: Record<string, unknown>) =>
        (!fallbackGermplasm ||
          (typeof row.germplasmDbId === 'string' && fallbackGermplasm.has(row.germplasmDbId))) &&
        (!checkRowTimes || inTimeRange(row)),
    }),
    ...(normalizeRow ? { normalizeRow } : {}),
    spillRequestOptions: {
      timeoutMs: config.companionTimeoutMs,
      retryMaxAttempts: 0,
    },
  });
  const { fullRows, dataframe, results, rowsScanned, scanComplete, hasMore } = spill;
  if (undated)
    warnings.push(
      `Excluded ${undated} observation(s) with missing or unusable timestamps. Use seasons to filter by growing season.`,
    );
  if ((fallbackGermplasm || checkRowTimes) && (!scanComplete || fullRows.length < rowsScanned)) {
    const scannedOf = firstPage.totalCount === undefined ? '' : ` of ${firstPage.totalCount}`;
    const checked = fallbackGermplasm ? `Germplasm${checkRowTimes ? ' and times' : ''}` : 'Times';
    warnings.push(
      `${checked} checked client-side: ${fullRows.length} matched among ${rowsScanned}${scannedOf} observation rows scanned.${scanComplete ? '' : ' Remaining rows were not checked.'}`,
    );
  }

  const distributions = {
    observationVariableName: computeDistribution(fullRows, (r) =>
      asString(r.observationVariableName),
    ),
    studyName: computeDistribution(fullRows, (r) => asString(r.studyName)),
    germplasmName: computeDistribution(fullRows, (r) => asString(r.germplasmName)),
    observationLevel: computeDistribution(fullRows, (r) => asString(r.observationLevel)),
    season: computeDistribution(fullRows, seasonLabel),
  };

  checkFilterMatchRates(warnings, fullRows.length, [
    { paramName: 'seasons', requestedValues: input.seasons, distribution: distributions.season },
    {
      paramName: 'observationLevels',
      requestedValues: input.observationLevels,
      distribution: distributions.observationLevel,
      caseInsensitive: true,
      requireEveryRowMatch: true,
    },
    fkMatchCheck('studies', input.studies, fullRows, 'studyDbId', {
      requireEveryRowMatch: true,
    }),
    fkMatchCheck('germplasm', input.germplasm, fullRows, 'germplasmDbId', {
      requireEveryRowMatch: true,
    }),
    fkMatchCheck('variables', input.variables, fullRows, 'observationVariableDbId', {
      requireEveryRowMatch: true,
    }),
    fkMatchCheck('observationUnits', input.observationUnits, fullRows, 'observationUnitDbId', {
      requireEveryRowMatch: true,
    }),
    ...buildExtraFilterChecks(input.extraFilters, fullRows, warnings),
  ]);

  const totalCount =
    embeddedRoute || fallbackGermplasm || checkRowTimes
      ? fullRows.length
      : (firstPage.totalCount ?? rowsScanned);
  const refinementHint = buildRefinementHint(spill, distributions, {
    availableFilters: [
      'studies',
      'germplasm',
      'variables',
      'observationUnits',
      'observations',
      'seasons',
      'programs',
      'trials',
      'observationLevels',
      'timestampFrom',
      'timestampTo',
    ],
  });

  if (collectOnly) return { rows: fullRows, rowsScanned, scanComplete, warnings };

  const appliedFilters = embeddedRoute
    ? { upstreamRequests: embeddedRequests, clientSide: merged }
    : checkRowTimes
      ? {
          upstreamRequests: [appliedFindFilters(route)],
          clientSide: exactRange,
        }
      : appliedFindFilters(route);
  ctx.enrich({
    totalCount,
    returnedCount: results.length,
    appliedFilters,
    warnings,
    ...(refinementHint ? { refinementHint } : {}),
  });
  if (results.length === 0) {
    ctx.enrich.notice(
      undated
        ? 'Observation dates could not be verified for all eligible rows. Try seasons instead.'
        : warnings.length > 0
          ? 'No rows returned. Check the warnings above for filter issues, or broaden your filters.'
          : 'No observations matched the applied filters. Try broadening your filters.',
    );
  }
  const partialNotice = embeddedPartial
    ? 'Embedded observation coverage is partial. Retry the IDs in warnings.'
    : undefined;
  if (partialNotice && !spill.inlineBound)
    ctx.enrich.notice(
      dataframe ? `${partialNotice} ${stagedDataframeNotice([dataframe])}` : partialNotice,
    );
  else discloseInlineTrim(ctx, spill, loadLimit, partialNotice);

  const result: Output = {
    alias: connection.alias,
    results: results as z.infer<typeof ObservationRowSchema>[],
    hasMore,
    ...summarizeDistributions(distributions),
  };
  if (dataframe) result.dataframe = dataframe;
  return result;
}

function scopeIds(value: unknown): string[] {
  const ids = Array.isArray(value) ? value : [value];
  return [
    ...new Set(ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)),
  ];
}

/** Apply observation-level criteria after flattening units, including filters units cannot honor. */
function matchesEmbeddedObservation(
  row: RawObservationRow,
  filters: Record<string, unknown>,
): boolean {
  const fields: Record<string, string> = {
    studyDbIds: 'studyDbId',
    germplasmDbIds: 'germplasmDbId',
    observationVariableDbIds: 'observationVariableDbId',
    observationUnitDbIds: 'observationUnitDbId',
    observationDbIds: 'observationDbId',
    seasonDbIds: 'seasonDbId',
    programDbIds: 'programDbId',
    trialDbIds: 'trialDbId',
    observationLevels: 'observationLevel',
  };
  for (const [key, field] of Object.entries(fields)) {
    const requested = filters[key] ?? filters[field];
    if (requested === undefined || (Array.isArray(requested) && requested.length === 0)) continue;
    const values = Array.isArray(requested) ? requested : [requested];
    const actual = field === 'seasonDbId' ? seasonLabel(row) : row[field];
    if (actual === undefined || actual === null) return false;
    if (
      !values.some((value) =>
        field === 'observationLevel'
          ? String(value).toLowerCase() === String(actual).toLowerCase()
          : String(value) === String(actual),
      )
    )
      return false;
  }
  return true;
}

/**
 * Probe the upstream observation count without burning the global retry
 * budget. Uses companion-call options (short timeout, zero retries) so a
 * stalled count operation surfaces as a single warning instead of pinning
 * the response. Returns:
 *   - `LoadedRows` on success (1-row sample + totalCount when reported)
 *   - `null` when the probe fails (timeout, 5xx) — caller treats as
 *     "scope too large" and bails with a warning.
 *
 * Re-throws `dialect_all_filters_dropped` so the typed error contract
 * still surfaces; that's a programming/dialect mismatch, not a probe
 * failure.
 */
async function probeObservationCount(args: {
  client: BrapiClient;
  connection: RegisteredServer;
  route: Extract<FindRoute, { kind: 'get' }>;
  dialect: BrapiDialect;
  config: ServerConfig;
  warnings: string[];
  ctx: Context;
}): Promise<LoadedRows<Record<string, unknown>> | null> {
  const { client, connection, route, dialect, config, warnings, ctx } = args;
  try {
    const envelope = await client.get<
      BrapiListResult<Record<string, unknown>> | Record<string, unknown>[]
    >(
      connection.baseUrl,
      route.path,
      ctx,
      companionRequestOptions(connection, dialect, config, warnings, {
        ...(route.filters as Record<
          string,
          string | number | boolean | readonly (string | number)[] | undefined
        >),
        pageSize: 1,
      }),
    );
    const rows = extractRows<Record<string, unknown>>(envelope.result);
    const totalCount = paginationBound(envelope.metadata?.pagination?.totalCount);
    const hasMore = typeof totalCount === 'number' && totalCount > rows.length && totalCount > 0;
    const result: LoadedRows<Record<string, unknown>> = { rows, hasMore, pagesFetched: 1 };
    if (totalCount !== undefined) result.totalCount = totalCount;
    return result;
  } catch (err) {
    if (ctx.signal.aborted)
      throw requestCancelled('Observation preflight cancelled by the caller.');
    if (isDialectAllDropped(err)) throw err;
    return null;
  }
}

/** Render the exact row section used by both formatting and preview sizing. */
function renderObservationsRows(result: Pick<Output, 'results' | 'dataframe'>): string {
  const lines: string[] = [];
  lines.push('## Observations');
  if (result.results.length === 0) {
    lines.push('_No rows returned._');
  } else {
    const RENDERED = new Set([
      'observationVariableName',
      'observationVariableDbId',
      'value',
      'observationDbId',
      'observationUnitName',
      'observationUnitDbId',
      'germplasmName',
      'germplasmDbId',
      'studyName',
      'studyDbId',
      'observationLevel',
      'season',
      'observationTimeStamp',
      'collector',
      'uploadedBy',
    ]);
    for (const o of result.results) {
      const parts: string[] = [];
      const label = o.observationVariableName ?? o.observationVariableDbId ?? '?';
      parts.push(literal`**${label}**`);
      if (o.observationVariableDbId) parts.push(literal`varDbId=${o.observationVariableDbId}`);
      if (o.value !== undefined) parts.push(literal`= ${o.value}`);
      if (o.observationDbId) parts.push(literal`id=\`${o.observationDbId}\``);
      if (o.observationUnitName) parts.push(literal`unit=${o.observationUnitName}`);
      if (o.observationUnitDbId) parts.push(literal`unitDbId=${o.observationUnitDbId}`);
      if (o.germplasmName) parts.push(literal`germplasm=${o.germplasmName}`);
      if (o.germplasmDbId) parts.push(literal`germplasmDbId=${o.germplasmDbId}`);
      if (o.studyName) parts.push(literal`study=${o.studyName}`);
      if (o.studyDbId) parts.push(literal`studyDbId=${o.studyDbId}`);
      if (o.observationLevel) parts.push(literal`level=${o.observationLevel}`);
      const season = seasonLabel(o);
      if (season) parts.push(literal`season=${season}`);
      if (o.observationTimeStamp) parts.push(literal`time=${o.observationTimeStamp}`);
      if (o.collector) parts.push(literal`collector=${o.collector}`);
      if (o.uploadedBy) parts.push(literal`uploadedBy=${o.uploadedBy}`);
      parts.push(
        ...collectPassthroughParts(o as Record<string, unknown>, RENDERED, result.dataframe),
      );
      lines.push(`- ${parts.join(' · ')}`);
    }
  }
  return lines.join('\n');
}
