/**
 * @fileoverview `brapi_connect` — session-bootstrap tool. Authenticates to a
 * BrAPI v2 server, registers the connection under a named alias, loads the
 * capability profile (via CapabilityRegistry), and returns the full
 * orientation envelope inline. One call fully orients the agent — the same
 * envelope is available on-demand via `brapi_server_info`.
 *
 * @module mcp-server/tools/definitions/brapi-connect.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  AUTH_BASE_URL_MISMATCH_RECOVERY,
  BASE_URL_REQUIRED_RECOVERY,
  discoverConfiguredAliases,
  formatConfiguredAliasesHint,
  resolveConnectInput,
} from '@/config/alias-credentials.js';
import { getBrapiClient } from '@/services/brapi-client/index.js';
import { DISCOVERY_NOT_FOUND_ERROR } from '@/services/capability-registry/capability-registry.js';
import {
  type CapabilityLookupOptions,
  getCapabilityRegistry,
} from '@/services/capability-registry/index.js';
import { getServerRegistry } from '@/services/server-registry/index.js';
import { logConnectionRegistered, NonBlankString } from '../shared/find-helpers.js';
import { omitEmptyText } from '../shared/omit-empty-text.js';
import {
  buildOrientationEnvelope,
  formatOrientationEnvelope,
  OrientationEnvelopeSchema,
} from '../shared/orientation-envelope.js';

const aliasHint = formatConfiguredAliasesHint(discoverConfiguredAliases());

export const brapiConnect = tool('brapi_connect', {
  description:
    'Connect to a BrAPI v2 server and return its identity, capabilities, content summary and suggested tools. Configured aliases connect on first use. Supply baseUrl to add a public server or re-point an alias. Logins come only from server configuration. Without an MCP session or per-user auth, aliases are shared: re-registering an alias re-points other callers’ requests.',
  annotations: {
    openWorldHint: true,
    readOnlyHint: false,
    idempotentHint: true,
  },
  errors: [
    {
      reason: 'base_url_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No baseUrl was supplied and neither the alias nor the default has a server URL.',
      recovery: BASE_URL_REQUIRED_RECOVERY,
      thrownBy: 'service',
    },
    {
      reason: 'auth_base_url_mismatch',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The alias has server-configured credentials and the supplied baseUrl differs from the server configured for it',
      recovery: AUTH_BASE_URL_MISMATCH_RECOVERY,
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_base_url_unset',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The alias has server-configured credentials but no base URL of its own (no BRAPI_<ALIAS>_BASE_URL and no enabled built-in), so they pair with no server',
      recovery:
        'Ask the operator to set BRAPI_<ALIAS>_BASE_URL on the server for this alias, or to remove its login, before retrying.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_base_url_invalid',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The base URL configured on the server for this alias is not an absolute http(s) URL, or carries credentials, a query string or a fragment. Not checked when `baseUrl` is passed and the alias has no login',
      recovery:
        'Ask the operator to set BRAPI_<ALIAS>_BASE_URL on the server to an absolute http(s) URL for this alias before retrying.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_login_invalid',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'This alias has an incomplete login, multiple logins or credentials that cannot be sent in a header',
      recovery: 'Ask the operator to keep one valid login for this alias before retrying.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'private_address_blocked',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The base URL, or the OAuth token URL, is on a private or reserved address this server may not reach',
      recovery:
        'Pass a publicly routable baseUrl, or ask the operator to allow private addresses on this server.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'auth_token_exchange_failed',
      code: JsonRpcErrorCode.Forbidden,
      when: 'SGN or OAuth token exchange against the BrAPI /token endpoint failed',
      recovery:
        'Ask the operator to verify the credentials and that the server exposes /token before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'auth_no_access_token',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Token endpoint responded but did not return an access_token',
      recovery:
        'Ask the operator to confirm the credentials are valid and the upstream IdP issues access tokens for this grant.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'The server answered HTTP 401 on /serverinfo or /calls — it requires login for capability discovery',
      recovery:
        'Choose an alias with a configured login or ask the operator to configure credentials for this alias server-side.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The server answered HTTP 403 on /serverinfo or /calls — the request (anonymous or credentialed) lacks read access',
      recovery:
        'Choose an alias with read access or ask the operator to configure such credentials for this alias server-side.',
      thrownBy: 'service',
    },
    DISCOVERY_NOT_FOUND_ERROR,
    {
      reason: 'capability_discovery_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Neither /serverinfo nor /calls listed any call, and at least one of them timed out, was unreachable, or answered 429 or a 5xx other than 501, so nothing was cached',
      recovery:
        'The BrAPI server is slow or unreachable right now. Retry brapi_connect in a minute; if it keeps failing, the server may be down.',
      retryable: true,
      thrownBy: 'service',
    },
  ] as const,
  input: z.object({
    baseUrl: z
      .preprocess(omitEmptyText, NonBlankString.optional())
      .describe(
        'Absolute BrAPI v2 URL including any path prefix but no query string or fragment, e.g. https://test-server.brapi.org/brapi/v2. Omit to use the configured URL.',
      ),
    alias: z
      .preprocess(
        omitEmptyText,
        z
          .string()
          .regex(/^[a-zA-Z0-9_-]+$/)
          .default('default'),
      )
      .describe(
        `Use a configured alias for its server and login, or a new name with baseUrl for a public server. ${aliasHint}`.trim(),
      ),
  }),
  output: OrientationEnvelopeSchema,

  async handler(input, ctx) {
    const registry = getServerRegistry();
    const capabilities = getCapabilityRegistry();
    const client = getBrapiClient();

    const resolved = resolveConnectInput(input.alias, { baseUrl: input.baseUrl });

    // Nothing persists until the connection has proven itself: token exchange
    // and a fresh capability fetch run first, so any failure leaves the previous
    // registration under this alias (and its cached profile) as it was.
    const connection = await registry.resolve(ctx, {
      alias: input.alias,
      baseUrl: resolved.baseUrl,
      auth: resolved.auth,
    });
    const profileLookup: CapabilityLookupOptions = { forceRefresh: true };
    if (connection.resolvedAuth) profileLookup.auth = connection.resolvedAuth;
    await capabilities.profile(connection.baseUrl, ctx, profileLookup);
    await registry.save(ctx, connection);
    logConnectionRegistered(ctx, connection);

    return buildOrientationEnvelope(ctx, connection, {
      registry: capabilities,
      client,
    });
  },

  format: (result) => [{ type: 'text', text: formatOrientationEnvelope(result) }],
});
