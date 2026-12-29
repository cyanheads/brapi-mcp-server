/**
 * @fileoverview Preserve SGN exact matches and retry unresolved names in the same scope.
 * @module mcp-server/tools/shared/load-named-rows
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import type { BrapiClient } from '@/services/brapi-client/index.js';
import type { BrapiDialect } from '@/services/brapi-dialect/index.js';
import type { RegisteredServer } from '@/services/server-registry/index.js';
import {
  appliedFindFilters,
  type FindRoute,
  type LoadedRows,
  loadInitialFindPage,
} from './find-helpers.js';
import { nameKey } from './name-match.js';

type Row = Record<string, unknown>;

/** One bounded fallback across all missing names, with scalar GET dimensions preserved. */
export async function loadNamedRows(input: {
  client: BrapiClient;
  connection: RegisteredServer;
  route: FindRoute;
  dialect: BrapiDialect;
  loadLimit: number;
  ctx: Context;
  normalizeRow: ((row: Row) => Row) | undefined;
  warnings: string[];
  resource: 'location' | 'study';
}): Promise<LoadedRows<Row> & { reportNames?: (rows: Row[]) => void }> {
  const { client, connection, route, loadLimit, ctx, normalizeRow, resource, warnings } = input;
  const options = normalizeRow ? { normalizeRow } : {};
  const wireKey = resource === 'location' ? 'locationNames' : 'studyName';
  const field = `${resource}Name`;
  const id = `${resource}DbId`;
  const requested = appliedFindFilters(route)[wireKey];
  const names = new Set(
    (Array.isArray(requested) ? requested : [requested]).filter(
      (item): item is string => typeof item === 'string' && !!item.trim(),
    ),
  );
  if (!input.dialect.sgnNameSearch || route.kind !== 'get' || !names.size)
    return loadInitialFindPage<Row>(client, connection, route, loadLimit, ctx, options);

  const collection = { warnings, budget: { pages: 0, rows: 0 } };
  const exact = await loadInitialFindPage<Row>(client, connection, route, loadLimit, ctx, {
    ...options,
    collection,
  });
  for (const row of exact.rows) if (typeof row[field] === 'string') names.delete(row[field]);
  if (!names.size) return exact;

  const { fanout, filters, ...base } = route;
  const { [wireKey]: _names, ...scope } = filters;
  const dimensions = fanout?.dimensions.filter(([key]) => key !== wireKey);
  const fallback = {
    ...base,
    filters: scope,
    ...(dimensions?.length && { fanout: { dimensions, warnings } }),
  };
  const local = await loadInitialFindPage<Row>(client, connection, fallback, loadLimit, ctx, {
    ...options,
    collection: { ...collection, bestEffort: true },
  });
  const missing = Array.from(names, (name) => ({ name, key: nameKey(name) }));
  const matches = (row: Row) => {
    const name = row[field];
    const key = typeof name === 'string' ? nameKey(name) : '';
    return missing.filter((item) => item.key && key.includes(item.key));
  };
  const seen = new Set(exact.rows.map((row) => row[id]));
  const rows = exact.rows;
  for (const row of local.rows) if (!seen.has(row[id]) && matches(row).length) rows.push(row);
  const reasons = [...new Set([exact.partialReason, local.partialReason])].filter(Boolean);
  return {
    rows,
    hasMore: false,
    pagesFetched: exact.pagesFetched + local.pagesFetched,
    ...(reasons.length
      ? { partialReason: `SGN name search incomplete: ${reasons.join('; ')}` }
      : { totalCount: rows.length }),
    reportNames(kept) {
      const found = new Set(kept.flatMap((row) => matches(row).map((item) => item.name)));
      const unresolved = Array.from(names).filter((name) => !found.has(name));
      warnings.push(
        `SGN ${resource} names matched locally: ${JSON.stringify([...found])}. Names unresolved: ${JSON.stringify(unresolved)}. Checked ${local.rows.length} distinct rows without the name filter${local.partialReason ? ` (partial coverage: ${local.partialReason})` : ''}.`,
      );
    },
  };
}
