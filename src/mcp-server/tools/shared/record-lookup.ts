/**
 * @fileoverview Exact BrAPI record reads across detail, list and search routes.
 * @module mcp-server/tools/shared/record-lookup
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import type { BrapiClient } from '@/services/brapi-client/index.js';
import { reportedErrors } from '@/services/brapi-client/status-message.js';
import { resolveDialect } from '@/services/brapi-dialect/index.js';
import { SERVICE_UNSUPPORTED_ERROR } from '@/services/capability-registry/capability-registry.js';
import { supportsMethod } from '@/services/capability-registry/supports-method.js';
import type { CapabilityProfile } from '@/services/capability-registry/types.js';
import type { RegisteredServer } from '@/services/server-registry/types.js';
import {
  asString,
  buildRequestOptions,
  extractListRows,
  type FindRoute,
  fetchFindRoutePage,
  isUpstreamNotFound,
  MAX_SPILLOVER_PAGES,
  MAX_SPILLOVER_ROWS,
} from './find-helpers.js';
import { PageWalk } from './pagination.js';

/** An incomplete walk or conflicting identity cannot establish absence. */
export const RECORD_LOOKUP_INCONCLUSIVE = {
  reason: 'record_lookup_inconclusive',
  code: JsonRpcErrorCode.ServiceUnavailable,
  when: 'The server returned a different DbId or an incomplete set of records.',
  recovery: 'Verify the DbId on this server and retry the lookup.',
  thrownBy: 'service',
} as const;

/** A BrAPI error on a successful HTTP detail response cannot establish identity. */
export const UPSTREAM_ERROR_STATUS = {
  reason: 'upstream_error_status',
  code: JsonRpcErrorCode.ServiceUnavailable,
  when: 'The server reported an error with the requested record',
  recovery: 'Check access to the record and verify its ID before retrying.',
  thrownBy: 'service',
} as const;

const keys = {
  studies: 'studyDbId',
  germplasm: 'germplasmDbId',
  images: 'imageDbId',
  variables: 'observationVariableDbId',
} as const;
type Collection = keyof typeof keys;

/** Collection-only profiles often omit a working detail route. Search-only servers need no GET. */
export function recordRoutes(profile: CapabilityProfile, noun: Collection) {
  const detail = profile.supported[`${noun}/{${keys[noun]}}`];
  const list = supportsMethod(profile.supported[noun], 'GET');
  const search = supportsMethod(profile.supported[`search/${noun}`], 'POST');
  return {
    list,
    search,
    detail: detail ? supportsMethod(detail, 'GET') : list || (!search && noun === 'variables'),
  };
}

/** Some servers send their DbIds as numbers. */
function recordId(value: unknown): string | undefined {
  return typeof value === 'number' ? String(value) : asString(value);
}

/** A server may spell an ID in its own case. A record without one claims no identity. */
export function namesOtherRecord(value: unknown, id: string): boolean {
  if (value === undefined || value === null || value === '') return false;
  return recordId(value)?.toLowerCase() !== id.toLowerCase();
}

interface Lookup {
  client: BrapiClient;
  connection: RegisteredServer;
  ctx: Context;
  id: string;
  noun: Collection;
  preflight?: true;
  profile: CapabilityProfile;
}

/** Returns undefined for a missing record. All requests share the original call deadline. */
export async function lookupRecord(input: Lookup): Promise<Record<string, unknown> | undefined> {
  const { client, connection, ctx, noun, id, profile, preflight } = input;
  const key = keys[noun];
  const { list, search, detail } = recordRoutes(profile, noun);
  const inconclusive = (why: string) =>
    serviceUnavailable(`Cannot verify ${key} '${id}': ${why}.`, {
      reason: RECORD_LOOKUP_INCONCLUSIVE.reason,
      [key]: id,
    });
  const options = buildRequestOptions(connection);
  if (detail || (preflight && !list && !search)) {
    try {
      const { result, metadata } = await client.get<Record<string, unknown>>(
        connection.baseUrl,
        `/${noun}/${encodeURIComponent(id)}`,
        ctx,
        { ...options, singleton: !preflight && noun !== 'images' },
      );
      const reported = reportedErrors(metadata, connection.resolvedAuth);
      if (reported) {
        const upstreamMessage = reported.message;
        throw serviceUnavailable(
          `The server reported an error looking up ${key}${upstreamMessage ? ` — ${upstreamMessage}` : '.'}`,
          {
            reason: UPSTREAM_ERROR_STATUS.reason,
            ...(upstreamMessage && { upstreamMessage }),
          },
        );
      }
      const returned = result?.[key];
      if (returned === undefined || returned === null || returned === '') return;
      if (namesOtherRecord(returned, id))
        throw inconclusive('the detail response identified a different record');
      return { ...result, [key]: recordId(returned) };
    } catch (err) {
      ctx.signal.throwIfAborted();
      if (!isUpstreamNotFound(err)) throw err;
      // Only an unlisted route's 404 can mean that the route itself is missing.
      if (supportsMethod(profile.supported[`${noun}/{${key}}`], 'GET')) return;
      // Some singleton servers signal an unknown ID with 5xx. Keep that fast miss.
      if (err instanceof McpError && err.data?.upstreamStatus !== undefined) return;
    }
  }
  const routes: FindRoute[] = [];
  if (list) routes.push({ kind: 'get', service: noun, path: `/${noun}`, filters: { [key]: id } });
  if (
    search &&
    !(await resolveDialect(connection, ctx, options)).disabledSearchEndpoints?.has(noun)
  ) {
    routes.push({
      kind: 'search',
      service: `search/${noun}`,
      noun,
      searchBody: { [`${key}s`]: [id] },
    });
  }
  if (!detail && routes.length === 0) {
    if (preflight || noun === 'variables') throw inconclusive('no available lookup route');
    throw validationError(`No supported detail, list or search route for ${noun}.`, {
      reason: SERVICE_UNSUPPORTED_ERROR.reason,
      missingService: noun,
    });
  }
  const pageSize = Math.min(getServerConfig().pageSize, MAX_SPILLOVER_ROWS);
  for (const route of routes) {
    const seen = new Set<string>();
    const walk = new PageWalk();
    for (let page = 0; ; page++) {
      if (page >= MAX_SPILLOVER_PAGES || seen.size >= MAX_SPILLOVER_ROWS)
        throw inconclusive('the lookup reached its page or row limit');
      let env: Awaited<ReturnType<typeof fetchFindRoutePage>>;
      try {
        env = await fetchFindRoutePage(client, connection, route, pageSize, page, ctx);
      } catch (err) {
        ctx.signal.throwIfAborted();
        if (!isUpstreamNotFound(err)) throw err;
        if (page > 0) throw inconclusive('a later page was unavailable');
        break;
      }
      const rows = extractListRows(env.result);
      if (!rows || reportedErrors(env.metadata, undefined))
        throw inconclusive('invalid list response');
      // Pagination establishes completeness only when the requested row is absent.
      for (const row of rows) {
        const candidate = recordId(row[key]);
        if (!candidate || seen.has(candidate))
          throw inconclusive('missing or repeated record identifier');
        if (candidate === id) return { ...row, [key]: candidate };
        seen.add(candidate);
      }
      const step = walk.advance(page, rows.length, pageSize, env.metadata?.pagination);
      if (step !== 'last' && step !== 'short_terminal' && step !== 'more')
        throw inconclusive('inconsistent pagination');
      if (step !== 'more') return;
    }
  }
  return;
}
