/**
 * @fileoverview Raw list preview sizing and page-aware canvas staging.
 * @module mcp-server/tools/shared/raw-preview
 */

import type { BrapiPagination } from '@/services/brapi-client/types.js';
import {
  type DataframeHandle,
  extractListRows,
  noteSpillStop,
  type SpillInput,
  spillToCanvas,
  stagedDataframeNotice,
  toDataframeHandle,
} from './find-helpers.js';
import { renderRawRows, selectPreviewRows } from './inline-preview.js';
import { PageWalk, paginationBound } from './pagination.js';

/** Use validated bounds for staging and keep the original envelope for rendering. */
export function rawPageBounds(pagination?: BrapiPagination) {
  const pages = paginationBound(pagination?.totalPages);
  const size = paginationBound(pagination?.pageSize);
  return {
    totalCount: paginationBound(pagination?.totalCount),
    ...(pages !== undefined && { firstPageTotalPages: pages }),
    ...(size && { firstPageServedSize: size }),
  };
}

const NON_EQUALITY_FILTERS = new Set([
  'page',
  'pagesize',
  'pagetoken',
  'sortby',
  'sortorder',
  'start',
  'end',
  'authorization',
]);

/** These /pedigree controls return relatives beside the germplasm that the filters select. */
const PEDIGREE_EXPANSIONS = new Set(['pedigreedepth', 'progenydepth', 'includefulltree']);

function comparableValues(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  if (
    !values.every(
      (v) => (typeof v === 'string' && v.trim()) || typeof v === 'number' || typeof v === 'boolean',
    )
  )
    return [];
  return values.map(String);
}

/** A missing field proves nothing. For a list field, one matching element satisfies the filter. */
function rawFilterWarnings(
  filters: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
): string[] {
  const warnings: string[] = [];
  const entries = Object.entries(filters);
  if (
    entries.some(
      ([key, value]) =>
        PEDIGREE_EXPANSIONS.has(key.toLowerCase()) &&
        !['', '0', 'false'].includes(String(value ?? '').toLowerCase()),
    )
  )
    return warnings;
  for (const [key, value] of entries) {
    const lower = key.toLowerCase();
    if (
      NON_EQUALITY_FILTERS.has(lower) ||
      lower.endsWith('rangestart') ||
      lower.endsWith('rangeend') ||
      lower.endsWith('token') ||
      lower.endsWith('password') ||
      lower.endsWith('key') ||
      lower.endsWith('secret')
    )
      continue;
    const expected = comparableValues(value);
    if (!expected.length || expected.some((v) => v.includes('%') || v.includes('*'))) continue;
    const allowed = new Set(expected.map((v) => v.toLowerCase()));
    const singular = key.endsWith('s') ? key.slice(0, -1) : key;
    for (const row of rows) {
      const field = Object.hasOwn(row, key) ? key : singular;
      if (!Object.hasOwn(row, field)) continue;
      const observed = comparableValues(row[field]);
      if (!observed.length || observed.some((v) => allowed.has(v.toLowerCase()))) continue;
      warnings.push(
        `Filter '${key}' conflicts with a returned row (${field} = ${JSON.stringify(row[field])}). The list may be unfiltered.`,
      );
      break;
    }
  }
  return warnings;
}

/** Keep envelope siblings while bounding raw list rows and retaining omitted data. */
export async function previewRawResult(
  raw: unknown,
  input: Omit<SpillInput<Record<string, unknown>>, 'firstPage'>,
  explicitPage: boolean,
): Promise<{ result: unknown; dataframe?: DataframeHandle }> {
  const rows = extractListRows(raw);
  if (rows === null || rows.length === 0) return { result: raw };
  const nested = !Array.isArray(raw);
  const selection = selectPreviewRows(rows, input.loadLimit, (prefix) =>
    renderRawRows(prefix, nested),
  );
  const bounds = new PageWalk(
    input.totalCount,
    input.firstPageTotalPages,
    input.firstPageServedSize,
  );
  const more = bounds.advance(0, rows.length, input.loadLimit) === 'more';
  const inline = !selection.bound && (explicitPage || !more);
  const warnings: string[] = [];
  let fetched = rows;

  let dataframe: DataframeHandle | undefined;
  if (!explicitPage && more) {
    const spill = await spillToCanvas({ ...input, firstPage: rows });
    const warning = noteSpillStop(input.ctx, input.source, spill, input.totalCount);
    if (warning) warnings.push(warning);
    fetched = spill.fullRows;
    if (!spill.dataframe) throw new Error('Raw spill returned no dataframe for nonempty rows.');
    dataframe = toDataframeHandle(spill.dataframe);
  } else if (!inline) {
    dataframe = toDataframeHandle(
      await input.bridge.registerDataframe(input.ctx, {
        source: input.source,
        baseUrl: input.connection.baseUrl,
        query: input.filters,
        rows,
      }),
    );
  }
  warnings.push(...rawFilterWarnings(input.filters, fetched));
  if (warnings.length) input.ctx.enrich({ warnings });
  if (!dataframe) return { result: raw };
  const result = nested
    ? { ...(raw as Record<string, unknown>), data: selection.rows }
    : selection.rows;
  const bound =
    selection.bound === 'budget'
      ? 'the 24,000-byte inline budget bound the preview'
      : selection.bound === 'loadLimit'
        ? `loadLimit (${input.loadLimit}) bound the preview`
        : 'the upstream first page is the inline preview';
  const coverage = explicitPage
    ? 'The dataframe contains only the requested upstream page; fetch the next upstream page using its pagination, independently of SQL offsets.'
    : dataframe.maxRows !== undefined
      ? `The dataframe contains the first ${dataframe.rowCount} rows. The row cap stopped the upstream walk.`
      : 'The dataframe contains every fetched row; its truncated flag and warnings disclose an incomplete upstream walk.';
  const continuation =
    selection.rows.length === 0
      ? 'Use a narrower projection (SELECT only the needed columns) or aggregation before retrying.'
      : 'Start a deterministic ORDER BY with LIMIT/OFFSET on the staged table at OFFSET 0, then advance OFFSET by rows actually shown by each SQL call; upstream page order may differ.';
  input.ctx.enrich.truncated({
    shown: selection.rows.length,
    cap: input.loadLimit,
    guidance: `Raw result shows ${selection.rows.length} row(s): ${bound}. ${stagedDataframeNotice([dataframe])} ${coverage} ${continuation}`,
  });
  return { result, dataframe };
}
