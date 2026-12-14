/**
 * @fileoverview Join field design to long phenotype rows after primary observation collection.
 * @module mcp-server/tools/shared/phenotype-design
 */
import { JsonRpcErrorCode, McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import {
  type BrapiEnvelope,
  callDeadlineAt,
  isPrivateAddressBlocked,
} from '@/services/brapi-client/index.js';
import { supportsMethod } from '@/services/capability-registry/supports-method.js';
import { companionRequestOptions, extractListRows, MAX_SPILLOVER_PAGES } from './find-helpers.js';
import {
  type NormObs,
  type PullStudyObservationsArgs,
  readPosition,
  type StudyObservationOutcome,
} from './observations.js';
import { PageWalk } from './pagination.js';

type DesignContext = Omit<PullStudyObservationsArgs, 'input' | 'studyDbId' | 'warnings'>;
type Unit = Record<string, unknown>;

/** One companion deadline for all studies. Only observations lacking their own position are updated. */
export async function enrichPhenotypeDesign(
  outcomes: StudyObservationOutcome[],
  args: DesignContext,
  warnings: string[],
) {
  const { config, ctx } = args;
  const deadline = Math.min(
    callDeadlineAt(ctx, config.callDeadlineMs),
    Date.now() + config.companionTimeoutMs,
  );
  const studies = new Map<
    string,
    { rows: NormObs[]; source: StudyObservationOutcome['designSource'] }
  >();
  for (const { studyDbId, observations, designSource } of outcomes) {
    if (!observations?.length) continue;
    const study = studies.get(studyDbId) ?? { rows: [], source: designSource };
    for (const row of observations) if (!row.position) study.rows.push(row);
    if (Array.isArray(designSource)) study.source = designSource;
    if (study.rows.length) studies.set(studyDbId, study);
  }

  const pending = [...studies];
  for (let start = 0; start < pending.length; start += config.maxConcurrentRequests) {
    const batch = pending.slice(start, start + config.maxConcurrentRequests);
    const results = await Promise.all(
      batch.map(async ([studyDbId, { rows, source }]) => {
        const notes: string[] = [];
        const wanted = new Set(
          rows.map((row) => row.observationUnitDbId).filter((id) => id?.trim()),
        );
        const positions = new Map<string, NormObs['position']>();
        const collect = (units: Unit[], seen?: Set<string>) => {
          for (const unit of units) {
            const id = unit.observationUnitDbId;
            if (unit.studyDbId !== studyDbId || typeof id !== 'string' || !id.trim()) continue;
            // Pagination needs all unit identities, including plots with no observations.
            seen?.add(id);
            if (!wanted.has(id)) continue;
            // Two units claiming one identity cannot safely identify a plot.
            positions.set(
              id,
              positions.has(id) ? undefined : readPosition(unit.observationUnitPosition),
            );
          }
        };
        if (Array.isArray(source)) collect(source);
        else if (source === 'standard' && wanted.size) {
          const stop = await walkUnits(args, studyDbId, deadline, notes, collect);
          if (stop)
            notes.push(`Study '${studyDbId}': field design lookup stopped because ${stop}.`);
        }
        let missing = 0;
        for (const row of rows) {
          const position = row.observationUnitDbId && positions.get(row.observationUnitDbId);
          if (position) row.position = position;
          else missing++;
        }
        if (missing)
          notes.push(
            `Study '${studyDbId}': field design is unknown for ${missing} ${missing === 1 ? 'observation' : 'observations'} without an unambiguous unit position. Null design values do not establish that a plot is absent.`,
          );
        return notes;
      }),
    );
    for (const notes of results) warnings.push(...notes);
  }
}

async function walkUnits(
  { client, connection, config, ctx, profile, dialect, loadLimit }: DesignContext,
  studyDbId: string,
  deadline: number,
  warnings: string[],
  collect: (units: Unit[], seen: Set<string>) => void,
): Promise<string | undefined> {
  if (!supportsMethod(profile.observationunits, 'GET'))
    return 'the server does not advertise GET /observationunits';
  const scope = { studyDbIds: [studyDbId] };
  const adapted = dialect.adaptGetFilters('observationunits', scope);
  if (!Object.keys(adapted.filters).length)
    return 'the server cannot scope /observationunits by study';
  const pageSize = Math.min(config.pageSize, loadLimit);
  const walk = new PageWalk();
  const seen = new Set<string>();
  let scanned = 0;
  let previous: string | undefined;
  for (let page = 0; page < MAX_SPILLOVER_PAGES; page++) {
    const deadlineMs = deadline - Date.now();
    if (deadlineMs <= 0) return 'the lookup deadline expired';
    let envelope: BrapiEnvelope<unknown>;
    try {
      envelope = await client.get(connection.baseUrl, '/observationunits', ctx, {
        ...companionRequestOptions(connection, dialect, config, warnings, {
          ...scope,
          page,
          pageSize,
        }),
        deadlineMs,
        timeoutMs: deadlineMs,
      });
    } catch (error) {
      if (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
        throw requestCancelled('Field design lookup cancelled.');
      if (
        isPrivateAddressBlocked(error) ||
        (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
      )
        throw error;
      return `GET /observationunits page ${page + 1} failed`;
    }
    if (ctx.signal.aborted) throw requestCancelled('Field design lookup cancelled.');
    const units = extractListRows<Unit>(envelope.result);
    if (!units) return `GET /observationunits returned an invalid unit page (${page + 1})`;
    const signature = JSON.stringify(units);
    if (signature === previous && units.length)
      return `page ${page + 1} repeated the previous unit page`;
    previous = signature;
    const state = walk.advance(page, units.length, pageSize, envelope.metadata?.pagination);
    if (state === 'empty_page_before_total')
      return `page ${page + 1} was empty before the unit total`;
    if (state !== 'last' && state !== 'more' && state !== 'short_terminal')
      return `page ${page + 1} had inconsistent unit pagination (${state})`;
    collect(units.slice(0, loadLimit - scanned), seen);
    scanned += units.length;
    if (state === 'short_terminal' && seen.size !== scanned)
      return `the shorter final page may overlap earlier pages or contain unverifiable unit identities`;
    if (scanned <= loadLimit && state !== 'more') return;
    if (scanned >= loadLimit) return `the unit scan reached loadLimit (${loadLimit})`;
  }
  return `the unit scan reached the ${MAX_SPILLOVER_PAGES}-page cap`;
}
