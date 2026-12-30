/**
 * @fileoverview Low-level HTTP client for BrAPI v2 servers. Handles URL
 * construction, header assembly, JSON envelope parsing, retry with exponential
 * backoff, and the async-search poll loop
 * (`POST /search/{noun}` → `searchResultsDbId` → `GET /search/{noun}/{id}`).
 * Stateless across connections — callers pass `baseUrl` and resolved auth per
 * call; connection state is owned by `ServerRegistry` (added in a later phase).
 *
 * @module services/brapi-client/brapi-client
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  forbidden,
  invalidRequest,
  JsonRpcErrorCode,
  McpError,
  notFound,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
  timeout,
  unauthorized,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { FetchWithTimeoutOptions, RetryAttempt } from '@cyanheads/mcp-ts-core/utils';
import {
  defaultIsTransient,
  fetchWithTimeout,
  sanitization,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import {
  CALL_DEADLINE_REASON,
  callDeadlineAt,
  callDeadlineExceeded,
  UPSTREAM_TIMEOUT_HINT,
} from './call-deadline.js';
import { sendBody } from './send-body.js';
import { statusMessage } from './status-message.js';
import type {
  BinaryResponse,
  BrapiEnvelope,
  BrapiRequestOptions,
  ResolvedAuth,
  SearchResponse,
} from './types.js';
import { DIALECT_ALL_DROPPED_REASON, PRIVATE_ADDRESS_BLOCKED_REASON } from './types.js';

/**
 * Signature of the underlying HTTP fetcher. `Context extends RequestContext`,
 * so the handler context passes straight through to `fetchWithTimeout`.
 */
export type Fetcher = (
  url: string | URL,
  timeoutMs: number,
  context: Context,
  options?: FetchWithTimeoutOptions,
) => Promise<Response>;

/** Writes ask for `redirect: 'manual'`, so {@link sendBody} decides where their body may go. */
const defaultFetcher: Fetcher = (url, timeoutMs, context, options) => {
  const { body, method, redirect, ...rest } = options ?? {};
  return redirect === 'manual' &&
    typeof body === 'string' &&
    (method === 'POST' || method === 'PUT')
    ? sendBody(url, timeoutMs, context, { ...rest, method, body }, 'without-login')
    : fetchWithTimeout(url, timeoutMs, context, options);
};

/**
 * What is known about the rows of a write that failed, as `data.outcome` on the
 * error: `not_sent` stored nothing, `unconfirmed` may have stored them. A write
 * the server definitively refused carries none.
 */
export type WriteOutcome = 'not_sent' | 'unconfirmed';

/** A failed response cannot establish whether the create was committed. */
export const CHECK_STUDY_HINT =
  'The observations may have been stored. Check the study before resubmitting any missing rows.';

/** An update names the record it writes, so a second one changes nothing more. */
export const RESEND_UPDATES_HINT =
  'Sending the same updates again is safe. Check the study for the new values if it keeps failing.';

export const NOT_SENT_HINT =
  'Nothing was stored. Submit these rows again once the server can be reached, or ask the operator to check the base URL configured for this alias.';

/** HTTP 425 refuses the request before processing it. */
export const TOO_EARLY_HINT =
  'The server refused early data. Retry only the refused rows after the connection is established.';

export class BrapiClient {
  constructor(
    private readonly serverConfig: ServerConfig,
    private readonly fetcher: Fetcher = defaultFetcher,
  ) {}

  /**
   * GET /{path} with optional query params and auth. When `options.dialect` is
   * supplied, `params` are routed through the dialect adapter at the client
   * edge — single source of truth for plural/singular translation across every
   * call site (find_* tools, FK lookups, count probes). Throws a structured
   * `validationError` (with `data.reason = DIALECT_ALL_DROPPED_REASON`) when
   * the dialect drops every supplied filter, so callers can detect and skip
   * without parsing message text.
   */
  async get<T>(
    baseUrl: string,
    path: string,
    ctx: Context,
    options: BrapiRequestOptions = {},
  ): Promise<BrapiEnvelope<T>> {
    const params = applyDialectToParams(path, options);
    return await this.withBudget(`GET ${path}`, ctx, options, async ({ signal }) => {
      const response = await this.doFetch(
        this.buildUrl(baseUrl, path, params),
        ctx,
        { method: 'GET', headers: this.buildHeaders(options.auth), signal },
        options.timeoutMs ?? (options.useCallBudget ? this.serverConfig.callDeadlineMs : undefined),
        options.singleton === true,
      );
      return this.parseEnvelope<T>(response);
    });
  }

  /**
   * GET /{path} returning raw bytes — used for image content and other binary
   * payloads. Honors the same retry policy as `get()`. The `accept` option
   * overrides the default `image/*`.
   */
  getBinary(
    baseUrl: string,
    path: string,
    ctx: Context,
    options: BrapiRequestOptions & { accept?: string } = {},
  ): Promise<BinaryResponse> {
    return this.withBudget(`GET ${path}`, ctx, options, async ({ signal }) => {
      const headers = this.buildHeaders(options.auth);
      headers.Accept = options.accept ?? 'image/*';
      const response = await this.doFetch(
        this.buildUrl(baseUrl, path, options.params),
        ctx,
        { method: 'GET', headers, signal },
        options.timeoutMs,
      );
      return await readBinary(response);
    });
  }

  /**
   * Fetch binary bytes from an arbitrary URL — used as a fallback when a
   * BrAPI server doesn't expose `/images/{id}/imagecontent` but the image's
   * metadata carries an `imageURL` (CDN, S3, etc.). No auth is attached; the
   * assumption is that these URLs are publicly reachable. Still honors the
   * private-IP guard, request timeout, and call deadline; never retried.
   */
  fetchBinaryUrl(url: string, ctx: Context, accept = 'image/*'): Promise<BinaryResponse> {
    return this.withBudget(
      `GET ${new URL(url).origin}`,
      ctx,
      { retryMaxAttempts: 0 },
      async ({ signal }) => {
        const response = await this.doFetch(url, ctx, {
          method: 'GET',
          headers: { Accept: accept },
          signal,
        });
        return await readBinary(response);
      },
    );
  }

  /**
   * POST /search/{noun}. Returns a discriminated union — `sync` when the
   * server returns full results inline, `async` when it returns a
   * `searchResultsDbId` the caller must poll via `getSearchResults`.
   */
  postSearch<T>(
    baseUrl: string,
    noun: string,
    body: Record<string, unknown>,
    ctx: Context,
    options: BrapiRequestOptions = {},
  ): Promise<SearchResponse<T>> {
    return this.withBudget(`POST /search/${noun}`, ctx, options, async ({ signal }) => {
      const response = await this.doFetch(
        this.buildUrl(baseUrl, `/search/${noun}`),
        ctx,
        {
          method: 'POST',
          headers: {
            ...this.buildHeaders(options.auth),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal,
        },
        options.timeoutMs,
      );
      const envelope = await this.parseEnvelope<unknown>(response);
      const asyncId = extractAsyncId(envelope);
      if (asyncId !== undefined) {
        return { kind: 'async', searchResultsDbId: asyncId } as const;
      }
      return { kind: 'sync', envelope: envelope as BrapiEnvelope<T> } as const;
    });
  }

  /**
   * POST /{path} with a JSON body. Used for write endpoints (e.g. creating
   * observations). Send once even when a retry budget is configured.
   */
  post<T>(
    baseUrl: string,
    path: string,
    body: unknown,
    ctx: Context,
    options: BrapiRequestOptions = {},
  ): Promise<BrapiEnvelope<T>> {
    return this.sendJson<T>('POST', baseUrl, path, body, ctx, options);
  }

  /**
   * PUT /{path} with a JSON body. Used for upsert / update endpoints. BrAPI
   * routes update calls (`PUT /observations`, `PUT /germplasm`) through this.
   */
  put<T>(
    baseUrl: string,
    path: string,
    body: unknown,
    ctx: Context,
    options: BrapiRequestOptions = {},
  ): Promise<BrapiEnvelope<T>> {
    return this.sendJson<T>('PUT', baseUrl, path, body, ctx, options);
  }

  /**
   * A create is sent once and an update may be retried. A 2xx envelope is
   * success for an update whatever it holds, while a create has to return rows.
   * Except for cancellation or a definitive refusal (4xx other than 408,
   * with no earlier ambiguous attempt), failures carry
   * `data.outcome` ({@link WriteOutcome}), since the caller has to know whether
   * the rows can have been stored.
   */
  private async sendJson<T>(
    method: 'POST' | 'PUT',
    baseUrl: string,
    path: string,
    body: unknown,
    ctx: Context,
    options: BrapiRequestOptions = {},
  ): Promise<BrapiEnvelope<T>> {
    const operation = `${method} ${path}`;
    const url = this.buildUrl(baseUrl, path, options.params);
    const init = {
      method,
      headers: { ...this.buildHeaders(options.auth), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual' as const,
    };
    // A later refusal cannot rule out a commit on an earlier attempt.
    let unconfirmed = false;
    let refusal: McpError | undefined;
    try {
      return await this.withBudget(
        operation,
        ctx,
        method === 'POST' ? { ...options, retryMaxAttempts: 0 } : options,
        async ({ signal }) => {
          let response: Response;
          try {
            response = await this.doFetch(url, ctx, { ...init, signal }, options.timeoutMs);
          } catch (error) {
            if (error instanceof McpError && writeRefused(error)) refusal = error;
            else if (!(error instanceof McpError && error.data?.sent === false)) unconfirmed = true;
            throw error;
          }
          // A failure while reading the response leaves the write uncertain too.
          unconfirmed = true;
          if (response.redirected) {
            // Read by a later GET, which only a 303 leads to. It says nothing about the rows.
            await response.body?.cancel();
            throw invalidRequest('The write was answered with a redirect.', { status: 303 });
          }
          const envelope = await this.parseEnvelope<T>(response);
          if (method === 'POST' && !holdsRows(envelope)) {
            throw validationError('BrAPI returned an invalid observation write response.', {
              httpStatus: response.status,
            });
          }
          return envelope;
        },
      );
    } catch (error) {
      const cancelled =
        ctx.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError') ||
        (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled);
      if (cancelled) throw error;
      if (unconfirmed) throw sentWriteFailure(method, error);
      // A retry that never connected cannot erase an earlier refusal.
      if (refusal) {
        const rejected = error instanceof McpError && writeRefused(error) ? error : refusal;
        if (rejected.data?.status === 425) {
          throw new McpError(
            rejected.code,
            rejected.message,
            {
              ...rejected.data,
              reason: 'upstream_too_early',
              recovery: { hint: TOO_EARLY_HINT },
            },
            { cause: rejected },
          );
        }
        throw rejected;
      }
      throw unsentWriteFailure(operation, error, this.serverConfig.callDeadlineMs);
    }
  }

  /**
   * Poll `GET /search/{noun}/{searchResultsDbId}`. Returns the envelope once
   * the server replies with 200. 202 means "still processing" — the method
   * sleeps `searchPollIntervalMs` and polls again until `searchPollTimeoutMs`,
   * `deadlineMs`, or the call deadline, whichever comes first, clipping each
   * poll's timeout to it. The `Timeout` names the bound that ended it: the
   * call deadline's reason, `retry_deadline_exceeded` for `deadlineMs` (as a
   * request whose retries outlast it rejects), or none for the poll budget.
   */
  async getSearchResults<T>(
    baseUrl: string,
    noun: string,
    searchResultsDbId: string,
    ctx: Context,
    options: BrapiRequestOptions = {},
  ): Promise<BrapiEnvelope<T>> {
    const operation = `GET /search/${noun}/${searchResultsDbId}`;
    const url = this.buildUrl(
      baseUrl,
      `/search/${noun}/${encodeURIComponent(searchResultsDbId)}`,
      options.params,
    );
    const pollTimeoutMs = Math.min(
      this.serverConfig.searchPollTimeoutMs,
      options.deadlineMs ?? Number.POSITIVE_INFINITY,
    );
    const pollIntervalMs = this.serverConfig.searchPollIntervalMs;
    const attemptTimeoutMs = options.timeoutMs ?? this.serverConfig.requestTimeoutMs;
    const startedAt = Date.now();
    const { callDeadlineMs } = this.serverConfig;
    const callAt = callDeadlineAt(ctx, callDeadlineMs);
    // Polling stops at the poll budget; a poll's own timeout is clipped only
    // to the deadlines (call, caller), which also end the request in flight.
    const stopAt = Math.min(callAt, startedAt + pollTimeoutMs);
    const clipAt = Math.min(callAt, startedAt + (options.deadlineMs ?? Number.POSITIVE_INFINITY));
    let polls = 0;
    const callerBound =
      options.deadlineMs !== undefined &&
      options.deadlineMs <= this.serverConfig.searchPollTimeoutMs;
    const expired = (cause?: unknown) =>
      callAt <= startedAt + pollTimeoutMs
        ? callDeadlineExceeded(operation, callDeadlineMs, { sent: polls > 0 }, cause)
        : timeout(
            `Async search ${noun}/${searchResultsDbId} timed out after ${pollTimeoutMs}ms`,
            {
              noun,
              searchResultsDbId,
              pollTimeoutMs,
              ...(callerBound && {
                reason: 'retry_deadline_exceeded',
                deadlineMs: options.deadlineMs,
              }),
              recovery: { hint: UPSTREAM_TIMEOUT_HINT },
            },
            cause === undefined ? undefined : { cause },
          );

    for (;;) {
      if (ctx.signal.aborted) {
        throw requestCancelled('Async search polling aborted by caller', {
          noun,
          searchResultsDbId,
        });
      }
      if (Date.now() >= stopAt) throw expired();

      const clipRemainingMs = clipAt - Date.now();
      const clipped = clipRemainingMs < attemptTimeoutMs;
      let response: Response;
      try {
        polls += 1;
        response = await this.doFetch(
          url,
          ctx,
          { method: 'GET', headers: this.buildHeaders(options.auth) },
          clipped ? clipRemainingMs : options.timeoutMs,
        );
      } catch (err) {
        if (clipped && isTimeout(err) && !ctx.signal.aborted) throw expired(err);
        throw withTimeoutHint(err);
      }

      if (response.status === 202) {
        await sleep(Math.min(pollIntervalMs, Math.max(0, stopAt - Date.now())), ctx);
        continue;
      }
      return this.parseEnvelope<T>(response);
    }
  }

  /**
   * Run one request under the call deadline and the
   * caller's tighter `deadlineMs`, whichever ends first, with the retry
   * ladder inside that budget. A timed-out attempt is retried only when the
   * remaining budget still fits a full attempt; a request the call deadline
   * ends or keeps from starting rejects with the call-deadline `Timeout`, and
   * every other escaping `Timeout` gains a recovery hint.
   */
  private async withBudget<T>(
    operation: string,
    ctx: Context,
    options: BrapiRequestOptions,
    attempt: (a: RetryAttempt) => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    const { callDeadlineMs } = this.serverConfig;
    const callRemainingMs = callDeadlineAt(ctx, callDeadlineMs) - startedAt;
    if (callRemainingMs <= 0)
      throw callDeadlineExceeded(operation, callDeadlineMs, { sent: false });
    const callBound = options.deadlineMs === undefined || callRemainingMs <= options.deadlineMs;
    const deadlineMs = callBound ? callRemainingMs : (options.deadlineMs as number);
    const attemptTimeoutMs = options.timeoutMs ?? this.serverConfig.requestTimeoutMs;
    const isTransient = (error: unknown): boolean => {
      if (error instanceof Error && error.name === 'AbortError') return false;
      if (!defaultIsTransient(error)) return false;
      if (!isTimeout(error)) return true;
      if (options.retryOnTimeout === false) return false;
      return deadlineMs - (Date.now() - startedAt) >= attemptTimeoutMs;
    };
    try {
      return await withRetry(attempt, {
        operation: `brapi ${operation}`,
        context: ctx,
        maxRetries: options.retryMaxAttempts ?? this.serverConfig.retryMaxAttempts,
        baseDelayMs: this.serverConfig.retryBaseDelayMs,
        signal: ctx.signal,
        deadlineMs,
        isTransient,
      });
    } catch (err) {
      if (callBound && isRetryDeadline(err)) {
        const attempts = (err as McpError).data?.retryAttempts;
        throw callDeadlineExceeded(
          operation,
          callDeadlineMs,
          {
            sent: true,
            ...(options.useCallBudget && { primaryRead: true }),
            ...(typeof attempts === 'number' && { retryAttempts: attempts }),
          },
          err,
        );
      }
      throw withTimeoutHint(err);
    }
  }

  /**
   * `init.signal` lets a `withRetry` caller pass the per-attempt
   * `RetryAttempt.signal` — `AbortSignal.any` over the caller abort and the
   * retry deadline clock — so an expiry firing mid-attempt aborts the request
   * already in flight instead of overshooting it. Callers outside a retry
   * ladder omit it and fall back to the caller signal.
   */
  private async doFetch(
    url: string,
    ctx: Context,
    init: Omit<FetchWithTimeoutOptions, 'rejectPrivateIPs'>,
    timeoutMs?: number,
    singleton: boolean = false,
  ): Promise<Response> {
    try {
      return await this.fetcher(url, timeoutMs ?? this.serverConfig.requestTimeoutMs, ctx, {
        ...init,
        signal: init.signal ?? ctx.signal,
        rejectPrivateIPs: !this.serverConfig.allowPrivateIps,
        // Capture the whole diagnostic within the framework's error scan budget.
        errorBodyLimit: 16_384,
        // Every singleton caller catches the not-found and reports it as an
        // absent record, so a 404 here is an outcome, not an incident — log it
        // at debug. The mapped McpError is thrown either way.
        ...(singleton ? { expectedStatuses: [404] } : {}),
      });
    } catch (err) {
      reclassifyHttpError(err, singleton, init.headers);
      throw err;
    }
  }

  private buildUrl(baseUrl: string, path: string, params?: BrapiRequestOptions['params']): string {
    const trimmedBase = baseUrl.replace(/\/$/, '');
    const prefixedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${trimmedBase}${prefixedPath}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const v of value) url.searchParams.append(key, String(v));
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private buildHeaders(auth?: ResolvedAuth): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (auth) {
      headers[auth.headerName] = auth.headerValue;
    }
    return headers;
  }

  private async parseEnvelope<T>(response: Response): Promise<BrapiEnvelope<T>> {
    const text = await response.text();
    if (!text) {
      throw validationError('BrAPI returned an empty response body', {
        httpStatus: response.status,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw serviceUnavailable(
        'BrAPI returned non-JSON response',
        { httpStatus: response.status },
        { cause },
      );
    }
    if (!isEnvelope(parsed)) {
      throw validationError('BrAPI response did not match v2 envelope shape', {
        httpStatus: response.status,
      });
    }
    return parsed as BrapiEnvelope<T>;
  }
}

/**
 * Stamp the documented `upstream_*` reason onto an HTTP error thrown by
 * `fetchWithTimeout`, keyed on the HTTP status in `data.status` rather than on
 * the code the framework picked: 401 → `Unauthorized`, 403 → `Forbidden`,
 * 404 → `NotFound`, 429 → `RateLimited` (still retried by the default policy),
 * every other 4xx → `ValidationError` + `upstream_bad_request`, except the 4xx
 * the framework classes as `Timeout` (408, 425): those pass through untouched
 * so the retry loop keeps retrying them. A 5xx keeps the framework's
 * classification, except that a `singleton` fetch (`/{noun}/{id}`)
 * turns a `ServiceUnavailable` 5xx into `NotFound` — some upstreams (notably
 * Breedbase) serve HTTP 500 for unknown DbIds instead of 404, and retrying
 * through that just delays the inevitable "not found" outcome. Network-level
 * errors, which have no `status`, pass through untouched.
 */
function reclassifyHttpError(
  err: unknown,
  singleton: boolean,
  headers: RequestInit['headers'],
): void {
  if (!(err instanceof McpError)) return;
  const status = extractHttpStatus(err);
  if (status === undefined || status < 400) return;
  const upstreamMessage = statusMessage(err.data?.body, headers);
  const data = { ...err.data, ...(upstreamMessage && { upstreamMessage }) };
  const message = upstreamMessage ? `${err.message} — ${upstreamMessage}` : err.message;
  const options = { cause: err };
  if (status >= 500) {
    if (singleton && err.code === JsonRpcErrorCode.ServiceUnavailable) {
      throw notFound(
        message,
        { ...data, reason: 'upstream_not_found', upstreamStatus: status },
        { cause: err },
      );
    }
    throw new McpError(err.code, message, data, options);
  }
  if (err.code === JsonRpcErrorCode.Timeout) throw new McpError(err.code, message, data, options);
  if (status === 429) {
    throw rateLimited(message, { ...data, reason: 'upstream_rate_limited' }, options);
  }
  if (status === 401) {
    throw unauthorized(message, { ...data, reason: 'upstream_unauthorized' }, options);
  }
  if (status === 403) {
    throw forbidden(message, { ...data, reason: 'upstream_forbidden' }, options);
  }
  if (status === 404) {
    throw notFound(message, { ...data, reason: 'upstream_not_found' }, options);
  }
  throw validationError(message, { ...data, reason: 'upstream_bad_request' }, options);
}

/** No attempt's body left, so the rows are certainly not stored. */
function unsentWriteFailure(operation: string, error: unknown, callDeadlineMs: number): McpError {
  const outcome: WriteOutcome = 'not_sent';
  if (isPrivateAddressBlocked(error)) {
    const { sent: _mark, ...data } = error.data ?? {};
    return new McpError(error.code, error.message, { ...data, outcome }, { cause: error });
  }
  if (error instanceof McpError && error.data?.reason === CALL_DEADLINE_REASON) {
    const late = callDeadlineExceeded(operation, callDeadlineMs, { sent: false }, error);
    return new McpError(late.code, late.message, { ...late.data, outcome }, { cause: error });
  }
  const network = networkCode(error);
  return new McpError(
    isTimeout(error) ? JsonRpcErrorCode.Timeout : JsonRpcErrorCode.ServiceUnavailable,
    `${operation} was not sent: no connection to the BrAPI server could be made${network ? ` (${network})` : ''}. None of the rows were stored.`,
    {
      outcome,
      ...(network && { networkCode: network }),
      reason: 'write_not_sent',
      recovery: { hint: NOT_SENT_HINT },
    },
    { cause: error },
  );
}

/** A 408 leaves the outcome open. A 425 explicitly refuses early data. */
function writeRefused(error: McpError): boolean {
  if (error.data?.sent === false) return false;
  const status = extractHttpStatus(error);
  if (status !== undefined) return status >= 400 && status < 500 && status !== 408;
  return error.code === JsonRpcErrorCode.Forbidden || error.code === JsonRpcErrorCode.Unauthorized;
}

/** At least one attempt may have stored the rows. */
function sentWriteFailure(method: 'POST' | 'PUT', error: unknown): McpError {
  const known = error instanceof McpError ? error : undefined;
  const data = known?.data ?? {};
  const status = typeof data.status === 'number' ? data.status : undefined;
  const create = method === 'POST';
  const deadline = data.reason === CALL_DEADLINE_REASON;
  const upstreamMessage =
    typeof data.upstreamMessage === 'string' ? data.upstreamMessage : undefined;
  const network = networkCode(error);
  const outcome: WriteOutcome = 'unconfirmed';
  return new McpError(
    isTimeout(error) ? JsonRpcErrorCode.Timeout : JsonRpcErrorCode.ServiceUnavailable,
    [
      `${method} could not be confirmed. The ${create ? 'observations' : 'updates'} may have been stored.`,
      (known && answerSeen(known, status)) ?? (network && `The connection failed (${network}).`),
      upstreamMessage && asSentences(upstreamMessage),
    ]
      .filter(Boolean)
      .join(' '),
    {
      ...(deadline && data),
      ...(status !== undefined && { status }),
      ...(network && { networkCode: network }),
      ...(upstreamMessage && { upstreamMessage }),
      outcome,
      ...(create
        ? { retryable: false, recovery: { hint: CHECK_STUDY_HINT } }
        : {
            ...(typeof data.retryAfter === 'number' && { retryAfter: data.retryAfter }),
            ...(data.retryable === false && { retryable: false }),
            recovery: { hint: RESEND_UPDATES_HINT },
          }),
      reason: deadline
        ? CALL_DEADLINE_REASON
        : create
          ? 'create_outcome_unknown'
          : 'update_outcome_unknown',
    },
    { cause: error },
  );
}

/** One sentence on the answer, or the lack of one, to a write whose outcome is unknown. */
function answerSeen(error: McpError, status: number | undefined): string | undefined {
  const { reason, httpStatus, retryAttempts } = error.data ?? {};
  if (reason === CALL_DEADLINE_REASON) return error.message;
  const attempts =
    typeof retryAttempts === 'number' && retryAttempts > 1
      ? ` after ${retryAttempts} attempts`
      : '';
  if (status !== undefined)
    return status < 400
      ? `The server answered with a redirect (HTTP ${status}) instead of a result.`
      : `HTTP ${status}${attempts}.`;
  if (httpStatus !== undefined) return asSentences(error.message);
  return isTimeout(error) ? `The server did not answer in time${attempts}.` : undefined;
}

/** The runtime's code for a network failure, from the innermost cause that has one. */
function networkCode(error: unknown): string | undefined {
  let code: string | undefined;
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ('code' in cause && typeof cause.code === 'string') code = cause.code;
  }
  return code;
}

/** Messages held one per line, as sentences that other text can follow. */
export function asSentences(messages: string): string {
  return messages
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => (/[.!?]$/.test(line) ? line : `${line}.`))
    .join(' ');
}

/** Whether a create's answer lists records or is one stored observation, the evidence that it stored them. */
function holdsRows({ result }: BrapiEnvelope<unknown>): boolean {
  const record = asRecord(result);
  const rows = Array.isArray(result) ? result : record?.data;
  if (Array.isArray(rows)) return rows.every((row) => asRecord(row) !== undefined);
  const id = record?.observationDbId;
  return typeof id === 'number' || (typeof id === 'string' && id.trim() !== '');
}

function isTimeout(error: unknown): error is McpError {
  return error instanceof McpError && error.code === JsonRpcErrorCode.Timeout;
}

/** `withRetry`'s expiry of the `deadlineMs` it was given. */
function isRetryDeadline(error: unknown): boolean {
  return isTimeout(error) && error.data?.reason === 'retry_deadline_exceeded';
}

/** A `Timeout` leaving the client carries the upstream-timeout recovery hint. */
function withTimeoutHint(error: unknown): unknown {
  if (!isTimeout(error) || error.data?.recovery !== undefined) return error;
  return new McpError(
    error.code,
    error.message,
    { ...error.data, recovery: { hint: UPSTREAM_TIMEOUT_HINT } },
    { cause: error },
  );
}

async function readBinary(response: Response): Promise<BinaryResponse> {
  const buffer = await response.arrayBuffer();
  const contentType = response.headers.get('Content-Type');
  return { bytes: new Uint8Array(buffer), ...(contentType === null ? {} : { contentType }) };
}

function extractHttpStatus(err: McpError): number | undefined {
  const data = asRecord(err.data);
  if (!data) return;
  const status = data.status;
  return typeof status === 'number' ? status : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

function isEnvelope(value: unknown): value is BrapiEnvelope<unknown> {
  return typeof value === 'object' && value !== null && 'metadata' in value && 'result' in value;
}

/**
 * Resolve the dialect endpoint segment from a request path. The segment is
 * the bare resource name dialect mappings are keyed by (`/trials` →
 * `trials`, `/germplasm/X/attributes` → `germplasm`). Path-param endpoints
 * generally don't need filter translation; passing the first segment keeps
 * lookups consistent and the dialect adapter no-ops on unknown endpoints.
 */
function dialectEndpointFor(path: string): string {
  return path.replace(/^\/+/, '').split('/')[0] ?? '';
}

/**
 * Apply the dialect adapter to a request's params when a dialect is supplied.
 * Empty / undefined params short-circuit (nothing to translate); when the
 * adapter drops every supplied filter we throw a structured `validationError`
 * with the canonical `dialect_all_filters_dropped` reason so companions can
 * `.catch` and skip without surfacing the unfiltered baseline.
 */
function applyDialectToParams(
  path: string,
  options: BrapiRequestOptions,
): BrapiRequestOptions['params'] {
  const dialect = options.dialect;
  const params = options.params;
  if (!dialect || !params) return params;
  const inputKeyCount = Object.keys(params).length;
  if (inputKeyCount === 0) return params;
  const adapted = dialect.adaptGetFilters(
    dialectEndpointFor(path),
    params as Readonly<Record<string, unknown>>,
  );
  if (options.warnings) options.warnings.push(...adapted.warnings);
  if (adapted.dropped.length > 0 && Object.keys(adapted.filters).length === 0) {
    throw validationError(
      `Every supplied filter was dropped by the ${dialect.id} dialect on ${path} (${adapted.dropped.join(', ')}); call would silently widen to the unfiltered baseline.`,
      {
        reason: DIALECT_ALL_DROPPED_REASON,
        dialect: dialect.id,
        path,
        dropped: adapted.dropped,
      },
    );
  }
  return adapted.filters as BrapiRequestOptions['params'];
}

/**
 * True when `err` was thrown by the client-level dialect adapter to signal
 * "every supplied filter dropped." Used by companion call sites to convert
 * the throw into a graceful warn-and-skip instead of propagating to the user.
 */
export function isDialectAllDropped(err: unknown): err is McpError {
  return (
    err instanceof McpError &&
    err.code === JsonRpcErrorCode.ValidationError &&
    typeof err.data === 'object' &&
    err.data !== null &&
    (err.data as Record<string, unknown>).reason === DIALECT_ALL_DROPPED_REASON
  );
}

/**
 * True when the fetch guard refused the request's host as a private or
 * reserved address. A configuration refusal, not an outage or a sparse
 * server: callers propagate it instead of degrading.
 */
export function isPrivateAddressBlocked(err: unknown): err is McpError {
  return err instanceof McpError && err.data?.reason === PRIVATE_ADDRESS_BLOCKED_REASON;
}

/**
 * Some BrAPI servers embed `searchResultsDbId` inside the `result` object on
 * an otherwise empty payload. Detect that case.
 */
function extractAsyncId(envelope: BrapiEnvelope<unknown>): string | undefined {
  const result = envelope.result;
  if (typeof result !== 'object' || result === null) return;
  const id = (result as Record<string, unknown>).searchResultsDbId;
  if (typeof id !== 'string') return;
  const data = (result as Record<string, unknown>).data;
  if (Array.isArray(data) && data.length > 0) return;
  return id;
}

function sleep(ms: number, ctx: Context): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ctx.signal.aborted) {
      reject(requestCancelled('Sleep aborted by caller'));
      return;
    }
    const timer = setTimeout(() => {
      ctx.signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(requestCancelled('Sleep aborted by caller'));
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
  });
}

let _client: BrapiClient | undefined;

export function initBrapiClient(serverConfig: ServerConfig, fetcher?: Fetcher): void {
  // The HTTP helper captures a diagnostic under both names before mapping the error.
  sanitization.setSensitiveFields(['body', 'responseBody']);
  _client = new BrapiClient(serverConfig, fetcher);
}

export function getBrapiClient(): BrapiClient {
  if (!_client) {
    throw new Error('BrapiClient not initialized — call initBrapiClient() in setup()');
  }
  return _client;
}

/** Test-only — clears the singleton so successive suites start clean. */
export function resetBrapiClient(): void {
  _client = undefined;
}
