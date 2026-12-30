/**
 * @fileoverview `brapi://calls` — capability profile (raw `/calls` data) for
 * the default connection. Useful for clients that want the full descriptor
 * map without the orientation-envelope wrapping.
 *
 * @module mcp-server/resources/definitions/brapi-calls.resource
 */

import { type HandlerContext, resource } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { requireRegisteredConnection } from '@/mcp-server/tools/shared/find-helpers.js';
import { DISCOVERY_NOT_FOUND_ERROR } from '@/services/capability-registry/capability-registry.js';
import { getCapabilityRegistry } from '@/services/capability-registry/index.js';

async function loadCallsProfile(ctx: HandlerContext<'unknown_alias'>) {
  const capabilities = getCapabilityRegistry();
  const connection = await requireRegisteredConnection(ctx, undefined);
  const lookup: { auth?: typeof connection.resolvedAuth } = {};
  if (connection.resolvedAuth) lookup.auth = connection.resolvedAuth;
  const profile = await capabilities.profile(connection.baseUrl, ctx, lookup);
  return {
    alias: connection.alias,
    baseUrl: connection.baseUrl,
    server: profile.server,
    crops: profile.crops,
    supported: profile.supported,
    fetchedAt: profile.fetchedAt,
  };
}

export const brapiCallsResource = resource('brapi://calls', {
  name: 'brapi-calls',
  title: 'BrAPI capability profile',
  description:
    'Capability profile for the default BrAPI connection — supported services, their HTTP methods, declared versions, and crops list. Mirrors what /serverinfo + /calls returned at the last load.',
  mimeType: 'application/json',
  errors: [
    {
      reason: 'unknown_alias',
      code: JsonRpcErrorCode.NotFound,
      when: 'No default BrAPI connection is registered, and the server has no default base URL configured to connect on first use',
      recovery:
        'Call brapi_connect with a `baseUrl` (without an alias, or with alias `default`) before reading this resource.',
      thrownBy: 'service',
    },
    {
      reason: 'auth_token_exchange_failed',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Connecting the default alias on first use, the SGN or OAuth token exchange against the BrAPI /token endpoint failed',
      recovery:
        'Ask the operator to check the credentials configured for the default alias and that the server exposes /token.',
      thrownBy: 'service',
    },
    {
      reason: 'auth_no_access_token',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Connecting the default alias on first use, the token endpoint answered without returning an access token',
      recovery:
        'Ask the operator to check that the credentials configured for the default alias are valid and that the upstream IdP issues access tokens for this grant.',
      thrownBy: 'service',
    },
    DISCOVERY_NOT_FOUND_ERROR,
    {
      reason: 'capability_discovery_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Neither /serverinfo nor /calls listed any call, and at least one of them timed out, was unreachable, or answered 429 or a 5xx other than 501, so nothing was cached',
      recovery:
        'The BrAPI server is slow or unreachable right now. Read this resource again in a minute; if it keeps failing, the server may be down.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'The BrAPI server answered HTTP 401: it requires credentials, or rejected the ones sent',
      recovery:
        'Ask the operator to configure credentials for the default alias, then read this resource again.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The BrAPI server answered HTTP 403: the credentials sent, or their absence, lack access',
      recovery:
        'Ask the operator to check permissions for the default alias, then read this resource again.',
      thrownBy: 'service',
    },
    {
      reason: 'alias_base_url_invalid',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The default base URL configured on the server is not an absolute http(s) URL, or carries credentials, a query string or a fragment',
      recovery:
        'Ask the operator to set the default base URL to an absolute http(s) URL, then read this resource again.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_base_url_unset',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'A login is configured on the server for the default alias, but no base URL',
      recovery:
        'Ask the operator to set the base URL for the default alias, then read this resource again.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'alias_login_invalid',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The default alias has an incomplete login, multiple logins or credentials that cannot be sent in a header',
      recovery:
        'Ask the operator to keep one valid login for the default alias, then read this resource again.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'private_address_blocked',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The default base URL configured on the server, or its token URL, is on a private or reserved address this server may not reach',
      recovery:
        'Ask the operator to point the default base URL at a publicly routable host, or to allow private addresses on this server, then read this resource again.',
      retryable: false,
      thrownBy: 'service',
    },
  ] as const,
  handler(_params, ctx) {
    return loadCallsProfile(ctx);
  },
  list: () => ({
    resources: [
      {
        uri: 'brapi://calls',
        name: 'BrAPI capability profile',
        mimeType: 'application/json',
      },
    ],
  }),
});
