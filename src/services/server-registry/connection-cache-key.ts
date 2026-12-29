/**
 * @fileoverview The key that data cached for a connection is stored under. Two
 * logins on one server can see different records and capabilities, so the key
 * covers the base URL and the login, as a digest that reveals neither.
 *
 * @module services/server-registry/connection-cache-key
 */

import { createHash } from 'node:crypto';
import type { ConnectionLogin } from './types.js';

/** State-key segment for one server and one login, or for anonymous use of the server. */
export function connectionCacheKey(baseUrl: string, login: ConnectionLogin | undefined): string {
  if (!login) return sha256(baseUrl);
  return digest(
    baseUrl,
    login.loginId ?? digest(login.headerName.toLowerCase(), login.headerValue),
  );
}

/** SHA-256 over the parts, each kept apart from the next. */
export function digest(...parts: string[]): string {
  return sha256(JSON.stringify(parts));
}

/** Hex, so it fits the `[A-Za-z0-9._/-]` alphabet of state keys without a lossy mapping. */
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
