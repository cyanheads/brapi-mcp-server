/**
 * @fileoverview Variant coordinate metadata for the genotype matrix text
 * formats — the `/variants` pull that supplies CHROM/POS/REF/ALT (VCF-lite) and
 * the `.map` coordinates plus allele labels (PLINK), and the field extraction
 * and position conversion behind it.
 *
 * @module mcp-server/tools/shared/variant-metadata
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import type { BrapiClient } from '@/services/brapi-client/index.js';
import type { BrapiDialect } from '@/services/brapi-dialect/index.js';
import { supportsMethod } from '@/services/capability-registry/supports-method.js';
import type { CapabilityProfile } from '@/services/capability-registry/types.js';
import type { RegisteredServer } from '@/services/server-registry/index.js';
import {
  asString,
  type BrapiListResult,
  buildRequestOptions,
  extractListRows,
  findPageWalk,
  noteOnce,
  pageFailure,
  pageWarning,
  readList,
} from './find-helpers.js';
import { genotypeSearchPages } from './genotype-calls.js';
import { PageWalk } from './pagination.js';

/** Per-variant coordinate metadata used to populate VCF/PLINK position columns. */
export interface VariantMeta {
  alt?: string;
  altByIndex?: (string | undefined)[];
  chrom?: string;
  pos?: string;
  ref?: string;
}

/** Max variant records scanned when pulling coordinate metadata for vcf/plink. */
const MAX_VARIANT_METADATA_ROWS = 50_000;
const VARIANT_METADATA_PAGE_SIZE = 1_000;

interface CollectVariantMetadataArgs {
  client: BrapiClient;
  connection: RegisteredServer;
  ctx: Context;
  dialect: BrapiDialect;
  neededIds: Set<string>;
  supported?: CapabilityProfile['supported'];
  variantSetDbId: string;
  warnings: string[];
}

/**
 * Page `/variants?variantSetDbId=…` and build a `variantDbId → VariantMeta` map
 * (CHROM/POS/REF/ALT) for the variants in the matrix. Best-effort: a dropped
 * filter, missing endpoint, or fetch error degrades to placeholders plus a
 * warning rather than failing the export. Stops early once every needed variant
 * is covered.
 */
export async function collectVariantMetadata(
  args: CollectVariantMetadataArgs,
): Promise<Map<string, VariantMeta>> {
  const { client, connection, dialect, variantSetDbId, neededIds, ctx, warnings } = args;
  const meta = new Map<string, VariantMeta>();
  let page = 0;
  try {
    const body = { variantSetDbIds: [variantSetDbId] };
    const adapted = dialect.adaptGetFilters('variants', body);
    const search =
      !supportsMethod(args.supported?.variants, 'GET') &&
      supportsMethod(args.supported?.['search/variants'], 'POST') &&
      !dialect.disabledSearchEndpoints?.has('variants')
        ? genotypeSearchPages(args, 'variants', body, VARIANT_METADATA_PAGE_SIZE)
        : undefined;
    if (!search && adapted.dropped.length > 0 && Object.keys(adapted.filters).length === 0) {
      warnings.push(
        `Variant metadata pull skipped: dialect '${dialect.id}' dropped the variantSetDbId filter on /variants. CHROM/POS/REF/ALT use placeholders.`,
      );
      return meta;
    }

    const advance = findPageWalk('variants', new PageWalk(), VARIANT_METADATA_PAGE_SIZE);
    let scanned = 0;
    for (; meta.size < neededIds.size; page++) {
      if (ctx.signal.aborted)
        throw requestCancelled('Genotype matrix export cancelled by the caller.');
      if (scanned >= MAX_VARIANT_METADATA_ROWS) {
        // Placeholders for unscanned variants look like coordinates the server
        // lacks, so say how many the cap left uncovered.
        warnings.push(
          `The /variants metadata scan stopped at its ${MAX_VARIANT_METADATA_ROWS.toLocaleString('en-US')}-row cap with ${neededIds.size - meta.size} of the ${neededIds.size} matrix variants uncovered: their CHROM/POS/REF/ALT are placeholders ("." in VCF, "0" in PLINK) because the scan never reached them.`,
        );
        break;
      }
      const envelope = search
        ? await search(page)
        : await client.get<BrapiListResult<Record<string, unknown>>>(
            connection.baseUrl,
            '/variants',
            ctx,
            buildRequestOptions(connection, {
              ...(adapted.filters as Record<
                string,
                string | number | boolean | readonly (string | number)[] | undefined
              >),
              pageSize: VARIANT_METADATA_PAGE_SIZE,
              page,
            }),
          );
      if (ctx.signal.aborted)
        throw requestCancelled('Genotype matrix export cancelled by the caller.');
      noteOnce(warnings, readList(envelope, connection, '/variants').note);
      const rows = extractListRows(envelope.result);
      if (!rows) {
        warnings.push(
          `Variant metadata scan stopped at page ${page} because the server did not return a list of variants. Uncovered variants use placeholders.`,
        );
        break;
      }
      const step = advance(page, rows, envelope.metadata?.pagination);
      const exceedsLimit = rows.length > MAX_VARIANT_METADATA_ROWS - scanned;
      for (const r of rows) {
        if (scanned >= MAX_VARIANT_METADATA_ROWS) break;
        scanned++;
        const vid = asString(r.variantDbId);
        if (!vid || !neededIds.has(vid)) continue;
        meta.set(vid, extractVariantMeta(r));
        if (meta.size === neededIds.size) return meta;
      }
      // Coordinates are kept by variant ID, so a page with contradictory bounds still supplies them.
      if (step !== 'last' && step !== 'more') {
        warnings.push(
          `Variant metadata scan stopped because ${pageWarning(page, step)}. Uncovered variants use placeholder coordinates and allele labels.`,
        );
        break;
      }
      if (step === 'last' && !exceedsLimit) break;
    }
  } catch (err) {
    if (ctx.signal.aborted || (err instanceof Error && err.name === 'AbortError'))
      throw requestCancelled('Genotype matrix export cancelled by the caller.');
    warnings.push(
      `Variant metadata could not be fully retrieved: ${pageFailure(page, err)}. Coordinates and allele labels use fallbacks where metadata is missing.`,
    );
  }
  return meta;
}

function extractVariantMeta(r: Record<string, unknown>): VariantMeta {
  const meta: VariantMeta = {};
  const chrom = asString(r.referenceName);
  if (chrom) meta.chrom = chrom;
  const position = exportPosition(r.start);
  if (position !== undefined) meta.pos = String(position);
  const ref = asString(r.referenceBases);
  if (ref) meta.ref = ref;
  const altRaw = r.alternateBases;
  if (Array.isArray(altRaw)) {
    const alts = altRaw.filter((a): a is string => typeof a === 'string' && a.length > 0);
    if (alts.length > 0) meta.alt = alts.join(',');
    meta.altByIndex = altRaw.map(indexedAlleleLabel);
  } else {
    const alt = asString(altRaw);
    if (alt) {
      meta.alt = alt;
      meta.altByIndex = alt.split(',').map(indexedAlleleLabel);
    }
  }
  return meta;
}

/** An allele label usable for a genotype index: trimmed, never blank, `0`, or `.`. */
export function indexedAlleleLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const label = value.trim();
  if (label && label !== '0' && label !== '.') {
    return label;
  }
  return;
}

/** BrAPI Variant.start is zero-based; VCF POS and PLINK base-pair positions are one-based. */
function exportPosition(start: unknown): number | undefined {
  let value = start;
  if (typeof start === 'string') {
    const text = start.trim();
    if (!text || ['0x', '0o', '0b'].includes(text.slice(0, 2).toLowerCase())) return;
    value = Number(text);
  }
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value >= Number.MAX_SAFE_INTEGER
  )
    return;
  return value + 1;
}
