/**
 * @fileoverview SGN image collection and study membership checks.
 * @module mcp-server/tools/shared/sgn-images
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from '@/config/server-config.js';
import {
  type BrapiClient,
  callDeadlineAt,
  isPrivateAddressBlocked,
} from '@/services/brapi-client/index.js';
import type { RegisteredServer } from '@/services/server-registry/index.js';
import {
  appliedFindFilters,
  collectFindRoutes,
  type FindRoute,
  findRouteBranches,
  type LoadedRows,
  MAX_SPILLOVER_PAGES,
  noteOnce,
  readFindRoutePage,
  spillWalkCeiling,
} from './find-helpers.js';
import { describeError } from './observations.js';
import { paginationBound } from './pagination.js';

type Row = Record<string, unknown>;
interface Source {
  client: BrapiClient;
  connection: RegisteredServer;
  ctx: Context;
  warnings: string[];
}

/** Some SGN servers return an empty second page and reset their reported total to zero. */
export async function collectSgnImages(
  source: Source,
  route: FindRoute,
  normalizeRow: ((row: Row) => Row) | undefined,
): Promise<LoadedRows<Row>> {
  const { client, connection, ctx, warnings } = source;
  const config = getServerConfig();
  const deadline = callDeadlineAt(ctx, config.callDeadlineMs);
  const branches = findRouteBranches(route);
  const parts = Array.from(branches.routes, (branch, i) => ({
    id: String(i),
    route: branch,
    rows: new Map<string, Row>(),
    total: undefined as number | undefined,
    empty: false,
    inconsistent: false,
  }));
  function partFor(id: string) {
    const part = parts[Number(id)];
    if (!part) throw new Error(`Unknown image route index ${id}`);
    return part;
  }
  const coverage = await collectFindRoutes<Row>({
    client,
    connection,
    ctx,
    routes: parts,
    warnings,
    ...(normalizeRow && { normalizeRow }),
    consume(id, rows, total) {
      const part = partFor(id);
      if (!rows.length && part.rows.size) part.empty = true;
      if (total !== undefined && !part.empty) {
        if (part.total !== undefined && part.total !== total) part.inconsistent = true;
        part.total = total;
      }
      for (const row of rows) {
        const key = row.imageDbId;
        if (typeof key !== 'string' || !key.trim() || part.rows.has(key)) part.inconsistent = true;
        else part.rows.set(key, row);
      }
    },
  });
  const images = new Map<string, Row>();
  let pagesFetched = coverage.reduce((sum, c) => sum + c.pagesFetched, 0);
  let remaining = spillWalkCeiling() - coverage.reduce((sum, c) => sum + c.rowsScanned, 0);
  const skipped = branches.count - BigInt(parts.length);
  let partial = skipped > 0n;
  if (partial) {
    warnings.push(
      `Skipped ${skipped} image filter combinations after the first ${parts.length}. Retry the remaining IDs in smaller groups.`,
    );
  }
  for (const item of coverage) {
    const part = partFor(item.id);
    const total = part.total;
    let complete = item.status === 'complete' && !part.inconsistent;
    const ms = deadline - Date.now();
    let failure = '';
    if (
      part.empty &&
      total !== undefined &&
      total > part.rows.size &&
      ms > 0 &&
      pagesFetched < MAX_SPILLOVER_PAGES &&
      remaining > 0
    ) {
      const size = Math.min(total, remaining + part.rows.size);
      pagesFetched++;
      // SGN applies the page offset twice, so only page zero ever has rows. The
      // whole list has to be read again from the start.
      const retry = await readFindRoutePage<Row>(client, connection, part.route, size, 0, ctx, {
        deadlineMs: ms,
        timeoutMs: Math.min(ms, config.requestTimeoutMs),
        retryMaxAttempts: 0,
      }).catch((error: unknown) => {
        // The rows in hand outlive any failure of this read.
        if (ctx.signal.aborted || isPrivateAddressBlocked(error)) throw error;
        failure = ` Reading the full list failed (${describeError(error)}).`;
      });
      if (retry) {
        const { pagination, rows } = retry;
        noteOnce(warnings, retry.note);
        const reported = paginationBound(pagination?.totalCount);
        const expanded = new Map<string, Row>();
        for (const row of rows.slice(0, size)) {
          const key = row.imageDbId;
          if (typeof key === 'string' && key.trim())
            expanded.set(key, normalizeRow ? normalizeRow(row) : row);
        }
        const firstPage = (pagination?.currentPage ?? 0) === 0;
        const consistent =
          firstPage &&
          (reported === undefined || reported === total) &&
          (paginationBound(pagination?.totalPages) ?? 1) === 1 &&
          !part.inconsistent &&
          expanded.size === rows.length &&
          expanded.size === total &&
          part.rows.keys().every((key) => expanded.has(key));
        if (consistent) {
          remaining -= expanded.size - part.rows.size;
          part.rows = expanded;
          complete = true;
        } else if (firstPage) {
          for (const [key, row] of expanded) {
            if (remaining <= 0) break;
            if (part.rows.has(key)) continue;
            part.rows.set(key, row);
            remaining--;
          }
        }
      }
    }
    if (!complete) {
      partial = true;
      warnings.push(
        `Incomplete image scan for ${JSON.stringify(appliedFindFilters(part.route))}. Verified ${part.rows.size} distinct image IDs${total === undefined ? '' : ` of ${total} reported`}.${failure}`,
      );
    }
    for (const [id, row] of part.rows) images.set(id, row);
  }
  const total = partial ? (branches.count === 1n ? parts[0]?.total : undefined) : images.size;
  return {
    rows: [...images.values()],
    pagesFetched,
    hasMore: false,
    ...(total !== undefined && { totalCount: total }),
    ...(partial && { partialReason: 'image coverage is partial (see warnings)' }),
  };
}

/**
 * Validate the relation on each unit. The request filter alone is insufficient
 * evidence. A failed read leaves membership unverified instead of ending the call.
 */
export async function collectStudyUnits(
  source: Source,
  studies: ReadonlySet<string>,
  advertised: boolean,
) {
  const { client, connection, ctx, warnings } = source;
  const units = new Set<string>();
  if (!advertised) {
    warnings.push(
      'Study membership cannot be checked by unit because GET /observationunits is unavailable.',
    );
    return { units, partial: true };
  }
  let partial = false;
  const routes = Array.from(studies, (id) => ({
    id,
    route: {
      kind: 'get' as const,
      path: '/observationunits',
      service: 'observationunits',
      filters: { studyDbId: id },
    },
  }));
  const coverage = await collectFindRoutes<Row>({
    client,
    connection,
    ctx,
    routes,
    warnings,
    collection: { bestEffort: true, warnings },
    consume(id, rows) {
      for (const row of rows) {
        if (
          row.studyDbId === id &&
          typeof row.observationUnitDbId === 'string' &&
          row.observationUnitDbId.trim()
        )
          units.add(row.observationUnitDbId);
        else partial = true;
      }
    },
  });
  const failed = coverage.filter((item) => item.status === 'failed');
  if (failed.length)
    warnings.push(
      `Study membership could not be checked for ${failed.map((item) => `${item.id} (${item.reason})`).join(', ')}. GET /observationunits failed. Only verified matches are included.`,
    );
  partial ||= coverage.some((item) => item.status === 'partial' || item.status === 'unprocessed');
  if (partial)
    warnings.push(
      'Study membership lookup was incomplete or returned inconsistent units. Only verified matches are included.',
    );
  partial ||= failed.length > 0;
  return { units, partial };
}
