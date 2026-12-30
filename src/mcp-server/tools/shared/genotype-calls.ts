/**
 * @fileoverview Shared genotype-call pull logic — the async-search machinery
 * (`POST /search/calls` → poll → page-walk) and the `CallRow` schema extracted
 * from `brapi-find-genotype-calls.tool.ts` so that `brapi_export_genotype_matrix`
 * can reuse the same pull infrastructure without duplicating it.
 *
 * This module owns: the `CallRowSchema`, `CallFormatting` type, and the
 * `collectCalls` helper. Dataframe spillover stays in the consuming tools.
 *
 * @module mcp-server/tools/shared/genotype-calls
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import {
  type BrapiClient,
  CALL_DEADLINE_REASON,
  callDeadlineAt,
} from '@/services/brapi-client/index.js';
import type { RegisteredServer } from '@/services/server-registry/types.js';
import {
  buildRequestOptions,
  callKey,
  extractListRows,
  findPageWalk,
  noteOnce,
  pageFailure,
  pageWarning,
  readList,
  stableStringify,
} from './find-helpers.js';
import { PageWalk, paginationBound } from './pagination.js';

const PAGE_SIZE = 10_000;

/** Only a completed pull can establish that the requested scope is empty. */
export function emptyCallsNotice(incomplete: boolean): string {
  return incomplete
    ? 'No matching calls were verified before the pull stopped. See warnings.'
    : 'No calls matched the requested filters. The variant set or filter combination may not match any data on this server — broaden the scope (variantSetDbId, variantDbIds, germplasmDbIds) or verify the IDs.';
}

const GenotypeSchema = z
  .object({
    values: z
      .array(z.string().describe('Per-allele value string.'))
      .nullish()
      .describe(
        'Encoded genotype values. A scalar sent upstream is returned as a singleton array.',
      ),
  })
  .passthrough();

export const CallRowSchema = z
  .object({
    callSetDbId: z
      .string()
      .nullish()
      .describe("FK to the call set — one sample's calls in a variant set."),
    callSetName: z.string().nullish().describe('Display name of the call set.'),
    variantDbId: z.string().nullish().describe('FK to the variant being called.'),
    variantName: z.string().nullish().describe('Display name / alias of the variant.'),
    variantSetDbId: z.string().nullish().describe('FK to the variant set the call belongs to.'),
    genotype: GenotypeSchema.nullish().describe(
      'Structured genotype payload (array of allele values plus server-specific fields).',
    ),
    genotypeValue: z
      .string()
      .nullish()
      .describe(
        'Legacy flat string form of the call (provided by some servers instead of `genotype`).',
      ),
    phaseSet: z
      .string()
      .nullish()
      .describe('Phase-set identifier linking calls that share a haplotype phase.'),
  })
  .passthrough()
  .describe('One genotype call row.');

export type CallRow = z.infer<typeof CallRowSchema>;

const WireCallRowSchema = CallRowSchema.extend({
  genotype: GenotypeSchema.extend({
    values: z.union([z.array(z.string()), z.string()]).nullish(),
  }).nullish(),
});

/** BrAPI row as received, including scalar genotype values from some servers. */
export type WireCallRow = z.infer<typeof WireCallRowSchema>;

/** Project a wire row onto the finder's advertised array-valued schema. */
export function toFinderCallRow(row: WireCallRow): CallRow {
  const genotype = row.genotype;
  if (genotype && typeof genotype.values === 'string') {
    return { ...row, genotype: { ...genotype, values: [genotype.values] } };
  }
  return row as CallRow;
}

export interface CallFormatting {
  expandHomozygotes?: boolean | null;
  sepPhased?: string | null;
  sepUnphased?: string | null;
  unknownString?: string | null;
}

export interface CollectCallsInput {
  body: Record<string, unknown>;
  client: BrapiClient;
  connection: RegisteredServer;
  ctx: Context;
  germplasmScope?: ReadonlyMap<string, string> | undefined;
  maxCalls: number;
  warnings: string[];
}

export interface CollectCallsResult {
  callFormatting: CallFormatting;
  rows: WireCallRow[];
  /** A deadline or inconsistent page stopped the walk before completion. */
  stopReason?: string;
  /** The pull limit (`maxCalls`) cut the pull short. */
  truncated: boolean;
  /** Reported upstream count before a pull cap and any membership checks. */
  upstreamTotalCount?: number;
}

/**
 * Build the POST /search/calls body from named filter params. Handles both the
 * singular `variantSetDbId` convenience and the plural `variantSetDbIds` array,
 * merging and deduplicating them.
 */
export function buildCallsSearchBody(input: {
  variantSetDbId?: string | undefined;
  variantSetDbIds?: string[] | undefined;
  callSetDbIds?: string[] | undefined;
  variantDbIds?: string[] | undefined;
  callFormat?: string | undefined;
}): {
  variantSetDbIds?: string[];
  callSetDbIds?: string[];
  variantDbIds?: string[];
  callFormat?: string;
  pageSize: number;
} {
  const body: Omit<ReturnType<typeof buildCallsSearchBody>, 'pageSize'> = {};
  if (input.variantSetDbId) body.variantSetDbIds = [input.variantSetDbId];
  if (input.variantSetDbIds?.length) {
    body.variantSetDbIds = Array.from(
      new Set([...(body.variantSetDbIds ?? []), ...input.variantSetDbIds]),
    );
  }
  if (input.callSetDbIds?.length) body.callSetDbIds = input.callSetDbIds;
  if (input.variantDbIds?.length) body.variantDbIds = input.variantDbIds;
  if (input.callFormat) body.callFormat = input.callFormat;
  return { ...body, pageSize: PAGE_SIZE };
}

/** Repeat synchronous POSTs, retaining an async job ID once the server issues one. */
export function genotypeSearchPages(
  { client, connection, ctx }: Pick<CollectCallsInput, 'client' | 'connection' | 'ctx'>,
  noun: 'calls' | 'variants',
  body: Record<string, unknown>,
  pageSize: number,
) {
  let job: string | undefined;
  return async (page: number) => {
    if (!job) {
      const response = await client.postSearch<Record<string, unknown>>(
        connection.baseUrl,
        noun,
        { ...body, pageSize, page },
        ctx,
        buildRequestOptions(connection),
      );
      if (response.kind === 'sync') return response.envelope;
      job = response.searchResultsDbId;
    }
    return client.getSearchResults<Record<string, unknown>>(
      connection.baseUrl,
      noun,
      job,
      ctx,
      buildRequestOptions(connection, { page, pageSize }),
    );
  };
}

/**
 * Pull all genotype call pages for a given search body, capping at `maxCalls`.
 * Uses BrAPI's async-search pattern: `POST /search/calls` → `GET /search/calls/{id}`
 * with 202-retry. Pages are collected until all results are fetched or `maxCalls`
 * is reached. When this call's deadline for upstream requests ends the walk
 * after the first page, the calls collected so far are returned with a
 * `stopReason` and a warning; on the first page it fails the call. Caller
 * cancellation rejects.
 */
export async function collectCalls(input: CollectCallsInput): Promise<CollectCallsResult> {
  const scope = input.germplasmScope;
  if (scope?.size === 0) return { rows: [], callFormatting: {}, truncated: false };
  const rows: WireCallRow[] = [];
  let truncated = false;
  let stopReason: string | undefined;
  const { callDeadlineMs } = getServerConfig();
  const deadlineLabel = `this call's ${callDeadlineMs / 1000} s deadline for upstream requests`;

  const body = scope ? { ...input.body, callSetDbIds: [...scope.keys()] } : input.body;
  const fetchPage = genotypeSearchPages(input, 'calls', body, PAGE_SIZE);
  const callFormatting: CallFormatting = {};
  const advance = findPageWalk('calls', new PageWalk(), PAGE_SIZE);
  let upstreamTotalCount: number | undefined;

  for (let page = 0; ; page++) {
    if (input.ctx.signal.aborted) {
      throw requestCancelled('Genotype-call pull cancelled by the caller.');
    }
    let envelope: Awaited<ReturnType<typeof fetchPage>>;
    try {
      envelope = await fetchPage(page);
      if (input.ctx.signal.aborted)
        throw requestCancelled('Genotype-call pull cancelled by the caller.');
      const { note, rows: listed } = readList(envelope, input.connection, '/search/calls');
      noteOnce(input.warnings, note);
      if (note && listed.length === 0) {
        stopReason = `page ${page} reported an error without any calls`;
        break;
      }
    } catch (err) {
      if (page === 0 || input.ctx.signal.aborted) throw err;
      if (isCallDeadline(err)) stopReason = `${deadlineLabel} ran out during page ${page}`;
      else if (err instanceof McpError && err.data?.reason === 'upstream_error_status')
        stopReason = pageFailure(page, err);
      else throw err;
      break;
    }
    // List readers accept a missing payload as empty. A calls walk needs a real row list.
    const data = extractListRows<WireCallRow>(envelope.result);
    if (!data) {
      stopReason = `page ${page} did not return a list of calls`;
      break;
    }
    const pagination = envelope.metadata?.pagination;
    const step = advance(page, data, pagination);
    const consistent = step === 'last' || step === 'more';
    if (consistent)
      upstreamTotalCount = paginationBound(pagination?.totalCount) ?? upstreamTotalCount;
    // The page that ends the walk by contradicting its bounds still holds calls,
    // some of which an earlier page may have returned.
    const fresh = consistent ? data : callsNotIn(rows, data);
    Object.assign(callFormatting, formattingHints(envelope.result));
    const remaining = input.maxCalls - rows.length;
    for (const row of fresh) {
      if (rows.length === input.maxCalls) break;
      rows.push(row);
    }
    if (fresh.length > remaining || (fresh.length === remaining && step === 'more')) {
      truncated = true;
      break;
    }
    if (!consistent) {
      stopReason = pageWarning(page, step);
      break;
    }
    if (step === 'last') break;
    if (Date.now() >= callDeadlineAt(input.ctx, callDeadlineMs)) {
      stopReason = `${deadlineLabel} ran out before page ${page + 1}`;
      break;
    }
  }
  // Whether a dataframe holds the kept calls is the calling tool's to say.
  if (truncated) {
    input.warnings.push(
      `Truncated at the pull limit (${input.maxCalls} calls): the calls collected up to it are kept. Narrow the filters and re-pull to reach the rest.`,
    );
  }
  if (stopReason) {
    input.ctx.log.warning('Genotype-call pull stopped before the last page', {
      callsCollected: rows.length,
      upstreamTotalCount,
      stopReason,
    });
    input.warnings.push(
      `Genotype-call pull stopped after ${rows.length} call(s): ${stopReason}. More calls may exist upstream; narrow the filters so the pull needs fewer pages, or retry the call.`,
    );
  }

  // Count all upstream rows against the pull limit, then reject rows whose
  // membership could not be verified before any tool or dataframe sees them.
  const scopedRows = scope
    ? rows.filter((row) => typeof row.callSetDbId === 'string' && scope.has(row.callSetDbId))
    : rows;
  if (scopedRows.length < rows.length) {
    input.warnings.push(
      `The upstream did not apply the call-set filter to ${rows.length - scopedRows.length} call(s). Calls with missing or out-of-scope call-set IDs were omitted.`,
    );
  }
  const result: CollectCallsResult = { rows: scopedRows, callFormatting, truncated };
  if (truncated && upstreamTotalCount !== undefined) result.upstreamTotalCount = upstreamTotalCount;
  if (stopReason) result.stopReason = stopReason;
  return result;
}

/** The calls of `page` that `collected` lacks. A call without its IDs is compared whole. */
function callsNotIn(collected: readonly WireCallRow[], page: readonly WireCallRow[]) {
  const identity = (row: WireCallRow) => callKey(row) ?? stableStringify(row);
  const held = new Set(collected.map(identity));
  return page.filter((row) => !held.has(identity(row)));
}

/** A `Timeout` this call's deadline for upstream requests caused. */
function isCallDeadline(err: unknown): boolean {
  return (
    err instanceof McpError &&
    err.code === JsonRpcErrorCode.Timeout &&
    err.data?.reason === CALL_DEADLINE_REASON
  );
}

/** Omitted hints leave earlier pages' formatting in place. */
function formattingHints(record: Record<string, unknown>): CallFormatting {
  const cf: CallFormatting = {};
  if (typeof record.expandHomozygotes === 'boolean')
    cf.expandHomozygotes = record.expandHomozygotes;
  if (typeof record.unknownString === 'string') cf.unknownString = record.unknownString;
  if (typeof record.sepPhased === 'string') cf.sepPhased = record.sepPhased;
  if (typeof record.sepUnphased === 'string') cf.sepUnphased = record.sepUnphased;
  return cf;
}

/**
 * Render the genotype string for one call row given the server's callFormatting
 * hints. Prefers `genotype.values` joined with the appropriate separator;
 * falls back to `genotypeValue`; returns the `unknownString` (or ".") when
 * no data is available.
 */
export function renderGenotypeString(
  row: WireCallRow,
  callFormatting: CallFormatting,
  phased?: boolean,
): string {
  const unknown = callFormatting.unknownString ?? '.';
  const values = row.genotype?.values;
  if (typeof values === 'string') return values;
  if (Array.isArray(values) && values.length > 0) {
    const sep = phased ? (callFormatting.sepPhased ?? '|') : (callFormatting.sepUnphased ?? '/');
    return values.join(sep);
  }
  if (row.genotypeValue) return row.genotypeValue;
  return unknown;
}
