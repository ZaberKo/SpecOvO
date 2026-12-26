import crypto from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  RiskTierSchema,
  WorkflowStageSchema,
  validateWithSchema,
} from "../../storage/schemas.js";

/**
 * Leading sentinel line written inside the Project Board Cloud Doc's folded
 * `Code` data block (`block_type: 14`) so the embedded Feishu Docs Add-on can
 * locate and parse live `GitGraphSnapshot` payloads via `BlockitClient`.
 */
export const GIT_GRAPH_DATA_MARKER = "SPECOVO_GIT_GRAPH_DATA_V1";

/** Maximum serialized character count for `${GIT_GRAPH_DATA_MARKER}\n${JSON.stringify(snapshot)}`. */
export const GIT_GRAPH_MAX_DATA_CHARS = 85_000;

/** Maximum serialized character count for the optional `add_ons.record` inline bootstrap payload. */
export const GIT_GRAPH_MAX_ADDON_RECORD_CHARS = 60_000;

export const GitGraphBranchKindSchema = Type.Union([
  Type.Literal("local"),
  Type.Literal("remote"),
  Type.Literal("workflow"),
]);
export type GitGraphBranchKind = Static<typeof GitGraphBranchKindSchema>;

export const GitGraphBranchInfoSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    kind: GitGraphBranchKindSchema,
    headSha: Type.String(),
    isDefault: Type.Boolean(),
    isCurrentHead: Type.Boolean(),
    upstream: Type.Optional(Type.String({ minLength: 1 })),
    aheadOfUpstream: Type.Optional(Type.Integer({ minimum: 0 })),
    behindUpstream: Type.Optional(Type.Integer({ minimum: 0 })),
    aheadOfDefault: Type.Optional(Type.Integer({ minimum: 0 })),
    behindDefault: Type.Optional(Type.Integer({ minimum: 0 })),
    workflowSlug: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type GitGraphBranchInfo = Static<typeof GitGraphBranchInfoSchema>;

export const GitGraphTagInfoSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    sha: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type GitGraphTagInfo = Static<typeof GitGraphTagInfoSchema>;

export const GitGraphFileChangeStatusSchema = Type.Union([
  Type.Literal("A"),
  Type.Literal("M"),
  Type.Literal("D"),
  Type.Literal("R"),
  Type.Literal("C"),
  Type.Literal("U"),
]);
export type GitGraphFileChangeStatus = Static<typeof GitGraphFileChangeStatusSchema>;

export const GitGraphFileChangeSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    status: GitGraphFileChangeStatusSchema,
    additions: Type.Optional(Type.Integer({ minimum: 0 })),
    deletions: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type GitGraphFileChange = Static<typeof GitGraphFileChangeSchema>;

export const GitGraphCommitNodeSchema = Type.Object(
  {
    sha: Type.String({ minLength: 1 }),
    shortSha: Type.String({ minLength: 1 }),
    parents: Type.Array(Type.String({ minLength: 1 })),
    subject: Type.String(),
    authorName: Type.String(),
    timestamp: Type.String({ minLength: 1 }),
    refs: Type.Array(Type.String({ minLength: 1 })),
    workflowSlug: Type.Optional(Type.String({ minLength: 1 })),
    files: Type.Optional(Type.Array(GitGraphFileChangeSchema)),
  },
  { additionalProperties: false },
);
export type GitGraphCommitNode = Static<typeof GitGraphCommitNodeSchema>;

export const GitGraphTaskChecklistItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    text: Type.String(),
    done: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type GitGraphTaskChecklistItem = Static<typeof GitGraphTaskChecklistItemSchema>;

export const GitGraphMergeReadinessStatusSchema = Type.Union([
  Type.Literal("fast_forward"),
  Type.Literal("clean"),
  Type.Literal("conflict"),
  Type.Literal("up_to_date"),
  Type.Literal("unknown"),
]);
export type GitGraphMergeReadinessStatus = Static<typeof GitGraphMergeReadinessStatusSchema>;

export const GitGraphMergeReadinessSchema = Type.Object(
  {
    targetBranch: Type.String({ minLength: 1 }),
    aheadCount: Type.Integer({ minimum: 0 }),
    behindCount: Type.Integer({ minimum: 0 }),
    status: GitGraphMergeReadinessStatusSchema,
    conflictFiles: Type.Array(Type.String({ minLength: 1 })),
    overlappingSlugs: Type.Array(Type.String({ minLength: 1 })),
    overlappingFiles: Type.Array(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type GitGraphMergeReadiness = Static<typeof GitGraphMergeReadinessSchema>;

export const GitGraphWorkflowItemSchema = Type.Object(
  {
    slug: Type.String({ minLength: 1 }),
    title: Type.String(),
    stage: WorkflowStageSchema,
    stageLabel: Type.String({ minLength: 1 }),
    isActive: Type.Boolean(),
    riskTier: Type.Optional(RiskTierSchema),
    requester: Type.String(),
    updatedAt: Type.String({ minLength: 1 }),
    branch: Type.Optional(Type.String({ minLength: 1 })),
    baseRef: Type.Optional(Type.String({ minLength: 1 })),
    baseSha: Type.Optional(Type.String({ minLength: 1 })),
    targetBranch: Type.Optional(Type.String({ minLength: 1 })),
    headSha: Type.Optional(Type.String({ minLength: 1 })),
    commitSha: Type.Optional(Type.String({ minLength: 1 })),
    revertCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    spanCommitShas: Type.Array(Type.String({ minLength: 1 })),
    dirtyFileCount: Type.Optional(Type.Integer({ minimum: 0 })),
    dirtyFiles: Type.Optional(Type.Array(GitGraphFileChangeSchema)),
    tasksDone: Type.Optional(Type.Integer({ minimum: 0 })),
    tasksTotal: Type.Optional(Type.Integer({ minimum: 0 })),
    tasksChecklist: Type.Optional(Type.Array(GitGraphTaskChecklistItemSchema)),
    coderLabel: Type.Optional(Type.String({ minLength: 1 })),
    reviewerLabel: Type.Optional(Type.String({ minLength: 1 })),
    reviewDocUrl: Type.Optional(Type.String({ minLength: 1 })),
    revisionRound: Type.Optional(Type.Integer({ minimum: 0 })),
    mergeReadiness: Type.Optional(GitGraphMergeReadinessSchema),
  },
  { additionalProperties: false },
);
export type GitGraphWorkflowItem = Static<typeof GitGraphWorkflowItemSchema>;

export const GitGraphSnapshotSchema = Type.Object(
  {
    version: Type.Literal(1),
    project: Type.String({ minLength: 1 }),
    defaultBranch: Type.String({ minLength: 1 }),
    emptyRepo: Type.Boolean(),
    truncatedHistory: Type.Boolean(),
    syncedAt: Type.String({ minLength: 1 }),
    contentHash: Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]{64}$" }),
    branches: Type.Array(GitGraphBranchInfoSchema),
    tags: Type.Array(GitGraphTagInfoSchema),
    commits: Type.Array(GitGraphCommitNodeSchema),
    workflows: Type.Array(GitGraphWorkflowItemSchema),
  },
  {
    $id: "https://specovo.internal/schemas/git-graph-snapshot.schema.json",
    title: "SpecOvO Workflow-Aware Git Graph Snapshot V1",
    additionalProperties: false,
  },
);
export type GitGraphSnapshot = Static<typeof GitGraphSnapshotSchema>;

export interface GitGraphAddonBootstrapRecord {
  readonly version: 1;
  readonly project: string;
  readonly marker: typeof GIT_GRAPH_DATA_MARKER;
  readonly contentHash: string;
  readonly snapshot?: GitGraphSnapshot;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        sorted[key] = canonicalizeValue(val);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a deterministic SHA-256 hex digest of a `GitGraphSnapshot` excluding
 * volatile `syncedAt` and `contentHash` fields so unchanged Git/workflow state
 * always produces an identical hash.
 */
export function computeGitGraphSnapshotContentHash(
  snapshot: Omit<GitGraphSnapshot, "syncedAt" | "contentHash"> & {
    readonly syncedAt?: string;
    readonly contentHash?: string;
  },
): string {
  const { syncedAt: _ignoredSyncedAt, contentHash: _ignoredHash, ...stable } = snapshot;
  const canonicalJson = JSON.stringify(canonicalizeValue(stable));
  return crypto.createHash("sha256").update(canonicalJson, "utf8").digest("hex");
}

/**
 * Validates an unknown payload against `GitGraphSnapshotSchema` using TypeBox + `node:assert`.
 */
export function validateGitGraphSnapshot(value: unknown): GitGraphSnapshot {
  return validateWithSchema(GitGraphSnapshotSchema, value, "GitGraphSnapshot");
}

/**
 * Serializes a `GitGraphSnapshot` for the folded `Code` data block (`SPECOVO_GIT_GRAPH_DATA_V1`).
 */
export function serializeGitGraphDataBlockContent(snapshot: GitGraphSnapshot): string {
  return `${GIT_GRAPH_DATA_MARKER}\n${JSON.stringify(snapshot)}`;
}

/**
 * Parses and validates a `SPECOVO_GIT_GRAPH_DATA_V1` data block string, returning
 * `undefined` if the marker is absent or JSON/schema validation fails.
 */
export function parseGitGraphDataBlockContent(raw: string): GitGraphSnapshot | undefined {
  const trimmed = raw.trim();
  const markerIndex = trimmed.indexOf(GIT_GRAPH_DATA_MARKER);
  if (markerIndex < 0) {
    return undefined;
  }
  const afterMarker = trimmed.slice(markerIndex + GIT_GRAPH_DATA_MARKER.length).trim();
  if (!afterMarker.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(afterMarker);
    if (!Value.Check(GitGraphSnapshotSchema, parsed)) {
      return undefined;
    }
    return parsed as GitGraphSnapshot;
  } catch {
    return undefined;
  }
}

/**
 * Builds the JSON string stored in `add_ons.record` during initial block creation,
 * inlining `snapshot` when it fits cleanly within `maxChars` (`60,000` by default).
 */
export function buildGitGraphAddonRecord(
  snapshot: GitGraphSnapshot,
  maxChars: number = GIT_GRAPH_MAX_ADDON_RECORD_CHARS,
): string {
  const fullRecord: GitGraphAddonBootstrapRecord = {
    version: 1,
    project: snapshot.project,
    marker: GIT_GRAPH_DATA_MARKER,
    contentHash: snapshot.contentHash,
    snapshot,
  };
  const serializedFull = JSON.stringify(fullRecord);
  if (serializedFull.length <= maxChars) {
    return serializedFull;
  }
  const compactRecord: GitGraphAddonBootstrapRecord = {
    version: 1,
    project: snapshot.project,
    marker: GIT_GRAPH_DATA_MARKER,
    contentHash: snapshot.contentHash,
  };
  return JSON.stringify(compactRecord);
}
