/**
 * Aggregated Feishu surface for the top-level `specovo` package entrypoint
 * (`import { feishu } from 'specovo'` -> `feishu.gateway`, `feishu.cards`,
 * `feishu.docs`, `feishu.bitable`). Sub-module namespaces avoid export-name
 * collisions between the four Feishu packages.
 */
export * as gateway from '../feishu/gateway/index.js';
export * as cards from '../feishu/cards/index.js';
export * as docs from '../feishu/docs/index.js';
export * as bitable from '../feishu/bitable/index.js';
export type * from '../feishu/types.js';
