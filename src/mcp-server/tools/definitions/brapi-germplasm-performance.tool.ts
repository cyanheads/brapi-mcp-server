/**
 * @fileoverview `brapi_germplasm_performance` — aggregate a single germplasm's
 * observations across the studies it appears in, returning per-variable summary
 * statistics (n, mean, median, sd, min, max) plus the contributing studies and
 * seasons. Answers the breeder's primary question — "how does line X perform
 * across the pool's history?" — in one call.
 *
 * SGN/Breedbase uses the advertised germplasm-scoped unit route with embedded
 * observations, avoiding ignored study discovery filters and retaining zeros.
 * Other servers discover studies with a filter-honor cross-check before using
 * the shared per-study pull. Explicit studies always bypass discovery.
 *
 * Returned rows are filtered to the iterated study and the target germplasm, so
 * the aggregate stays correct even on servers that ignore the studyDbId filter
 * on `/observations` (the BrAPI Community Test Server does) or over-return from
 * the germplasm-anchored fallback.
 *
 * @module mcp-server/tools/definitions/brapi-germplasm-performance.tool
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { type BrapiClient, getBrapiClient } from '@/services/brapi-client/index.js';
import {
  type BrapiDialect,
  prefersEmbeddedObservations,
  resolveDialect,
} from '@/services/brapi-dialect/index.js';
import { getCanvasBridge } from '@/services/canvas-bridge/index.js';
import {
  DISCOVERY_NOT_FOUND_ERROR,
  SERVICE_UNSUPPORTED_ERROR,
} from '@/services/capability-registry/capability-registry.js';
import { getCapabilityRegistry } from '@/services/capability-registry/index.js';
import type { RegisteredServer } from '@/services/server-registry/index.js';
import {
  AliasInput,
  asString,
  type BrapiListResult,
  buildRequestOptions,
  DataframeHandleSchema,
  extractRows,
  fetchTotalCount,
  LoadLimitInput,
  MAX_SPILLOVER_PAGES,
  MAX_SPILLOVER_ROWS,
  NonBlankString,
  noteOnce,
  renderAdvisoryTrailer,
  renderDataframeHandle,
  requireRegisteredConnection,
  stagedDataframeNotice,
} from '../shared/find-helpers.js';
import { code, literal, prose } from '../shared/markdown-literals.js';
import { mean, median } from '../shared/observation-statistics.js';
import {
  collectEmbeddedObservations,
  describeError,
  type NormObs,
  normalizeObsRow,
  ObservationCoverageSchema,
  pullObservationsForStudies,
  renderObservationCoverage,
  type StudyObservationOutcome,
  studyCoverage,
} from '../shared/observations.js';
import { PageWalk, paginationBound } from '../shared/pagination.js';
import {
  lookupRecord,
  RECORD_LOOKUP_INCONCLUSIVE,
  UPSTREAM_ERROR_STATUS,
} from '../shared/record-lookup.js';

/** Upper bound on studies discovered per germplasm (guards the filter-ignored case). */
const STUDY_DISCOVERY_CAP = 200;
const STUDY_DISCOVERY_PAGE_SIZE = 100;
const INLINE_STUDIES = 10;

// ---------------------------------------------------------------------------
// Output schema
// ---------------------------------------------------------------------------

const PerVariableSchema = z
  .object({
    observationVariableDbId: z.string().describe('Observation variable identifier.'),
    observationVariableName: z.string().optional().describe('Display name of the variable.'),
    n: z
      .number()
      .int()
      .nonnegative()
      .describe('Number of nonblank values of this variable for the germplasm.'),
    numericCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Numeric values behind the statistics, given when the rest of n is text.'),
    mean: z
      .number()
      .optional()
      .describe('Arithmetic mean of numeric values (omitted for non-numeric traits).'),
    median: z
      .number()
      .optional()
      .describe('Median of numeric values (omitted for non-numeric traits).'),
    sd: z
      .number()
      .optional()
      .describe(
        'Sample standard deviation for at least two finite values, omitted if out of range.',
      ),
    min: z
      .string()
      .optional()
      .describe('Minimum value — numeric min when numeric, else lexical min.'),
    max: z
      .string()
      .optional()
      .describe('Maximum value — numeric max when numeric, else lexical max.'),
    studyCount: z
      .number()
      .int()
      .nonnegative()
      .describe('Number of distinct studies contributing observations of this variable.'),
    studyDbIds: z
      .array(z.string())
      .optional()
      .describe(
        `Contributing studies. Above ${INLINE_STUDIES}, query the dataframe by observationVariableDbId.`,
      ),
    seasons: z
      .array(z.string())
      .describe(
        'Distinct season labels across the observations (empty when the server carries no season).',
      ),
  })
  .describe(
    'Aggregated statistics for one observation variable across the studies the germplasm appears in.',
  );

const OutputSchema = z.object({
  alias: z.string().describe('Connection alias the call used.'),
  germplasmDbId: z.string().describe('The germplasm that was analyzed.'),
  germplasmName: z
    .string()
    .optional()
    .describe('Display name of the germplasm, when the server provides one.'),
  studyCount: z
    .number()
    .int()
    .nonnegative()
    .describe('Number of distinct studies that contributed any observation.'),
  studyDbIds: z.array(z.string()).describe('Distinct studyDbIds that contributed observations.'),
  coverage: ObservationCoverageSchema.extend({
    studies: ObservationCoverageSchema.shape.studies.describe(
      `All outcomes through ${INLINE_STUDIES} known studies, then only empty, partial, failed and unprocessed outcomes.`,
    ),
    counts: z
      .object({
        contributed: z.number().int().nonnegative().describe('Complete studies with observations.'),
        empty: z.number().int().nonnegative().describe('Complete studies without observations.'),
        partial: z
          .number()
          .int()
          .nonnegative()
          .describe('Incomplete studies, including those with rows.'),
        failed: z.number().int().nonnegative().describe('Failed study pulls.'),
        unprocessed: z.number().int().nonnegative().describe('Studies never requested.'),
      })
      .describe('Study counts by collection outcome, before excluding blank values.'),
  }).describe('Observation coverage and study discovery limits.'),
  dataframe: DataframeHandleSchema.optional().describe(
    'One row per variable and study with measurements. Includes trait, study and site labels, seasons as a JSON array and study statistics. min and max are numeric. Groups without finite values use minText and maxText instead. Absent without measurements.',
  ),
  truncated: z
    .boolean()
    .optional()
    .describe('True when an observation scan stopped early; coverage records what was collected.'),
  perVariable: z
    .array(PerVariableSchema)
    .describe('Per-variable aggregates, sorted by observationVariableDbId.'),
  warnings: z
    .array(z.string())
    .describe(
      'Advisory messages (study-discovery limits, dropped filters, fallback paths, per-study failures, partial study scans).',
    ),
});

type Output = z.infer<typeof OutputSchema>;
type PerVariable = z.infer<typeof PerVariableSchema>;

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const brapiGermplasmPerformance = tool('brapi_germplasm_performance', {
  description:
    "Summarize one germplasm's nonblank measurements by variable and stage statistics by variable and study for site comparisons via brapi_dataframe_describe and brapi_dataframe_query. Check coverage for partial scans and discovery limits. Discovery stops at 200 studies on servers without germplasm-scoped units. Pass studyDbIds to bypass it. For the underlying matrix, use brapi_build_phenotype_matrix.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  errors: [
    {
      reason: 'upstream_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'An uncaught BrAPI data request answered HTTP 404',
      recovery:
        'Check brapi_server_info for supported endpoints and verify the requested identifiers before retrying brapi_germplasm_performance.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'An uncaught BrAPI data request exhausted retries after HTTP 429',
      recovery:
        'Wait before retrying brapi_germplasm_performance; reduce concurrent requests to this BrAPI server.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'unknown_alias',
      code: JsonRpcErrorCode.NotFound,
      when: 'No connection is registered under the requested alias, and the server has no base URL configured for it to connect on first use',
      recovery:
        'Run brapi_connect with this alias and a `baseUrl`, or pass an alias the brapi_connect `alias` field lists as built-in or operator-configured, before calling brapi_germplasm_performance.',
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
    RECORD_LOOKUP_INCONCLUSIVE,
    UPSTREAM_ERROR_STATUS,
    SERVICE_UNSUPPORTED_ERROR,
    {
      reason: 'capability_discovery_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Neither /serverinfo nor /calls listed any call, and at least one of them timed out, was unreachable, or answered 429 or a 5xx other than 501, so nothing was cached',
      recovery:
        'The BrAPI server is slow or unreachable right now. Retry brapi_germplasm_performance in a minute; if it keeps failing, the server may be down.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'The BrAPI server answered HTTP 401: it requires credentials, or rejected the ones sent',
      recovery:
        'Use an alias with a configured login or ask the operator to configure credentials for this alias, then retry brapi_germplasm_performance.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The BrAPI server answered HTTP 403: the credentials sent, or their absence, lack access',
      recovery:
        'Use an alias with access or ask the operator to check the permissions for this alias, then retry brapi_germplasm_performance.',
      thrownBy: 'service',
    },
    {
      reason: 'alias_base_url_invalid',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The base URL configured on the server for this alias is not an absolute http(s) URL, or carries credentials, a query string or a fragment',
      recovery:
        'Ask the operator to set the base URL configured for this alias to an absolute http(s) URL, then retry brapi_germplasm_performance.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_base_url_unset',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'A login is configured on the server for this alias, but no base URL',
      recovery:
        'Ask the operator to set the base URL for this alias, then retry brapi_germplasm_performance.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_login_invalid',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'This alias has an incomplete login, multiple logins or credentials that cannot be sent in a header',
      recovery:
        'Ask the operator to keep one valid login for this alias, then retry brapi_germplasm_performance.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'private_address_blocked',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The base URL configured for this alias, or its token URL, is on a private or reserved address this server may not reach',
      recovery:
        'Ask the operator to point this alias at a publicly routable host, or to allow private addresses on this server, then retry brapi_germplasm_performance.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'germplasm_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Upstream returned no germplasm record for the requested germplasmDbId',
      recovery:
        'Verify the germplasmDbId on the target server, or run brapi_find_germplasm to discover valid IDs.',
    },
  ] as const,
  input: z.object({
    alias: AliasInput,
    germplasmDbId: NonBlankString.describe('The germplasmDbId to summarize performance for.'),
    studyDbIds: z
      .array(NonBlankString)
      .optional()
      .describe(
        'Optional studyDbIds to restrict collection to known studies and skip automatic discovery. Omit to walk germplasm-scoped embedded units on SGN/Breedbase, or discover up to 200 studies on other servers. Find known study IDs with brapi_find_studies; some servers ignore its germplasm filter.',
      ),
    variables: z
      .array(NonBlankString)
      .optional()
      .describe(
        'Optional subset of observationVariableDbIds to aggregate. Omit to include every variable observed for the germplasm.',
      ),
    loadLimit: LoadLimitInput.describe(
      `Cap on matching observations collected per study, including during automatic discovery. Defaults to ${MAX_SPILLOVER_ROWS.toLocaleString('en-US')}. A study that stops at it is reported as partial.`,
    ),
  }),
  inputAliases: {
    studyDbId: 'studyDbIds',
    observationVariableDbId: 'variables',
    observationVariableDbIds: 'variables',
  },
  output: OutputSchema,
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('SQL for retrieving contributing studies and comparing site means.'),
  },
  enrichmentTrailer: { notice: { render: renderAdvisoryTrailer } },

  async handler(input, ctx) {
    const client = getBrapiClient();
    const config = getServerConfig();
    const capabilities = getCapabilityRegistry();

    const connection = await requireRegisteredConnection(ctx, input.alias);
    const capabilityLookup: { auth?: typeof connection.resolvedAuth } = {};
    if (connection.resolvedAuth) capabilityLookup.auth = connection.resolvedAuth;
    const profile = await capabilities.profile(connection.baseUrl, ctx, capabilityLookup);
    const record = await lookupRecord({
      client,
      connection,
      ctx,
      profile,
      noun: 'germplasm',
      id: input.germplasmDbId,
    });
    if (!record)
      throw ctx.fail(
        'germplasm_not_found',
        `Germplasm '${input.germplasmDbId}' not found on ${connection.baseUrl}.`,
        { germplasmDbId: input.germplasmDbId, baseUrl: connection.baseUrl },
      );
    const germplasmDbId = String(record.germplasmDbId);
    const germplasmName = asString(record.germplasmName);
    const dialect = await resolveDialect(connection, ctx, capabilityLookup);
    const loadLimit = input.loadLimit ?? MAX_SPILLOVER_ROWS;
    const warnings: string[] = [];

    /** Explicit studies bypass discovery; SGN auto mode walks scoped units. */
    let studyDbIds: string[];
    let embeddedCoverage: z.infer<typeof ObservationCoverageSchema> | undefined;
    let discoveryLimited = false;
    const embeddedCollected: NormObs[] = [];
    if (input.studyDbIds && input.studyDbIds.length > 0) {
      studyDbIds = [...new Set(input.studyDbIds)];
    } else if (prefersEmbeddedObservations(dialect, profile.supported)) {
      const pulled = await collectEmbeddedObservations({
        client,
        connection,
        ctx,
        config,
        dialect,
        filters: { germplasmDbIds: [germplasmDbId] },
        warnings,
        loadLimit: Number.MAX_SAFE_INTEGER,
        perStudyLimit: loadLimit,
        keep: (row) => {
          const norm = normalizeObsRow(row);
          return (
            norm !== null &&
            norm.germplasmDbId === germplasmDbId &&
            (!input.variables?.length || input.variables.includes(norm.observationVariableDbId))
          );
        },
      });
      embeddedCollected.push(
        ...pulled.rawRows.map(normalizeObsRow).filter((row): row is NormObs => row !== null),
      );
      studyDbIds = pulled.studyDbIds;
      const counts = new Map<string, number>();
      for (const row of embeddedCollected)
        counts.set(row.studyDbId, (counts.get(row.studyDbId) ?? 0) + 1);
      embeddedCoverage = {
        partial: pulled.truncation !== undefined || pulled.cappedStudyDbIds.length > 0,
        studies: studyDbIds.map((studyDbId) => ({
          studyDbId,
          observationCount: counts.get(studyDbId) ?? 0,
          status:
            pulled.truncation || pulled.cappedStudyDbIds.includes(studyDbId)
              ? 'partial'
              : counts.has(studyDbId)
                ? 'contributed'
                : 'empty',
          ...(pulled.cappedStudyDbIds.includes(studyDbId)
            ? { reason: `reached per-study loadLimit (${loadLimit})` }
            : pulled.truncation
              ? { reason: pulled.truncation.reason }
              : {}),
        })),
        scan: {
          complete: pulled.truncation === undefined,
          scannedUnits: pulled.scanned,
          pagesFetched: pulled.pagesFetched,
          ...(pulled.totalCount !== undefined && { totalUnits: pulled.totalCount }),
          ...(pulled.truncation && { reason: pulled.truncation.reason }),
        },
      };
      if (pulled.cappedStudyDbIds.length)
        warnings.push(
          `${pulled.cappedStudyDbIds.length} studies reached the per-study observation limit (${loadLimit}); raise loadLimit, narrow variables, or select explicit studies for further collection.`,
        );
    } else {
      const discovery = await discoverStudiesForGermplasm({
        client,
        connection,
        dialect,
        germplasmDbId,
        ctx,
        warnings,
      });
      studyDbIds = discovery.studyDbIds;
      discoveryLimited = discovery.limited;
      if (studyDbIds.length === 0) {
        warnings.push(
          `No studies discovered for germplasm '${germplasmDbId}'. It may not be associated with any study on this server, or /studies does not support a germplasm filter — use brapi_build_phenotype_matrix with explicit studies instead.`,
        );
      } else if (studyDbIds.length >= STUDY_DISCOVERY_CAP) {
        discoveryLimited = true;
        warnings.push(
          `Study discovery capped at ${STUDY_DISCOVERY_CAP} studies — aggregates may be incomplete. Use brapi_find_studies with extraFilters.germplasmDbIds set to ['${germplasmDbId}'] only when this server honors that filter; inspect its warnings before trusting the study set. Pass known studyDbIds in smaller sets, or use brapi_build_phenotype_matrix on specific studies.`,
        );
      }
    }

    // 3. Pull observations per study, scoped to the germplasm, with bounded
    //    concurrency. The pull keeps only the iterated study's rows for the
    //    target germplasm (and variables), so the aggregate stays correct on
    //    servers that ignore the studyDbId filter or over-return. Per-study
    //    failures and partial scans warn and continue.
    const collected: NormObs[] = [...embeddedCollected];
    const outcomes: StudyObservationOutcome[] = embeddedCoverage
      ? []
      : await pullObservationsForStudies({
          studyDbIds,
          input: input.variables
            ? { germplasm: [germplasmDbId], variables: input.variables }
            : { germplasm: [germplasmDbId] },
          client,
          connection,
          profile: profile.supported,
          dialect,
          config,
          loadLimit,
          failFast: false,
          ctx,
        });
    const coverage = embeddedCoverage ?? studyCoverage(studyDbIds, outcomes);
    if (discoveryLimited) {
      coverage.partial = true;
      coverage.discoveryLimited = true;
    }
    const unprocessed = new Set(
      coverage.studies
        .filter((study) => study.status === 'unprocessed')
        .map((study) => study.studyDbId),
    );
    for (const outcome of outcomes) {
      if (unprocessed.has(outcome.studyDbId)) continue;
      warnings.push(...outcome.warnings);
      if (outcome.error !== undefined) {
        warnings.push(
          `Study '${outcome.studyDbId}': observation pull failed (${describeError(outcome.error)}).`,
        );
        continue;
      }
      if (outcome.observations === null) {
        warnings.push(
          `Study '${outcome.studyDbId}': no observation path (server exposes neither /observations nor /observationunits).`,
        );
        continue;
      }
      collected.push(...outcome.observations);
    }
    if (unprocessed.size > 0)
      warnings.push(
        `${unprocessed.size} studies were not processed before the call deadline; retry with an explicit smaller studyDbIds set.`,
      );

    // 4. Aggregate per variable.
    const { perVariable, table, blanks } = aggregatePerVariable(collected, warnings);
    if (blanks) warnings.push(`Excluded ${blanks} blank values from performance statistics.`);
    const allStudyDbIds = [...new Set(collected.map((o) => o.studyDbId))].sort();
    const counts = { contributed: 0, empty: 0, partial: 0, failed: 0, unprocessed: 0 };
    for (const study of coverage.studies) {
      counts[study.status]++;
      if (study.status === 'failed' && !study.reason)
        study.reason = 'No observation path available.';
    }

    const result: Output = {
      alias: connection.alias,
      germplasmDbId,
      studyCount: allStudyDbIds.length,
      studyDbIds: allStudyDbIds,
      coverage: {
        ...coverage,
        counts,
        studies:
          coverage.studies.length > INLINE_STUDIES
            ? coverage.studies.filter((s) => s.status !== 'contributed')
            : coverage.studies,
      },
      perVariable,
      warnings,
    };
    if (
      coverage.scan?.complete === false ||
      coverage.studies.some((study) => study.status === 'partial')
    ) {
      result.truncated = true;
    }
    if (germplasmName) result.germplasmName = germplasmName;
    if (table.length) {
      const dataframe = await getCanvasBridge().registerDataframe(ctx, {
        source: 'germplasm_performance',
        columnTypes: new Map([
          ['min', 'DOUBLE'],
          ['max', 'DOUBLE'],
        ]),
        baseUrl: connection.baseUrl,
        query: {
          germplasmDbId,
          studyDbIds,
          variables: input.variables,
          loadLimit,
          partial: coverage.partial,
        },
        rows: table,
        truncated: coverage.partial,
      });
      result.dataframe = dataframe;
      if (dataframe.rowCount === table.length) {
        for (const item of perVariable)
          if (item.studyCount > INLINE_STUDIES) delete item.studyDbIds;
      } else {
        dataframe.truncated = true;
        warnings.push(
          `Only ${dataframe.rowCount} of ${table.length} study summaries were staged. See perVariable for all collected memberships.`,
        );
      }
      ctx.enrich.notice(
        `${stagedDataframeNotice([dataframe])} Compare study means by site and retrieve contributing IDs with SELECT studyDbId, locationDbId, locationName, mean, n FROM ${dataframe.tableName} WHERE observationVariableDbId = '<trait ID>' ORDER BY locationName, studyDbId.${dataframe.truncated ? ' Coverage is incomplete. Missing rows cannot rule out measurements.' : ''}`,
      );
    }
    return result;
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(
      literal`# Germplasm performance — ${result.germplasmName ?? result.germplasmDbId} — \`${result.alias}\``,
    );
    lines.push('');
    lines.push(
      literal`germplasmDbId: \`${result.germplasmDbId}\` · studies: ${result.studyCount} · variables: ${result.perVariable.length}`,
    );
    lines.push(literal`studyDbIds: ${result.studyDbIds.join(', ') || '—'}`);
    const counts = result.coverage.counts;
    const known = Object.values(counts).reduce((a, b) => a + b, 0);
    lines.push(
      ...renderObservationCoverage(result.coverage, { contributing: result.studyCount, known }),
    );
    lines.push(
      `Study outcomes: ${Object.entries(counts)
        .map(([status, n]) => `${status}=${n}`)
        .join(' · ')}`,
    );
    if (result.dataframe)
      lines.push('## Per-study statistics', ...renderDataframeHandle(result.dataframe));
    if (result.truncated)
      lines.push('Observation collection truncated. See coverage for the affected scans.');
    lines.push('');

    if (result.perVariable.length === 0) {
      lines.push('_No nonblank measurements collected. Check coverage for incomplete studies._');
    } else {
      lines.push('## Per-variable aggregates');
      for (const v of result.perVariable) {
        const stats: string[] = [`n=${v.n}`];
        if (v.numericCount !== undefined) stats.push(`numericCount=${v.numericCount}`);
        if (v.mean !== undefined) stats.push(`mean=${fmtNum(v.mean)}`);
        if (v.median !== undefined) stats.push(`median=${fmtNum(v.median)}`);
        if (v.sd !== undefined) stats.push(`sd=${fmtNum(v.sd)}`);
        if (v.min !== undefined) stats.push(literal`min=${v.min}`);
        if (v.max !== undefined) stats.push(literal`max=${v.max}`);
        stats.push(`studies=${v.studyCount}`);
        if (v.studyDbIds?.length) stats.push(literal`studyDbIds=${v.studyDbIds.join(',')}`);
        if (v.seasons.length > 0) stats.push(literal`seasons=${v.seasons.join('/')}`);
        lines.push(
          `- **${prose(v.observationVariableName ?? v.observationVariableDbId)}** (${code(v.observationVariableDbId)}): ${stats.join(' · ')}`,
        );
      }
    }

    if (result.warnings.length > 0) {
      lines.push('');
      lines.push('## Warnings');
      for (const w of result.warnings) lines.push(literal`- ${w}`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

// ---------------------------------------------------------------------------
// Study discovery
// ---------------------------------------------------------------------------

interface DiscoverStudiesArgs {
  client: BrapiClient;
  connection: RegisteredServer;
  ctx: Context;
  dialect: BrapiDialect;
  germplasmDbId: string;
  warnings: string[];
}

/**
 * Discover the studies a germplasm appears in via `/studies?germplasmDbIds=…`,
 * paging up to `STUDY_DISCOVERY_CAP`. Cross-checks the filtered total against an
 * unfiltered baseline: when equal (and > 0) the server ignored the germplasm
 * filter — the anchor set is over-broad, so it warns but still proceeds (each
 * study's observations are filtered to the germplasm). When the dialect drops
 * the filter outright, returns an empty set with a warning.
 */
async function discoverStudiesForGermplasm(
  args: DiscoverStudiesArgs,
): Promise<{ studyDbIds: string[]; limited: boolean }> {
  const { client, connection, dialect, germplasmDbId, ctx, warnings } = args;
  const adapted = dialect.adaptGetFilters('studies', { germplasmDbIds: [germplasmDbId] });
  warnings.push(...adapted.warnings);
  if (Object.keys(adapted.filters).length === 0) {
    warnings.push(
      'Study discovery skipped: the active dialect dropped the germplasm filter for /studies (server does not honor it).',
    );
    return { studyDbIds: [], limited: true };
  }

  const studyDbIds: string[] = [];
  const seen = new Set<string>();
  let page = 0;
  const walk = new PageWalk();
  let limited = false;
  let filteredTotal: number | undefined;
  const fetchPage = (page: number) =>
    client.get<BrapiListResult<Record<string, unknown>> | Record<string, unknown>[]>(
      connection.baseUrl,
      '/studies',
      ctx,
      buildRequestOptions(connection, {
        ...(adapted.filters as Record<
          string,
          string | number | boolean | readonly (string | number)[] | undefined
        >),
        pageSize: STUDY_DISCOVERY_PAGE_SIZE,
        page,
      }),
    );
  while (studyDbIds.length < STUDY_DISCOVERY_CAP) {
    if (page >= MAX_SPILLOVER_PAGES) {
      limited = true;
      warnings.push(
        `Study discovery reached the ${MAX_SPILLOVER_PAGES}-page limit. Additional studies may exist.`,
      );
      break;
    }
    let env: Awaited<ReturnType<typeof fetchPage>>;
    try {
      env = await fetchPage(page);
    } catch (error) {
      if (
        page === 0 ||
        ctx.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      )
        throw error;
      limited = true;
      warnings.push(
        `Study discovery stopped at page ${page + 1} (${describeError(error)}). Additional studies may exist.`,
      );
      break;
    }
    const rows = extractRows<Record<string, unknown>>(env.result);
    const before = studyDbIds.length;
    for (const r of rows) {
      const sid = asString(r.studyDbId);
      if (sid && !seen.has(sid)) {
        seen.add(sid);
        studyDbIds.push(sid);
      }
      if (studyDbIds.length >= STUDY_DISCOVERY_CAP) break;
    }
    if (page === 0) filteredTotal = paginationBound(env.metadata?.pagination?.totalCount);
    const step = walk.advance(
      page,
      rows.length,
      STUDY_DISCOVERY_PAGE_SIZE,
      env.metadata?.pagination,
    );
    if (studyDbIds.length >= STUDY_DISCOVERY_CAP) break;
    if (
      studyDbIds.length - before !== rows.length ||
      (step !== 'last' && step !== 'short_terminal' && step !== 'more')
    ) {
      limited = true;
      warnings.push(
        `Study discovery stopped at page ${page + 1} because study IDs were missing or repeated, or pagination was inconsistent. Additional studies may exist.`,
      );
      break;
    }
    if (step !== 'more') break;
    page++;
  }

  // Dialect-honor cross-check against an unfiltered baseline.
  if (typeof filteredTotal === 'number') {
    const baseline = await fetchTotalCount(
      client,
      connection.baseUrl,
      '/studies',
      ctx,
      buildRequestOptions(connection, { pageSize: 1 }),
    ).catch((error) => {
      if (ctx.signal.aborted) throw error;
    });
    if (typeof baseline === 'number' && baseline > 0 && filteredTotal === baseline) {
      warnings.push(
        `/studies returned the same total (${baseline}) for the germplasm-filtered probe and an unfiltered baseline — the server appears to ignore the germplasm filter on /studies. Proceeding with the ${studyDbIds.length} discovered studies (each study's observations are filtered to this germplasm), but coverage may be over-broad.`,
      );
    }
  }

  return { studyDbIds, limited };
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function aggregatePerVariable(obs: NormObs[], warnings: string[]) {
  const measurements = obs.filter((row) => row.value.trim());
  const perVariable: PerVariable[] = [];
  const table: Record<string, unknown>[] = [];
  for (const [observationVariableDbId, rows] of Map.groupBy(
    measurements,
    (row) => row.observationVariableDbId,
  )) {
    const byStudy = Map.groupBy(rows, (row) => row.studyDbId);
    const { numericCount, ...pooled } = statistics(rows, warnings);
    perVariable.push({
      observationVariableDbId,
      observationVariableName: rows[0]?.observationVariableName ?? observationVariableDbId,
      studyCount: byStudy.size,
      studyDbIds: [...byStudy.keys()].sort(),
      ...pooled,
      ...(numericCount > 0 && numericCount < pooled.n && { numericCount }),
    });
    for (const [studyDbId, group] of byStudy) {
      const stats = statistics(group, warnings);
      table.push({
        observationVariableDbId,
        studyDbId,
        observationVariableName: consistent(group, 'observationVariableName'),
        studyName: consistent(group, 'studyName'),
        locationDbId: consistent(group, 'locationDbId'),
        locationName: consistent(group, 'locationName'),
        ...stats,
        min: stats.numericCount ? Number(stats.min) : null,
        max: stats.numericCount ? Number(stats.max) : null,
        minText: stats.numericCount ? null : stats.min,
        maxText: stats.numericCount ? null : stats.max,
        mean: stats.mean ?? null,
        median: stats.median ?? null,
        sd: stats.sd ?? null,
        seasons: JSON.stringify(stats.seasons),
      });
    }
  }
  perVariable.sort((a, b) => a.observationVariableDbId.localeCompare(b.observationVariableDbId));
  return { perVariable, table, blanks: obs.length - measurements.length };
}

function consistent(
  rows: NormObs[],
  key: 'observationVariableName' | 'studyName' | 'locationDbId' | 'locationName',
) {
  let label: string | null = null;
  for (const row of rows) {
    const next = row[key];
    if (!next) continue;
    if (label !== null && label !== next) return null;
    label = next;
  }
  return label;
}

function statistics(
  rows: NormObs[],
  warnings: string[],
): Pick<PerVariable, 'n' | 'seasons' | 'mean' | 'median' | 'sd' | 'min' | 'max'> & {
  numericCount: number;
} {
  const values = rows.map((row) => row.value);
  const nums = values.map(Number).filter(Number.isFinite);
  const seasons = [...new Set(rows.map((row) => row.season).filter((s) => s !== undefined))].sort();
  const stats = { n: rows.length, numericCount: nums.length, seasons };
  if (!nums.length) {
    values.sort();
    return { ...stats, min: values[0], max: values.at(-1) };
  }
  nums.sort((a, b) => a - b);
  const average = mean(nums);
  const sd = nums.length > 1 ? sampleStdDev(nums, average) : undefined;
  if (sd !== undefined && !Number.isFinite(sd)) {
    noteOnce(warnings, 'A sample standard deviation exceeded the numeric range and was omitted.');
  }
  return {
    ...stats,
    mean: average,
    median: median(nums),
    min: String(nums[0]),
    max: String(nums.at(-1)),
    ...(sd !== undefined && Number.isFinite(sd) && { sd }),
  };
}

/** Rescale only when squaring lost the spread or overflowed. */
function sampleStdDev(nums: number[], average: number): number {
  const variance = nums.reduce((sum, n) => sum + (n - average) ** 2, 0) / (nums.length - 1);
  if (Number.isFinite(variance) && (variance > 0 || nums[0] === nums.at(-1)))
    return Math.sqrt(variance);
  const scale = nums.reduce((max, n) => Math.max(max, Math.abs(n)), 0);
  const center = average / scale;
  const squares = nums.reduce((sum, n) => sum + (n / scale - center) ** 2, 0);
  return scale * Math.sqrt(squares / (nums.length - 1));
}

/** Render a number compactly — integers bare, else rounded to 3 decimals. */
function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
}
