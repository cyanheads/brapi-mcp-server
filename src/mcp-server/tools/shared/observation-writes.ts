/**
 * @fileoverview Settle both observation write routes before reporting either
 * outcome. What the server echoes is evidence about the rows it returned, never
 * about the ones it left out.
 * @module mcp-server/tools/shared/observation-writes
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import { asSentences, type WriteOutcome } from '@/services/brapi-client/brapi-client.js';
import { reportedErrors } from '@/services/brapi-client/status-message.js';
import type { BrapiEnvelope, ResolvedAuth } from '@/services/brapi-client/types.js';

type Method = 'POST' | 'PUT';

interface Write {
  answer: Promise<BrapiEnvelope<unknown>>;
  /** Rows in the request body. */
  rows: number;
}

/** One observation as the server returned it, with the fields it filled in. */
interface EchoedRow {
  observationDbId?: string;
  observationUnitDbId?: string;
  observationVariableDbId?: string;
  value?: string;
}

const VERBS = {
  not_sent: 'were not sent',
  rejected: 'failed',
  unconfirmed: 'could not be confirmed',
} as const satisfies Record<WriteOutcome | 'rejected', string>;

/** A fulfilled branch with no echoed rows still succeeded. Unattempted branches never count. */
export async function settleObservationWrites(
  post: Write | undefined,
  put: Write | undefined,
  rows: readonly { observationDbId?: string | undefined }[],
  ctx: Context,
  login: ResolvedAuth | undefined,
) {
  const [created, updated] = await Promise.allSettled([post?.answer, put?.answer]);
  if (ctx.signal.aborted) throw requestCancelled('Observation submission cancelled.');

  function failure(method: Method, error: McpError) {
    const { status, reason, upstreamMessage, retryAfter, networkCode, outcome } = error.data ?? {};
    const known: WriteOutcome | undefined =
      outcome === 'not_sent' || outcome === 'unconfirmed' ? outcome : undefined;
    return {
      method,
      outcome: known ?? ('rejected' as const),
      rowIndexes: rows.flatMap((row, i) =>
        Boolean(row.observationDbId) === (method === 'PUT') ? [i] : [],
      ),
      code: error.code,
      ...(typeof reason === 'string' && { reason }),
      ...(typeof status === 'number' && { status }),
      ...(typeof networkCode === 'string' && { networkCode }),
      ...(typeof retryAfter === 'number' && { retryAfter }),
      ...(typeof upstreamMessage === 'string' && { upstreamMessage }),
      recovery:
        (typeof reason === 'string' ? ctx.recoveryFor(reason).recovery?.hint : undefined) ??
        // A refusal's own hint speaks of reads, so only a stamped outcome brings one.
        (known && hintOf(error)) ??
        'Check the study before submitting only the affected rows again.',
    };
  }

  if (created.status === 'rejected' && updated.status === 'rejected') {
    const primary = reportable(created.reason);
    const failures = [failure('POST', primary), failure('PUT', reportable(updated.reason))];
    const summary = failures
      .map((f) =>
        [
          `${f.method} rows [${f.rowIndexes.join(', ')}] ${VERBS[f.outcome]} (${[`code ${f.code}`, f.reason, f.status && `HTTP ${f.status}`, f.networkCode].filter(Boolean).join(', ')}).`,
          f.upstreamMessage && asSentences(f.upstreamMessage),
          f.retryAfter !== undefined && `Wait ${f.retryAfter} s.`,
          f.recovery,
        ]
          .filter(Boolean)
          .join(' '),
      )
      .join('\n');
    const { outcome: _postOnly, ...data } = primary.data ?? {};
    const nothingSent = failures.every((f) => f.outcome === 'not_sent');
    throw new McpError(
      primary.code,
      summary,
      {
        ...data,
        failures,
        ...(!nothingSent && { retryable: false }),
        recovery: {
          // Both methods were kept back by the same thing.
          hint:
            (nothingSent && failures[0]?.recovery) ||
            'Review each method separately before resubmitting affected rows.',
        },
      },
      { cause: primary },
    );
  }
  if (created.status === 'rejected' && !put) throw created.reason;
  if (updated.status === 'rejected' && !post) throw updated.reason;

  const postAnswer = created.status === 'fulfilled' ? created.value : undefined;
  const putAnswer = updated.status === 'fulfilled' ? updated.value : undefined;
  const createdRows = echoedRows(postAnswer?.result);
  const updatedRows = echoedRows(putAnswer?.result);
  return {
    posted: createdRows.rows,
    updated: updatedRows.rows.filter(
      (row): row is EchoedRow & { observationDbId: string } => row.observationDbId !== undefined,
    ),
    succeeded: [
      ...(post && postAnswer ? [success('POST', postAnswer, post.rows, createdRows, login)] : []),
      ...(put && putAnswer ? [success('PUT', putAnswer, put.rows, updatedRows, login)] : []),
    ],
    failure:
      created.status === 'rejected'
        ? failure('POST', reportable(created.reason))
        : updated.status === 'rejected'
          ? failure('PUT', reportable(updated.reason))
          : undefined,
  };
}

/** Only a classified failure can stand beside the other method. A cancellation ends the call. */
function reportable(error: unknown): McpError {
  if (error instanceof McpError && error.code !== JsonRpcErrorCode.RequestCancelled) return error;
  throw error;
}

function hintOf(error: McpError): string | undefined {
  const recovery = error.data?.recovery;
  if (typeof recovery !== 'object' || recovery === null || !('hint' in recovery)) return;
  return typeof recovery.hint === 'string' ? recovery.hint : undefined;
}

/** A 2xx answer, with a note wherever its echo alone would mislead. */
function success(
  method: Method,
  envelope: BrapiEnvelope<unknown>,
  sent: number,
  { rows, missingIds }: ReturnType<typeof echoedRows>,
  login: ResolvedAuth | undefined,
) {
  const reported = reportedErrors(envelope.metadata, login);
  const returned = rows.length;
  const notes: string[] = [];
  if (returned < sent) {
    notes.push(
      `The server answered with success but returned ${returned} of the ${sent} sent ${sent === 1 ? 'row' : 'rows'}${reported ? ' and reported an error' : ''}. Rows that did not come back may still be stored.`,
    );
  } else if (reported) {
    notes.push('The server answered with success but also reported an error.');
  }
  if (missingIds) {
    notes.push(
      `${missingIds} returned ${missingIds === 1 ? 'row lacks' : 'rows lack'} an observationDbId. Storage of those rows is unconfirmed.`,
    );
  }
  if (notes.length) notes.push('Check the study before resubmitting any rows.');
  return {
    method,
    sent,
    returned,
    ...(notes.length > 0 && { note: notes.join(' ') }),
    ...(reported?.message && { upstreamMessage: reported.message }),
  };
}

/** Records in a write's answer: a list, a `data` list, or one bare observation. */
function echoedRows(result: unknown) {
  const rows: EchoedRow[] = [];
  let missingIds = 0;
  if (typeof result !== 'object' || result === null) return { rows, missingIds };
  const records: unknown[] = Array.isArray(result)
    ? result
    : 'data' in result && Array.isArray(result.data)
      ? result.data
      : 'observationDbId' in result
        ? [result]
        : [];
  for (const row of records) {
    if (typeof row !== 'object' || row === null) continue;
    const echoed: EchoedRow = {};
    for (const key of [
      'observationDbId',
      'observationUnitDbId',
      'observationVariableDbId',
      'value',
    ] as const) {
      const value = (row as Record<string, unknown>)[key];
      if (typeof value === 'string' || typeof value === 'number') echoed[key] = String(value);
    }
    if (!echoed.observationDbId?.trim()) {
      delete echoed.observationDbId;
      missingIds++;
    }
    rows.push(echoed);
  }
  return { rows, missingIds };
}
