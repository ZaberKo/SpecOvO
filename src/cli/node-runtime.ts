/**
 * Production runtime floor mandated by `CONSTITUTION.md §1` (Node.js 26 LTS).
 */
export const REQUIRED_NODE_MAJOR = 26;
/** Oldest development runtime tolerated when `--allow-node24` is passed. */
export const DEV_FALLBACK_NODE_MAJOR = 24;

export type NodeRuntimeVerdict = 'supported' | 'dev_fallback' | 'unsupported';

export interface NodeRuntimeAssessment {
  readonly version: string;
  readonly major: number;
  readonly verdict: NodeRuntimeVerdict;
  readonly message: string;
}

export function parseNodeMajor(version: string): number {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) {
    return Number.NaN;
  }
  return Number.parseInt(match[1]!, 10);
}

/**
 * Classifies the running Node.js version against the `>=26.0.0` production floor.
 * Node.js 24/25 is accepted only as an explicit, non-fatal development fallback.
 */
export function assessNodeRuntime(
  version: string,
  options: { readonly allowNode24?: boolean } = {},
): NodeRuntimeAssessment {
  const major = parseNodeMajor(version);
  if (Number.isNaN(major)) {
    return {
      version,
      major,
      verdict: 'unsupported',
      message: `Unrecognized Node.js version "${version}"; SpecOvO requires >=${REQUIRED_NODE_MAJOR}.0.0`,
    };
  }
  if (major >= REQUIRED_NODE_MAJOR) {
    return {
      version,
      major,
      verdict: 'supported',
      message: `Node.js v${version} satisfies the production floor >=${REQUIRED_NODE_MAJOR}.0.0`,
    };
  }
  if (options.allowNode24 === true && major >= DEV_FALLBACK_NODE_MAJOR) {
    return {
      version,
      major,
      verdict: 'dev_fallback',
      message: `Node.js v${version} is below the production floor >=${REQUIRED_NODE_MAJOR}.0.0; tolerated as a development fallback (--allow-node24). Upgrade to Node.js ${REQUIRED_NODE_MAJOR} LTS before production use.`,
    };
  }
  return {
    version,
    major,
    verdict: 'unsupported',
    message:
      major >= DEV_FALLBACK_NODE_MAJOR
        ? `Node.js v${version} is below the production floor >=${REQUIRED_NODE_MAJOR}.0.0 (pass --allow-node24 to tolerate it on development hosts)`
        : `Node.js v${version} is unsupported; SpecOvO requires >=${REQUIRED_NODE_MAJOR}.0.0`,
  };
}
