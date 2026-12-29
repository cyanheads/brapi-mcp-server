/**
 * @fileoverview Independent scale and study membership evidence for observation submissions.
 * @module mcp-server/tools/shared/observation-review
 */
import { isDeepStrictEqual } from 'node:util';
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient } from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import type { BrapiClient } from '@/services/brapi-client/index.js';
import type { BrapiDialect } from '@/services/brapi-dialect/index.js';
import { supportsMethod } from '@/services/capability-registry/supports-method.js';
import type { CapabilityProfile } from '@/services/capability-registry/types.js';
import type { RegisteredServer } from '@/services/server-registry/types.js';
import {
  companionRequestOptions,
  extractRows,
  type FindRoute,
  fetchFindRoutePage,
} from './find-helpers.js';

const Bound = z.union([z.number(), z.string()]).nullish();
const Scale = z.object({
  dataType: z.string().nullish(),
  dateFormat: z.string().nullish(),
  validValues: z
    .object({
      maximumValue: Bound,
      minimumValue: Bound,
      max: Bound,
      min: Bound,
      categories: z.array(z.object({ value: z.string().nullish() })).nullish(),
    })
    .nullish(),
});
type Scale = z.infer<typeof Scale>;
const Row = z.record(z.string(), z.unknown());
const Page = z.union([
  z.array(z.unknown()),
  z.object({ data: z.array(z.unknown()) }).transform((r) => r.data),
]);
const Decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const CalendarDate = z.iso.date();
const unavailableCodes = new Set<McpError['code']>([
  JsonRpcErrorCode.NotFound,
  JsonRpcErrorCode.Timeout,
  JsonRpcErrorCode.ServiceUnavailable,
  JsonRpcErrorCode.RateLimited,
]);

function numeric(raw: string | number | null | undefined): number | undefined {
  if (raw == null || (typeof raw === 'string' && !Decimal.test(raw.trim()))) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
function reviewableScale(raw: unknown): Scale | undefined {
  const parsed = Scale.safeParse(raw);
  if (!parsed.success) return undefined;
  const scale = parsed.data;
  if (scale.dataType === 'Numerical' || scale.dataType === 'Date') return scale;
  const categories = scale.validValues?.categories;
  if (
    (scale.dataType === 'Nominal' ||
      scale.dataType === 'Ordinal' ||
      scale.dataType === 'Code' ||
      scale.dataType === 'Categorical') &&
    categories?.length &&
    categories.every((c) => typeof c.value === 'string')
  )
    return scale;
  return undefined;
}

function scaleWarning(value: string, scale: Scale): string | undefined {
  const bounds = scale.validValues;
  if (!value) return undefined;
  if (scale.dataType === 'Numerical') {
    const n = numeric(value);
    if (n === undefined) return 'Value is not a finite decimal number on this Numerical scale.';
    const min = numeric(bounds?.minimumValue ?? bounds?.min);
    const max = numeric(bounds?.maximumValue ?? bounds?.max);
    if (min !== undefined && n < min) return `Value falls below the scale minimum of ${min}.`;
    if (max !== undefined && n > max) return `Value exceeds the scale maximum of ${max}.`;
  } else if (scale.dataType === 'Date') {
    const date = value.trim();
    if (scale.dateFormat === 'YYYY-MM-DD')
      return CalendarDate.safeParse(date).success
        ? undefined
        : 'Value does not match the YYYY-MM-DD calendar date format.';
    const calendar = /^(\d{4})-?(\d{2})-?(\d{2})(?:$|T)/.exec(date);
    if (calendar) {
      const day = `${calendar[1]}-${calendar[2]}-${calendar[3]}`;
      if (
        !CalendarDate.safeParse(day).success ||
        (date.includes('T') && !Number.isFinite(Date.parse(day + date.slice(date.indexOf('T')))))
      )
        return 'Value is not a valid calendar date.';
    } else if (!Number.isFinite(Date.parse(date)))
      return 'Value does not parse as a date on this scale.';
  } else if (bounds?.categories && !bounds.categories.some((c) => c.value === value))
    return 'Value is outside the categories declared by this scale.';
  return undefined;
}

interface ReviewInput {
  observations: readonly {
    observationVariableDbId: string;
    observationUnitDbId: string;
    observationDbId?: string | undefined;
    value: string;
  }[];
  studyDbId: string;
}

/**
 * Update rows that never leave, each with the later row that replaces it: a PUT
 * body holds one entry per `observationDbId`, and the last row wins.
 */
function replacedUpdates(rows: ReviewInput['observations']): Map<number, number> {
  const last = new Map(rows.map((row, i) => [row.observationDbId, i]));
  return new Map(
    rows.flatMap((row, i) => {
      const winner = row.observationDbId === undefined ? i : last.get(row.observationDbId);
      return winner === undefined || winner === i ? [] : [[i, winner] as const];
    }),
  );
}

/** An incomplete study page can prove a conflict but cannot prove absence. */
export async function reviewStudyRows(
  input: ReviewInput,
  connection: RegisteredServer,
  profile: CapabilityProfile,
  dialect: BrapiDialect,
  config: ServerConfig,
  client: BrapiClient,
  ctx: Context,
) {
  const ids = new Set(input.observations.map((row) => row.observationVariableDbId));
  const scales = new Map<string, Scale>();
  const conflicts = new Set<string>();
  function recordScale(id: string, raw: unknown) {
    if (!ids.has(id) || conflicts.has(id)) return;
    const scale = reviewableScale(raw);
    if (!scale) return;
    // Upstream order cannot decide which of two conflicting scales to enforce.
    const previous = scales.get(id);
    if (previous && !isDeepStrictEqual(previous, scale)) {
      scales.delete(id);
      conflicts.add(id);
    } else scales.set(id, scale);
  }
  function rethrowUnlessUnavailable(err: unknown) {
    ctx.signal.throwIfAborted();
    if (err instanceof Error && err.name === 'AbortError') throw err;
    const upstreamFailure =
      err instanceof McpError &&
      (unavailableCodes.has(err.code) ||
        (err.code === JsonRpcErrorCode.ValidationError &&
          (typeof err.data?.httpStatus === 'number' ||
            err.data?.reason === 'upstream_bad_request')));
    if (!upstreamFailure && !defaultIsTransient(err)) throw err;
  }

  async function reviewVariables() {
    const deadlineAt = Date.now() + config.companionTimeoutMs;
    const page = await read('variables', 'observationVariableDbId', true);
    const { notes } = page;
    const missing = new Set([...ids].filter((id) => !scales.has(id) && !conflicts.has(id)));
    async function lookup(id?: string) {
      ctx.signal.throwIfAborted();
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return;
      const route: FindRoute = id
        ? {
            kind: 'get',
            service: 'variables',
            path: '/variables',
            filters: { observationVariableDbId: id },
          }
        : {
            kind: 'search',
            noun: 'variables',
            service: 'search/variables',
            searchBody: { observationVariableDbIds: [...missing] },
          };
      try {
        const env = await fetchFindRoutePage<unknown>(
          client,
          connection,
          route,
          id ? 1 : missing.size,
          0,
          ctx,
          {
            ...companionRequestOptions(connection, dialect, config, notes),
            deadlineMs: remaining,
            timeoutMs: remaining,
          },
        );
        for (const raw of extractRows(env.result)) {
          const row = Row.safeParse(raw);
          if (!row.success) continue;
          const key = row.data.observationVariableDbId;
          if (typeof key === 'string' && (id ? key === id : missing.has(key)))
            recordScale(key, row.data.scale);
        }
      } catch (err) {
        rethrowUnlessUnavailable(err);
      }
    }
    if (
      missing.size > 0 &&
      supportsMethod(profile.supported['search/variables'], 'POST') &&
      !dialect.disabledSearchEndpoints?.has('variables')
    ) {
      await lookup();
    } else if (supportsMethod(profile.supported.variables, 'GET')) {
      // One wave only, regardless of how fast the server answers.
      await Promise.all([...missing].slice(0, config.maxConcurrentRequests).map(lookup));
    }
    const scaleNote =
      scales.size < ids.size
        ? `Scale checks unavailable for ${ids.size - scales.size} of ${ids.size} distinct submitted variables.${conflicts.size ? ` ${conflicts.size} had conflicting scales.` : ''} Only values with a verified scale were checked.`
        : undefined;
    if (scaleNote) notes.push(scaleNote);
    return { ...page, scaleNote };
  }

  async function read(
    endpoint: 'variables' | 'observationunits' | 'observations',
    key: string,
    needed: boolean,
  ) {
    const records = new Map<string, Record<string, unknown>>();
    const notes: string[] = [];
    let complete = false;
    if (!needed) return { records, complete, notes };
    const descriptor = profile.supported[endpoint];
    // GET /variables defines only the singular study filter. Other reads adapt the plural.
    const scope =
      endpoint === 'variables' ? { studyDbId: input.studyDbId } : { studyDbIds: [input.studyDbId] };
    if (
      endpoint === 'variables' &&
      (dialect.adaptGetFilters(endpoint, scope).dropped.length > 0 ||
        (descriptor && !supportsMethod(descriptor, 'GET')))
    ) {
      notes.push(
        'Skipped the /variables study check because the server does not support a study-scoped GET. Membership is unverified.',
      );
      return { records, complete, notes };
    }
    // Variable validation predates capability advertising and also supports servers omitting this endpoint from discovery.
    if (
      endpoint !== 'variables' &&
      (!descriptor || (descriptor.methods && !descriptor.methods.includes('GET')))
    ) {
      notes.push(
        `Skipped /${endpoint} validation because the server does not advertise GET for it.`,
      );
      return { records, complete, notes };
    }
    try {
      const env = await client.get<unknown>(
        connection.baseUrl,
        `/${endpoint}`,
        ctx,
        companionRequestOptions(connection, dialect, config, notes, { ...scope, pageSize: 1000 }),
      );
      const page = Page.safeParse(env.result);
      if (page.success) {
        for (const entry of page.data) {
          const parsed = Row.safeParse(entry);
          if (!parsed.success) continue;
          const row = parsed.data;
          const id = row[key];
          if (typeof id !== 'string' || !id.length) continue;
          records.set(id, row);
          if (endpoint === 'variables') recordScale(id, row.scale);
        }
        complete =
          env.metadata?.pagination?.totalCount === records.size &&
          records.size === page.data.length;
      }
      if (!complete)
        notes.push(
          `The /${endpoint} check is incomplete. IDs absent from this page are unverified.`,
        );
    } catch (err) {
      rethrowUnlessUnavailable(err);
      notes.push(
        `The /${endpoint} check could not retrieve the study page. Membership is unverified.`,
      );
    }
    return { records, complete, notes };
  }
  const [variables, units, updates] = await Promise.all([
    reviewVariables(),
    read('observationunits', 'observationUnitDbId', true),
    read(
      'observations',
      'observationDbId',
      input.observations.some((row) => row.observationDbId !== undefined),
    ),
  ]);
  function mismatch(page: typeof units, id: string) {
    const row = page.records.get(id);
    return row
      ? typeof row.studyDbId === 'string' && row.studyDbId !== input.studyDbId
      : page.complete;
  }
  let flagged = 0;
  const replaced = replacedUpdates(input.observations);
  const perRowWarnings = input.observations.flatMap((row, rowIndex) => {
    const warnings: string[] = [];
    const winner = replaced.get(rowIndex);
    if (winner !== undefined)
      warnings.push(
        `Row ${winner} updates the same observationDbId, so it replaces this row, which is not sent.`,
      );
    if (!row.value) warnings.push('value is empty — submitted as an empty string.');
    const scale = scales.get(row.observationVariableDbId);
    const warning = scale && scaleWarning(row.value, scale);
    if (warning) warnings.push(warning);
    if (mismatch(variables, row.observationVariableDbId))
      warnings.push(
        `observationVariableDbId '${row.observationVariableDbId}' is not exposed by study '${input.studyDbId}'. The server may reject the row.`,
      );
    if (mismatch(units, row.observationUnitDbId))
      warnings.push(
        `observationUnitDbId '${row.observationUnitDbId}' is not in study '${input.studyDbId}'.`,
      );
    if (row.observationDbId && mismatch(updates, row.observationDbId))
      warnings.push(
        `observationDbId '${row.observationDbId}' is not in study '${input.studyDbId}'.`,
      );
    if (warnings.length) flagged++;
    return warnings.map((warning) => ({
      rowIndex,
      observationVariableDbId: row.observationVariableDbId,
      observationUnitDbId: row.observationUnitDbId,
      warning,
    }));
  });
  return {
    flagged,
    perRowWarnings,
    knownVariableCount: variables.records.size,
    replaced,
    scaleNote: variables.scaleNote,
    notes: [...variables.notes, ...units.notes, ...updates.notes],
  };
}
