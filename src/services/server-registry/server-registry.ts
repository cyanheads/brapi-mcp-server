/**
 * @fileoverview Session-scoped BrAPI connection registry. Maps named aliases
 * to resolved connection state (base URL, auth header) within a tenant's
 * `ctx.state`. Multi-server workflows register distinct aliases; tools read
 * the alias from input (defaulting to `default`) and pull the base URL +
 * auth header for routing. Auth modes that require a token exchange
 * (`sgn`, `oauth2`) perform the exchange at registration time.
 *
 * @module services/server-registry/server-registry
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  forbidden,
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { ServerConfig } from '@/config/server-config.js';
import {
  callDeadlineAt,
  callDeadlineExceeded,
  isPrivateAddressBlocked,
  PRIVATE_ADDRESS_BLOCKED_REASON,
  UPSTREAM_TIMEOUT_HINT,
} from '@/services/brapi-client/index.js';
import { sendBody } from '@/services/brapi-client/send-body.js';
import { digest } from './connection-cache-key.js';
import type { AuthMode, ConnectAuth, ConnectionLogin, RegisteredServer } from './types.js';

export const DEFAULT_ALIAS = 'default';

const CONN_PREFIX = 'brapi/conn/';
const SESSION_CONN_PREFIX = 'brapi/conn/sess/';

export interface RegisterInput {
  alias?: string;
  auth?: ConnectAuth;
  baseUrl: string;
}

/** A first-use registration in flight, and the signal of the call running it. */
interface PendingRegistration {
  promise: Promise<RegisteredServer>;
  signal: AbortSignal;
}

export class ServerRegistry {
  /** In-flight {@link registerOnce} runs, keyed by tenant + scoped alias key. */
  private readonly pending = new Map<string, PendingRegistration>();

  constructor(
    private readonly serverConfig: ServerConfig,
    private readonly tokenFetcher: TokenFetcher = defaultTokenFetcher,
  ) {}

  /**
   * Run `register` for an alias, sharing one run among concurrent callers in
   * the same tenant and scope so a token exchange and capability discovery
   * happen once; every caller gets that run's connection or its error. A
   * caller whose shared run was cancelled by the call that started it starts
   * its own run instead of inheriting the cancellation. Shared within this
   * process only.
   */
  async registerOnce(
    ctx: Context,
    alias: string,
    register: () => Promise<RegisteredServer>,
  ): Promise<RegisteredServer> {
    const key = `${ctx.tenantId ?? ''}\n${this.connKey(ctx, alias)}`;
    const inflight = this.pending.get(key);
    if (inflight) {
      try {
        return await inflight.promise;
      } catch (err) {
        if (inflight.signal.aborted && !ctx.signal.aborted) {
          return await this.registerOnce(ctx, alias, register);
        }
        throw err;
      }
    }
    const promise = register().finally(() => this.pending.delete(key));
    this.pending.set(key, { promise, signal: ctx.signal });
    return await promise;
  }

  /**
   * Register a connection under an alias: {@link resolve} then {@link save}.
   */
  async register(ctx: Context, input: RegisterInput): Promise<RegisteredServer> {
    const registered = await this.resolve(ctx, input);
    await this.save(ctx, registered);
    return registered;
  }

  /**
   * Validate the alias and base URL and resolve the auth mode to a
   * ready-to-use header (performing token exchange for `sgn` / `oauth2`),
   * without persisting anything — callers that must verify the connection
   * first save it only once it works, so a failure leaves any previous
   * registration under the alias intact.
   */
  async resolve(ctx: Context, input: RegisterInput): Promise<RegisteredServer> {
    const alias = input.alias?.trim() || DEFAULT_ALIAS;
    validateAlias(alias);
    const problem = baseUrlProblem(input.baseUrl);
    if (problem) throw validationError(`Invalid baseUrl: ${problem}.`);

    const auth: ConnectAuth = input.auth ?? { mode: 'none' };
    const registered: RegisteredServer = {
      alias,
      baseUrl: trimTrailingSlashes(input.baseUrl.trim()),
      authMode: auth.mode,
      registeredAt: new Date().toISOString(),
    };
    const resolvedAuth = await this.resolveAuth(auth, registered, ctx);
    if (resolvedAuth) registered.resolvedAuth = resolvedAuth;
    return registered;
  }

  /** Persist a resolved connection under its alias, replacing any previous one. */
  async save(ctx: Context, registered: RegisteredServer): Promise<void> {
    await ctx.state.set(this.connKey(ctx, registered.alias), registered);
  }

  /** Fetch a registered connection or throw `NotFound`. */
  async get(ctx: Context, alias: string = DEFAULT_ALIAS): Promise<RegisteredServer> {
    const entry = await ctx.state.get<RegisteredServer>(this.connKey(ctx, alias));
    if (!entry) {
      throw notFound(
        `No BrAPI connection registered under alias '${alias}'. Call brapi_connect first.`,
        { alias, reason: 'unknown_alias' },
      );
    }
    return entry;
  }

  /** Non-throwing variant of `get`. */
  getOptional(ctx: Context, alias: string = DEFAULT_ALIAS): Promise<RegisteredServer | null> {
    return ctx.state.get<RegisteredServer>(this.connKey(ctx, alias));
  }

  async list(ctx: Context): Promise<RegisteredServer[]> {
    const servers: RegisteredServer[] = [];
    let cursor: string | undefined;
    const prefix = this.scopePrefix(ctx);
    do {
      const listOpts: { cursor?: string; limit: number } = { limit: 100 };
      if (cursor !== undefined) listOpts.cursor = cursor;
      const page = await ctx.state.list(prefix, listOpts);
      for (const item of page.items) {
        if (isRegisteredServer(item.value)) servers.push(item.value);
      }
      cursor = page.cursor;
    } while (cursor);
    return servers;
  }

  async unregister(ctx: Context, alias: string = DEFAULT_ALIAS): Promise<void> {
    await ctx.state.delete(this.connKey(ctx, alias));
  }

  /**
   * Resolve the state-key prefix for the current ctx. Under
   * `BRAPI_SESSION_ISOLATION=true` (default) and a present `ctx.sessionId`
   * (HTTP stateful/auto), folds the session ID in so concurrent sessions in
   * the same tenant don't share connection state. Falls back to the bare
   * tenant prefix for stdio, stateless HTTP without opt-in, or when
   * isolation is explicitly disabled. Used by both `connKey` (single-alias
   * keys) and `list` (prefix scans).
   */
  private scopePrefix(ctx: Context): string {
    if (this.serverConfig.sessionIsolation && ctx.sessionId) {
      return `${SESSION_CONN_PREFIX}${ctx.sessionId}/`;
    }
    return CONN_PREFIX;
  }

  private connKey(ctx: Context, alias: string): string {
    return `${this.scopePrefix(ctx)}${alias}`;
  }

  private async resolveAuth(
    auth: ConnectAuth,
    { alias, baseUrl }: RegisteredServer,
    ctx: Context,
  ): Promise<ConnectionLogin | undefined> {
    switch (auth.mode) {
      case 'none':
        return;
      case 'bearer':
        return configuredLogin(alias, 'Authorization', `Bearer ${auth.token}`);
      case 'api_key':
        return configuredLogin(
          alias,
          auth.headerName ?? this.serverConfig.defaultApiKeyHeader,
          auth.apiKey,
        );
      case 'sgn':
        return await this.exchangeToken(
          `${baseUrl}/token`,
          { username: auth.username, password: auth.password, grant_type: 'password' },
          { label: 'SGN', loginId: digest('sgn', auth.username) },
          ctx,
        );
      case 'oauth2':
        return await this.exchangeToken(
          auth.tokenUrl ?? `${baseUrl}/token`,
          {
            client_id: auth.clientId,
            client_secret: auth.clientSecret,
            grant_type: 'client_credentials',
          },
          { label: 'OAuth2', loginId: digest('oauth2', auth.tokenUrl ?? '', auth.clientId) },
          ctx,
        );
      default: {
        const _exhaustive: never = auth;
        throw validationError('Unknown auth mode', { received: _exhaustive });
      }
    }
  }

  /**
   * Trade a login for an access token. A token response can repeat the login, so
   * no error says anything about it beyond what is missing. SGN always takes its
   * token as `Bearer`; OAuth2 names the scheme in `token_type`.
   */
  private async exchangeToken(
    tokenUrl: string,
    body: Record<string, string>,
    { label, loginId }: { label: 'SGN' | 'OAuth2'; loginId: string },
    ctx: Context,
  ): Promise<ConnectionLogin> {
    const payload = await this.fetchToken(tokenUrl, body, ctx);
    const token = typeof payload.access_token === 'string' ? payload.access_token : '';
    const scheme =
      (label === 'OAuth2' && typeof payload.token_type === 'string' && payload.token_type.trim()) ||
      'Bearer';
    const login: ConnectionLogin = {
      headerName: 'Authorization',
      headerValue: `${scheme} ${token}`,
      loginId,
    };
    if (!token || !isSendable(login)) {
      throw forbidden(
        token
          ? `${label} token exchange returned an access_token that an HTTP header cannot carry`
          : `${label} token exchange returned no access_token`,
        { tokenUrl: displayTokenUrl(tokenUrl), reason: 'auth_no_access_token' },
      );
    }
    if (payload.expires_in && Number.isFinite(payload.expires_in)) {
      login.expiresAt = new Date(Date.now() + payload.expires_in * 1000).toISOString();
    }
    return login;
  }

  /**
   * The token exchange runs first in a connect, under the same call deadline
   * as the BrAPI requests that follow it (see `callDeadlineAt`). A `/token`
   * that does not answer in time fails as a `Timeout` with the upstream-timeout
   * hint — it says nothing about the credentials — and the call deadline's
   * `Timeout` when that deadline is what cut the wait short.
   */
  private async fetchToken(
    tokenUrl: string,
    body: Record<string, unknown>,
    ctx: Context,
  ): Promise<TokenResponse> {
    const { requestTimeoutMs, callDeadlineMs } = this.serverConfig;
    const callRemainingMs = callDeadlineAt(ctx, callDeadlineMs) - Date.now();
    const clipped = callRemainingMs < requestTimeoutMs;
    try {
      return await this.tokenFetcher(tokenUrl, body, ctx, {
        timeoutMs: clipped ? callRemainingMs : requestTimeoutMs,
        rejectPrivateIPs: !this.serverConfig.allowPrivateIps,
      });
    } catch (err) {
      if (ctx.signal.aborted || !isTimeout(err)) throw err;
      if (clipped) {
        throw callDeadlineExceeded(
          'POST /token',
          callDeadlineMs,
          { sent: true, primaryRead: true },
          err,
        );
      }
      const shown = displayTokenUrl(tokenUrl);
      throw timeout(
        `Token exchange at ${shown} did not answer within ${requestTimeoutMs} ms.`,
        { tokenUrl: shown, retryable: true, recovery: { hint: UPSTREAM_TIMEOUT_HINT } },
        { cause: err },
      );
    }
  }
}

/**
 * Swappable token-exchange fetcher. Production uses `fetchWithTimeout`; tests
 * inject a stub to avoid real network calls.
 */
export type TokenFetcher = (
  url: string,
  body: Record<string, unknown>,
  ctx: Context,
  options: { timeoutMs: number; rejectPrivateIPs: boolean },
) => Promise<TokenResponse>;

/** The fields read from a token response, each checked where it is used. */
interface TokenResponse {
  access_token?: unknown;
  expires_in?: number;
  token_type?: unknown;
  [key: string]: unknown;
}

/**
 * Posts the login to the token URL. It goes on only to the same host, or that
 * host's HTTPS address (`sendBody`), and the token must come from that answer:
 * one read by a later `GET` is refused.
 */
const defaultTokenFetcher: TokenFetcher = async (url, body, ctx, options) => {
  const shown = displayTokenUrl(url);
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value !== undefined && value !== null) form.set(key, String(value));
  }
  let response: Response;
  try {
    response = await sendBody(
      url,
      options.timeoutMs,
      ctx,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        signal: ctx.signal,
        rejectPrivateIPs: options.rejectPrivateIPs,
        // A rejection can repeat the login, so none of its body is captured or logged.
        errorBodyLimit: 0,
      },
      'refuse',
    );
  } catch (err) {
    // A stall or a cancellation is not a rejected exchange; the registry reports those.
    if (ctx.signal.aborted || (isTimeout(err) && err.data?.errorSource !== 'FetchHttpError')) {
      throw err;
    }
    // Nor is a refused address: it fails with its own reason, and the calling
    // tool's contract supplies the hint.
    if (isPrivateAddressBlocked(err)) {
      throw new McpError(
        err.code,
        `Token exchange at ${shown} was refused: the host is on a private or reserved address, which this server is not allowed to reach.`,
        { tokenUrl: shown, reason: PRIVATE_ADDRESS_BLOCKED_REASON },
        { cause: err },
      );
    }
    // An unparseable token URL is not chained: the runtime's error holds the URL.
    const cause = err instanceof McpError ? err : undefined;
    const status = cause?.data?.status;
    if (typeof status === 'number' && status >= 300 && status < 400) {
      throw tokenRedirected(shown, status, cause);
    }
    throw forbidden(
      `Token exchange failed at ${shown}. Verify credentials and that the server exposes /token.`,
      {
        tokenUrl: shown,
        reason: 'auth_token_exchange_failed',
      },
      { cause },
    );
  }
  if (response.redirected) {
    await response.body?.cancel();
    throw tokenRedirected(shown, 303);
  }
  const text = await response.text();
  if (!text) {
    throw serviceUnavailable('Token exchange returned an empty body', { tokenUrl: shown });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    // Not chained: a JSON parse error quotes the text it stopped at.
    throw serviceUnavailable('Token exchange returned non-JSON response', { tokenUrl: shown });
  }
  return typeof payload === 'object' && payload !== null ? (payload as TokenResponse) : {};
};

/**
 * A token URL whose redirect the login may not follow. A 307 or 308 that stays on
 * the host is followed a few times before it gets here; the other statuses ask
 * for a request that no longer carries the login.
 */
function tokenRedirected(shown: string, status: number, cause?: McpError): McpError {
  const where =
    status === 307 || status === 308
      ? 'redirects to another host or never settles'
      : 'redirects in a way that drops the login';
  return forbidden(
    `Token exchange failed at ${shown}: the token URL ${where} (HTTP ${status}), and a login goes only to the host configured for it.`,
    {
      tokenUrl: shown,
      reason: 'auth_token_exchange_failed',
      recovery: {
        hint: "Ask the operator to configure the final address, as this alias's base URL or its OAuth token URL, then retry.",
      },
    },
    { cause },
  );
}

/**
 * A token URL as errors and logs name it: origin and path only. A configured
 * token URL is never checked for userinfo or a query
 * string, either of which can carry a secret.
 */
function displayTokenUrl(tokenUrl: string): string {
  try {
    const parsed = new URL(tokenUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[unparseable token URL]';
  }
}

function isTimeout(error: unknown): error is McpError {
  return error instanceof McpError && error.code === JsonRpcErrorCode.Timeout;
}

function validateAlias(alias: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(alias)) {
    throw validationError(
      `Invalid connection alias '${alias}'. Use letters, digits, '_', or '-'.`,
      { alias },
    );
  }
}

/**
 * The rule a BrAPI base URL breaks, worded for the message that refuses it, or
 * `undefined` for a usable one. A stored base URL is shown and logged, and a
 * refused one can hold a login anywhere, its scheme included, so the wording
 * never repeats any of it.
 */
export function baseUrlProblem(baseUrl: string): string | undefined {
  if (!URL.canParse(baseUrl)) return 'it is not an absolute URL';
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'its scheme must be http or https';
  }
  if (url.username || url.password) {
    return 'credentials in the URL (user:password@host) are not supported, only a login configured on the server';
  }
  // Call paths are appended to the base URL. `href` keeps a bare `?` or `#`.
  if (url.href.includes('?')) return 'it has a query string, and BrAPI paths are appended to it';
  if (url.href.includes('#')) return 'it has a fragment, and BrAPI paths are appended to it';
  return;
}

/** `value` without the slashes at its end, in time linear in its length. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

/** A login the operator configured as a header value, refused when no header can carry it. */
function configuredLogin(alias: string, headerName: string, headerValue: string): ConnectionLogin {
  const login: ConnectionLogin = { headerName, headerValue };
  if (isSendable(login)) return login;
  throw configurationError(
    `The login configured on the server for alias '${alias}' cannot be sent in an HTTP header. No request was made.`,
    {
      reason: 'alias_login_invalid',
      alias,
      retryable: false,
      recovery: {
        hint: `Ask the operator to correct the key, token or header name configured for alias '${alias}', then retry.`,
      },
    },
  );
}

/** Checked before a request goes out, because a runtime can quote a header it refuses. */
function isSendable({ headerName, headerValue }: ConnectionLogin): boolean {
  try {
    new Headers([[headerName, headerValue]]);
    return true;
  } catch {
    return false;
  }
}

function isRegisteredServer(value: unknown): value is RegisteredServer {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.alias === 'string' && typeof v.baseUrl === 'string' && typeof v.authMode === 'string'
  );
}

let _registry: ServerRegistry | undefined;

export function initServerRegistry(serverConfig: ServerConfig): void {
  _registry = new ServerRegistry(serverConfig);
}

export function getServerRegistry(): ServerRegistry {
  if (!_registry) {
    throw new Error('ServerRegistry not initialized — call initServerRegistry() in setup()');
  }
  return _registry;
}

export function resetServerRegistry(): void {
  _registry = undefined;
}

export type { AuthMode, ConnectAuth, RegisteredServer };
