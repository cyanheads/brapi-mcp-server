/**
 * @fileoverview Per-alias env-var resolution for `brapi_connect`.
 *
 * Aliases map to env-var prefixes via `BRAPI_<ALIAS>_*` (uppercased, hyphens →
 * underscores). Each alias can carry baseUrl + one credential family; the
 * caller can supply a public URL. Credentials come only from the server.
 *
 * @module config/alias-credentials
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import {
  configurationError,
  forbidden,
  McpError,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { findBuiltinAlias, listBuiltinAliases } from '@/config/builtin-aliases.js';
import {
  type AuthMode,
  baseUrlProblem,
  type ConnectAuth,
  trimTrailingSlashes,
} from '@/services/server-registry/index.js';

/**
 * Per-alias credential bundle read from env vars. All fields optional —
 * presence is what determines which auth mode is derived.
 */
export interface AliasCredentials {
  apiKey?: string;
  apiKeyHeader?: string;
  baseUrl?: string;
  bearerToken?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthTokenUrl?: string;
  password?: string;
  username?: string;
}

const FIELD_SUFFIXES: ReadonlyArray<readonly [keyof AliasCredentials, string]> = [
  ['baseUrl', 'BASE_URL'],
  ['username', 'USERNAME'],
  ['password', 'PASSWORD'],
  ['apiKey', 'API_KEY'],
  ['apiKeyHeader', 'API_KEY_HEADER'],
  ['bearerToken', 'BEARER_TOKEN'],
  ['oauthClientId', 'OAUTH_CLIENT_ID'],
  ['oauthClientSecret', 'OAUTH_CLIENT_SECRET'],
  ['oauthTokenUrl', 'OAUTH_TOKEN_URL'],
];

const AliasCredentialsSchema = z.object({
  baseUrl: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeyHeader: z.string().optional(),
  bearerToken: z.string().optional(),
  oauthClientId: z.string().optional(),
  oauthClientSecret: z.string().optional(),
  oauthTokenUrl: z.string().optional(),
});

const DEFAULT_ALIAS = 'default';
const NONE_AUTH: ConnectAuth = { mode: 'none' };

/** Compute the env-var prefix for an alias. `my-server` → `BRAPI_MY_SERVER_`. */
export function aliasEnvPrefix(alias: string): string {
  return `BRAPI_${alias.replace(/-/g, '_').toUpperCase()}_`;
}

/** Read alias env vars; empty strings and whole-value host placeholders are unset. */
export function readAliasCredentials(
  alias: string,
  env: NodeJS.ProcessEnv = process.env,
): AliasCredentials {
  const prefix = aliasEnvPrefix(alias);
  const parsed = parseEnvConfig(
    AliasCredentialsSchema,
    Object.fromEntries(FIELD_SUFFIXES.map(([field, suffix]) => [field, `${prefix}${suffix}`])),
    env,
  );
  const result: AliasCredentials = {};
  for (const [field] of FIELD_SUFFIXES) {
    const value = parsed[field];
    if (value !== undefined) result[field] = value;
  }
  return result;
}

/** Include partial pairs so first use checks them even when the alias has no URL. */
function configuredLogins(creds: AliasCredentials): string[] {
  const kinds: Array<[name: string, present: boolean]> = [
    ['username and password', !!(creds.username || creds.password)],
    ['bearer token', !!creds.bearerToken],
    ['API key', !!creds.apiKey],
    ['OAuth client', !!(creds.oauthClientId || creds.oauthClientSecret)],
  ];
  return kinds.filter(([, present]) => present).map(([name]) => name);
}

/**
 * Pick a `ConnectAuth` from the credential bundle. Returns `undefined` when no
 * credentials are present so callers can fall through to the next layer.
 * Throws `alias_login_invalid` for incomplete or competing logins.
 */
export function deriveAuthFromCredentials(
  creds: AliasCredentials,
  alias: string,
): ConnectAuth | undefined {
  const logins = configuredLogins(creds);
  if (logins.length === 0) return;
  const missing = new Set<keyof AliasCredentials>();
  for (const [left, right] of [
    ['username', 'password'],
    ['oauthClientId', 'oauthClientSecret'],
  ] as const) {
    if (Boolean(creds[left]) !== Boolean(creds[right])) missing.add(creds[left] ? right : left);
  }
  if (missing.size) {
    const missingVars = FIELD_SUFFIXES.filter(([field]) => missing.has(field)).map(
      ([, suffix]) => `${aliasEnvPrefix(alias)}${suffix}`,
    );
    const variables = missingVars.join(', ');
    throw configurationError(
      `Alias '${alias}' has an incomplete login. Missing ${variables}. No request was made.`,
      {
        reason: 'alias_login_invalid',
        alias,
        missingVars,
        retryable: false,
        recovery: {
          hint: `Ask the operator to set ${variables} or remove the incomplete login. Keep only one complete login for this alias.`,
        },
      },
    );
  }
  if (logins.length > 1) {
    throw configurationError(
      `Alias '${alias}' has more than one login configured on the server (${logins.join(', ')}), so none was used. The operator must keep one. No request was made.`,
      {
        reason: 'alias_login_invalid',
        alias,
        logins,
        retryable: false,
        recovery: {
          hint: `Ask the operator to keep one login for alias '${alias}' and remove the others, then retry.`,
        },
      },
    );
  }
  if (creds.username && creds.password) {
    return { mode: 'sgn', username: creds.username, password: creds.password };
  }
  if (creds.bearerToken) {
    return { mode: 'bearer', token: creds.bearerToken };
  }
  if (creds.apiKey) {
    return creds.apiKeyHeader
      ? { mode: 'api_key', apiKey: creds.apiKey, headerName: creds.apiKeyHeader }
      : { mode: 'api_key', apiKey: creds.apiKey };
  }
  if (creds.oauthClientId && creds.oauthClientSecret) {
    return creds.oauthTokenUrl
      ? {
          mode: 'oauth2',
          clientId: creds.oauthClientId,
          clientSecret: creds.oauthClientSecret,
          tokenUrl: creds.oauthTokenUrl,
        }
      : { mode: 'oauth2', clientId: creds.oauthClientId, clientSecret: creds.oauthClientSecret };
  }
  return;
}

export interface ResolvedConnectInput {
  auth: ConnectAuth;
  baseUrl: string;
}

/**
 * The server URL configured for an alias itself: its `BRAPI_<ALIAS>_BASE_URL`
 * (for `default`, `BRAPI_DEFAULT_BASE_URL`), else its enabled builtin URL.
 * `undefined` when the alias has neither — `resolveConnectInput` would then
 * fall back to the default URL, which this deliberately does not.
 */
function configuredBaseUrl(alias: string, env: NodeJS.ProcessEnv): string | undefined {
  return readAliasCredentials(alias, env).baseUrl ?? findBuiltinAlias(alias, env)?.baseUrl;
}

/**
 * The connection the server has configured for an alias itself, for connecting
 * it on first use. `undefined` when the alias has neither a URL nor a login
 * there: `resolveConnectInput` would send it to the default server, and a
 * mistyped alias must not query that. A login without a URL throws the resolver's
 * `alias_base_url_unset`, since only the operator can complete it.
 */
export function resolveConfiguredAlias(
  alias: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConnectInput | undefined {
  if (
    configuredBaseUrl(alias, env) === undefined &&
    configuredLogins(readAliasCredentials(alias, env)).length === 0
  )
    return;
  return resolveConnectInput(alias, {}, env);
}

/** Recovery hint for the `auth_base_url_mismatch` refusal; shared with the `brapi_connect` contract. */
export const AUTH_BASE_URL_MISMATCH_RECOVERY =
  'Omit `baseUrl` to connect to the server configured for this alias, or register the other server under a different alias.';

/**
 * Use the supplied base URL, then alias configuration, built-ins and the
 * default URL, in that order.
 *
 * Env credentials pair with the server configured alongside them:
 * - Per-alias credentials pair with the alias's own URL: its env base URL,
 *   else its enabled builtin URL (for `default`, `BRAPI_DEFAULT_BASE_URL`).
 *   A caller `baseUrl` that differs from it is refused with
 *   `auth_base_url_mismatch`. Credentials with no URL of their own pair with
 *   nothing and are refused with `alias_base_url_unset` — they never fall
 *   back to `BRAPI_DEFAULT_BASE_URL`. Both refusals precede any request.
 * - Default credentials pair with `BRAPI_DEFAULT_BASE_URL` only. For another
 *   alias they attach when the resolved URL is that one and are otherwise
 *   left off, so auth falls through to `none`.
 *
 * URLs compare after normalization (host case, default port, trailing
 * slashes).
 *
 * A configured URL that breaks a base URL rule (`baseUrlProblem`) is refused
 * with `alias_base_url_invalid` before any request, naming the variable that
 * holds it and the rule, never the value. It is checked when it is the URL in
 * use, and when the alias's login pairs with it.
 */
export function resolveConnectInput(
  alias: string,
  agent: { baseUrl?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConnectInput {
  const aliasCreds = readAliasCredentials(alias, env);
  const defaultCreds =
    alias === DEFAULT_ALIAS ? aliasCreds : readAliasCredentials(DEFAULT_ALIAS, env);

  const ownBaseUrl = configuredBaseUrl(alias, env);
  const aliasAuth = deriveAuthFromCredentials(aliasCreds, alias);
  if (aliasAuth && ownBaseUrl === undefined) {
    const envVar = `${aliasEnvPrefix(alias)}BASE_URL`;
    throw configurationError(
      `Alias '${alias}' has a login configured on the server but no base URL of its own, so the login is not sent anywhere. The operator must set ${envVar} or remove the login. No request was made.`,
      {
        reason: 'alias_base_url_unset',
        alias,
        envVar,
        retryable: false,
        recovery: {
          hint: `Ask the operator to set ${envVar} on the server for alias '${alias}', or to remove its login, then retry.`,
        },
      },
    );
  }

  const baseUrl = agent.baseUrl ?? ownBaseUrl ?? defaultCreds.baseUrl;
  if (!baseUrl) {
    throw validationError(
      `No baseUrl provided. The operator can set ${aliasEnvPrefix(alias)}BASE_URL${alias === DEFAULT_ALIAS ? '' : ` or ${aliasEnvPrefix(DEFAULT_ALIAS)}BASE_URL`}.`,
      { alias, reason: 'base_url_required', recovery: { hint: BASE_URL_REQUIRED_RECOVERY } },
    );
  }
  // A configured URL is checked here, where the variable holding it is known;
  // a caller-supplied one is left to the registry's validation.
  const configured = ownBaseUrl ?? defaultCreds.baseUrl;
  const problem =
    configured !== undefined && (agent.baseUrl === undefined || aliasAuth)
      ? baseUrlProblem(configured)
      : undefined;
  if (problem) {
    const envVar = `${aliasEnvPrefix(ownBaseUrl === undefined ? DEFAULT_ALIAS : alias)}BASE_URL`;
    throw configurationError(
      `${envVar} is not a usable BrAPI base URL: ${problem}. Alias '${alias}' cannot connect. No request was made.`,
      {
        reason: 'alias_base_url_invalid',
        alias,
        envVar,
        retryable: false,
        recovery: {
          hint: `Ask the operator to set ${envVar} on the server to an absolute http(s) URL without credentials, a query string or a fragment, then retry.`,
        },
      },
    );
  }
  if (aliasAuth) {
    if (agent.baseUrl === undefined || sameBaseUrl(agent.baseUrl, ownBaseUrl)) {
      return { baseUrl, auth: aliasAuth };
    }
    // A caller URL that breaks a base URL rule fails downstream with that rule,
    // which does not echo it; it just gets no credentials.
    if (comparableBaseUrl(agent.baseUrl) === undefined) return { baseUrl, auth: NONE_AUTH };
    throw forbidden(
      `Alias '${alias}' has server-configured credentials paired with the server configured for it, and the supplied baseUrl points elsewhere. No request was made.`,
      {
        reason: 'auth_base_url_mismatch',
        alias,
        baseUrl: agent.baseUrl,
        retryable: false,
        recovery: { hint: AUTH_BASE_URL_MISMATCH_RECOVERY },
      },
    );
  }

  if (alias !== DEFAULT_ALIAS && sameBaseUrl(baseUrl, defaultCreds.baseUrl)) {
    const defaultAuth = deriveAuthFromCredentials(defaultCreds, DEFAULT_ALIAS);
    if (defaultAuth) return { baseUrl, auth: defaultAuth };
  }
  return { baseUrl, auth: NONE_AUTH };
}

/**
 * True when both are usable base URLs and name the same one: scheme, host
 * (case-insensitive), port (default port elided), and path with trailing slashes
 * dropped. A URL that breaks a base URL rule never matches.
 */
export function sameBaseUrl(a: string, b: string | undefined): boolean {
  if (b === undefined) return false;
  const left = comparableBaseUrl(a);
  return left !== undefined && left === comparableBaseUrl(b);
}

function comparableBaseUrl(value: string): string | undefined {
  if (baseUrlProblem(value)) return;
  const url = new URL(value);
  return `${url.protocol}//${url.host}${trimTrailingSlashes(url.pathname)}`;
}

/**
 * Summary of an alias the agent can call out-of-the-box. Either pre-wired by
 * the operator via `BRAPI_<ALIAS>_BASE_URL` (`origin: 'env'`) or shipped in the
 * built-in known-server registry (`origin: 'builtin'`). Surfaced to the LLM
 * via the connect tool description so agents can pick a shortcut without the
 * human having to enumerate them.
 */
export interface DiscoveredAlias {
  alias: string;
  /** Login used on connect, or the configuration problem preventing it. */
  authMode: AuthMode | 'incomplete' | 'invalid';
  baseUrl: string;
  origin: 'env' | 'builtin';
  /** A built-in server that answers data reads only to its registered users. */
  requiresLogin?: true;
}

const ALIAS_BASE_URL_PATTERN = /^BRAPI_([A-Z0-9_]+)_BASE_URL$/;

/**
 * Inventory of aliases the agent can call without specifying a baseUrl. Merges
 * env-driven entries (operator-set `BRAPI_<X>_BASE_URL`) with the built-in
 * known-server registry. Env-set aliases win when both are present, since the
 * resolver gives env precedence; their `origin` reflects that. `authMode` is
 * what an argument-free `brapi_connect` for the alias resolves to, so the
 * pairing rules apply: a builtin with both username and password reports
 * `sgn`, and default credentials count only on `BRAPI_DEFAULT_BASE_URL`.
 * Credentials with no URL of their own have nothing to connect to, so they
 * never surface an alias.
 *
 * Default-alias entries land first; the rest are alphabetical.
 */
export function discoverConfiguredAliases(env: NodeJS.ProcessEnv = process.env): DiscoveredAlias[] {
  const result: DiscoveredAlias[] = [];
  const seen = new Set<string>();
  const builtins = listBuiltinAliases(env);
  // Reverse-map for hyphen → underscore env-var translation: a builtin named
  // `bti-cassava` exposes BRAPI_BTI_CASSAVA_*, but the regex below only sees
  // the underscored form. Without this map, an env var that shadows a
  // hyphenated builtin would be reported as a separate `bti_cassava` alias.
  const builtinByUnderscoredName = new Map(builtins.map((b) => [b.alias.replace(/-/g, '_'), b]));

  for (const key of Object.keys(env)) {
    const match = key.match(ALIAS_BASE_URL_PATTERN);
    const captured = match?.[1];
    if (!captured) continue;
    const lowerCaptured = captured.toLowerCase();
    const alias = builtinByUnderscoredName.get(lowerCaptured)?.alias ?? lowerCaptured;
    const creds = readAliasCredentials(alias, env);
    if (!creds.baseUrl) continue;
    result.push({
      alias,
      authMode: deriveModeForDiscovery(alias, env),
      baseUrl: creds.baseUrl,
      origin: 'env',
    });
    seen.add(alias);
  }

  for (const builtin of builtins) {
    if (seen.has(builtin.alias)) continue;
    result.push({
      alias: builtin.alias,
      authMode: deriveModeForDiscovery(builtin.alias, env),
      baseUrl: builtin.baseUrl,
      origin: 'builtin',
      ...(builtin.requiresLogin && { requiresLogin: true }),
    });
  }

  result.sort((a, b) => {
    if (a.alias === DEFAULT_ALIAS) return -1;
    if (b.alias === DEFAULT_ALIAS) return 1;
    return a.alias.localeCompare(b.alias);
  });
  return result;
}

function deriveModeForDiscovery(
  alias: string,
  env: NodeJS.ProcessEnv,
): DiscoveredAlias['authMode'] {
  try {
    return resolveConnectInput(alias, {}, env).auth.mode;
  } catch (error) {
    if (
      !(error instanceof McpError) ||
      !['alias_base_url_invalid', 'alias_login_invalid'].includes(String(error.data?.reason))
    )
      throw error;
    return error.data?.missingVars ? 'incomplete' : 'invalid';
  }
}

/** Safe identifiers for the alias field. Paths and credentials stay private. */
export function formatConfiguredAliasesHint(aliases: DiscoveredAlias[]): string {
  const parts: string[] = [];
  for (const origin of ['builtin', 'env'] as const) {
    const entries = aliases
      .filter((item) => item.origin === origin)
      .map(({ alias, baseUrl, authMode, requiresLogin }) => {
        if (authMode === 'incomplete') return `\`${alias}\` (incomplete login)`;
        if (authMode === 'invalid') return `\`${alias}\` (check configuration)`;
        const noLogin = requiresLogin ? 'login required, none configured' : 'no login';
        const login = authMode === 'none' ? noLogin : `${authMode} login`;
        return `\`${alias}\` (${new URL(baseUrl).host}, ${login})`;
      });
    const label = origin === 'builtin' ? 'Built-in known servers' : 'Operator-configured aliases';
    if (entries.length) parts.push(`${label}: ${entries.join(', ')}.`);
  }
  return parts.join(' ');
}

/** Shared by the resolver and the connect error contract. */
export const BASE_URL_REQUIRED_RECOVERY =
  'Supply a BrAPI v2 baseUrl or choose a configured or built-in alias.';
