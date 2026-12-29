/**
 * @fileoverview Sends a request body and decides here whether a redirect may
 * carry it on. Under the private-address guard `fetchWithTimeout` follows
 * redirects whatever the `redirect` mode, except for a body it can read only
 * once, so the body goes out as a stream and each redirect that keeps the method
 * is re-issued here as its own guarded request.
 *
 * @module services/brapi-client/send-body
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { type FetchWithTimeoutOptions, fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';

const MAX_REDIRECTS = 5;

/** Headers a request keeps once it leaves the host it was addressed to. */
const PORTABLE_HEADERS = ['accept', 'content-type', 'content-length'];

export interface SendBodyOptions extends Omit<FetchWithTimeoutOptions, 'body' | 'redirect'> {
  body: string;
  method: 'POST' | 'PUT';
}

/**
 * Send `options.body` once per target. A 307 or 308, and for a `PUT` a 301 or
 * 302, says the target did not process the request, so it is sent on to the
 * `Location`, up to {@link MAX_REDIRECTS} times inside the one `timeoutMs`. Any
 * other 3xx rejects, except a 303 under the guard: the framework follows it as a
 * `GET`, and the response has `redirected` set and says nothing about the body.
 *
 * The login stays with the addressed host, or its HTTPS address. Elsewhere
 * `offHost: 'without-login'` sends the body with no login and `'refuse'` rejects
 * with the redirect's own HTTP error.
 *
 * An error with `data.sent: false` was raised before the body left for its last
 * target: the connection was never made, the TLS handshake failed, or the
 * address was refused. Any earlier target answered that it did not process the
 * request, so nothing was stored. Without the mark the body may have arrived.
 */
export async function sendBody(
  url: string | URL,
  timeoutMs: number,
  ctx: Context,
  options: SendBodyOptions,
  offHost: 'refuse' | 'without-login',
): Promise<Response> {
  const bytes = new TextEncoder().encode(options.body);
  const deadline = Date.now() + timeoutMs;
  let target = new URL(url);
  let headers = new Headers(options.headers);
  // Node sends a stream chunked unless its length is stated.
  headers.set('Content-Length', String(bytes.byteLength));

  for (let redirects = 0; ; redirects++) {
    let sent = false;
    // Bun and Node both read a body with no queue of its own only once the connection is up.
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          sent = true;
          controller.enqueue(bytes);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    try {
      return await fetchWithTimeout(target, Math.max(1, deadline - Date.now()), ctx, {
        ...options,
        headers,
        body,
        duplex: 'half',
        redirect: 'manual',
        errorHeaders: ['location'],
        expectedStatuses: [...(options.expectedStatuses ?? []), 301, 302, 307, 308],
      });
    } catch (error) {
      const next = redirectTarget(error, options.method, target);
      const onHost = next !== undefined && staysOnHost(target, next);
      if (!next || redirects === MAX_REDIRECTS || (!onHost && offHost === 'refuse')) {
        throw publicError(error, sent);
      }
      if (!onHost)
        headers = new Headers([...headers].filter(([k]) => PORTABLE_HEADERS.includes(k)));
      target = next;
    }
  }
}

/** Where a redirect that keeps the method and body points, when `error` is one. */
function redirectTarget(error: unknown, method: 'POST' | 'PUT', from: URL): URL | undefined {
  if (!(error instanceof McpError)) return;
  const status = error.data?.status;
  if (status !== 307 && status !== 308 && !(method === 'PUT' && (status === 301 || status === 302)))
    return;
  const location = (error.data?.headers as Record<string, string> | undefined)?.location;
  return location && URL.canParse(location, from) ? new URL(location, from) : undefined;
}

/** The same origin, or the same host moving from HTTP to HTTPS on the default ports. */
function staysOnHost(from: URL, to: URL): boolean {
  return (
    to.origin === from.origin ||
    (from.protocol === 'http:' &&
      to.protocol === 'https:' &&
      from.hostname === to.hostname &&
      from.port === '' &&
      to.port === '')
  );
}

/**
 * `error` with the unsent mark where it applies, and without the `Location`,
 * which can hold a private path or token.
 */
function publicError(error: unknown, sent: boolean): unknown {
  if (!(error instanceof McpError) || (sent && error.data?.headers === undefined)) return error;
  const { headers: _location, ...data } = error.data ?? {};
  return new McpError(error.code, error.message, sent ? data : { ...data, sent: false }, {
    cause: error.cause,
  });
}
