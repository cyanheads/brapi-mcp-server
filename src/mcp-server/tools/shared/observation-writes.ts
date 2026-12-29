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
  const posted = echoedRows(postAnswer?.result);
  const put2xx = echoedRows(putAnswer?.result);
  return {
    posted,
    updated: put2xx.filter(
      (row): row is EchoedRow & { observationDbId: string } => row.observationDbId !== undefined,
    ),
    succeeded: [
      ...(post && postAnswer ? [success('POST', postAnswer, post.rows, posted.length, login)] : []),
      ...(put && putAnswer ? [success('PUT', putAnswer, put.rows, put2xx.length, login)] : []),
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
  returned: number,
  login: ResolvedAuth | undefined,
) {
  const reported = reportedErrors(envelope.metadata, login);
  const fewer = returned < sent;
  const note = fewer
    ? `The server answered with success but returned ${returned} of the ${sent} sent ${sent === 1 ? 'row' : 'rows'}${reported ? ' and reported an error' : ''}. Rows that did not come back may still be stored. Check the study before resubmitting them.`
    : reported
      ? 'The server answered with success but also reported an error. Check the study before resubmitting any rows.'
      : undefined;
  return {
    method,
    sent,
    returned,
    ...(note && { note }),
    ...(reported?.message && { upstreamMessage: reported.message }),
  };
}

/** Records in a write's answer: a list, a `data` list, or one bare observation. */
function echoedRows(result: unknown): EchoedRow[] {
  if (typeof result !== 'object' || result === null) return [];
  const rows: unknown[] = Array.isArray(result)
    ? result
    : 'data' in result && Array.isArray(result.data)
      ? result.data
      : 'observationDbId' in result
        ? [result]
        : [];
  return rows.flatMap((row) => {
    if (typeof row !== 'object' || row === null) return [];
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
    return [echoed];
  });
}
