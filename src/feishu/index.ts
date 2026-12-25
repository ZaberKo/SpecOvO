/**
 * Aggregated Feishu capability surface (`specovo.feishu`).
 *
 * Sub-modules (`cards`, `docs`, `gateway`) are exposed as namespaces to prevent
 * identically named exports from colliding, alongside shared Feishu types and helpers.
 */
export * as cards from './cards/index.js';
export * as docs from './docs/index.js';
export * as gateway from './gateway/index.js';
export * from './rbac.js';
export * from './types.js';
