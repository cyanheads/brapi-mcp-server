/**
 * @fileoverview Public API barrel for the ServerRegistry service.
 *
 * @module services/server-registry
 */

export { connectionCacheKey } from './connection-cache-key.js';
export type { RegisterInput, TokenFetcher } from './server-registry.js';
export {
  baseUrlProblem,
  DEFAULT_ALIAS,
  getServerRegistry,
  initServerRegistry,
  resetServerRegistry,
  ServerRegistry,
  trimTrailingSlashes,
} from './server-registry.js';
export type { AuthMode, ConnectAuth, ConnectionLogin, RegisteredServer } from './types.js';
