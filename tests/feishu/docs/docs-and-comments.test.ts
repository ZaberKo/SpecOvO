import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertConcreteDecisionHeading,
  buildGate1ReviewInputFromChangeFiles,
  buildSinglePageReviewDocBlocks,
  CloudDocBatchCommentsClient,
  publishSinglePageReviewDoc,
  readValidatedScreenshotUpload,
  ReviewDocLockedError,
  SpecCloudDocsMirror,
  type ReviewDecisionItem,
} from "../../../src/feishu/docs/index.js";
import { DocxBlockType, type DocxBlockNode, type FeishuSdkClient } from "../../../src/feishu/types.js";

// Valid 1x1 transparent PNG bytes
const VALID_1X1_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function createMockDocsAndDriveClient() {
  let folderSeq = 0;
  let docSeq = 0;
  let mediaSeq = 0;

  const createdFolders: Array<{ token: string; name: string; parentToken: string }> = [];
  const movedFiles: Array<{ fileToken: string; type: string; destinationFolderToken: string }> = [];
  const createdDocs = new Map<string, { title: string; folderToken?: string }>();
  const docDescendants = new Map<string, DocxBlockNode[]>();
  const replacedImages: Array<{ documentId: string; blockId: string; imageToken: string }> = [];
  const uploadedMedia: Array<{ fileName: string; parentNode: string; size: number }> = [];

  const commentRequests: Array<{
    method: string;
    url: string;
    params?: Record<string, unknown>;
    data?: unknown;
  }> = [];
  const solvedPatches: Array<{ fileToken: string; commentId: string; isSolved: boolean }> = [];

  const mockUnresolvedPages = [
    {
      has_more: true,
      page_token: "cpage_2",
      items: [
        {
          comment_id: "cmt_101",
          user_id: "ou_maint_a",
          is_solved: false,
          is_whole: false,
          quote: "The retry timeout SHALL default to 30 seconds on transient 503 errors.",
          reply_list: {
            replies: [
              {
                reply_id: "rep_1",
                user_id: "ou_maint_a",
                create_time: 1734600100,
                content: {
                  elements: [
                    {
                      type: "text_run",
                      text_run: { text: "Change retry timeout to 15 seconds max." },
                    },
                  ],
                },
              },
            ],
          },
        },
        {
          comment_id: "cmt_already_solved",
          user_id: "ou_maint_a",
          is_solved: true,
          is_whole: false,
          quote: "Old solved item",
          reply_list: { replies: [] },
        },
      ],
    },
    {
      has_more: false,
      items: [
        {
          comment_id: "cmt_102",
          user_id: "ou_maint_b",
          is_solved: false,
          is_whole: false,
          quote: "CSV exports MUST emit an ISO-8601 `# Generated-At` header line.",
          reply_list: {
            replies: [
              {
                reply_id: "rep_2a",
                user_id: "ou_maint_b",
                create_time: 1734600200,
                content: {
                  elements: [
                    {
                      type: "text_run",
                      text_run: { text: "Make the comment prefix configurable." },
                    },
                  ],
                },
              },
              {
                reply_id: "rep_2b",
                user_id: "ou_maint_a",
                create_time: 1734600210,
                content: {
                  elements: [
                    {
                      type: "text_run",
                      text_run: { text: "Agreed, default to `#`." },
                    },
                  ],
                },
              },
            ],
          },
        },
        {
          comment_id: "cmt_103",
          user_id: "ou_maint_a",
          is_solved: false,
          is_whole: false,
          quote: "Custom standalone Web frontend, OAuth portal, public HTTPS server",
          reply_list: {
            replies: [
              {
                reply_id: "rep_3",
                user_id: "ou_maint_a",
                create_time: 1734600300,
                content: {
                  elements: [
                    {
                      type: "text_run",
                      text_run: { text: "Also mention scheduled email digests in Out of Scope." },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  ];

  const client = {
    request: vi.fn(
      async (opts: {
        method: string;
        url: string;
        params?: Record<string, unknown>;
        data?: unknown;
      }) => {
        commentRequests.push(opts);
        if (opts.method === "GET" && opts.url.endsWith("/comments")) {
          const pageToken = opts.params?.page_token;
          const page = pageToken === "cpage_2" ? mockUnresolvedPages[1] : mockUnresolvedPages[0];
          return { code: 0, data: page };
        }
        if (opts.method === "POST" && opts.url.includes("/replies")) {
          return { code: 0, data: { reply_id: "rep_bot_ack" } };
        }
        return { code: 0, data: {} };
      },
    ),
    drive: {
      file: {
        createFolder: vi.fn(
          async (payload: { data: { name: string; folder_token: string } }) => {
            const token = `fld_${++folderSeq}_${payload.data.name}`;
            createdFolders.push({
              token,
              name: payload.data.name,
              parentToken: payload.data.folder_token,
            });
            return {
              code: 0,
              data: { token, url: `https://feishu.cn/drive/folder/${token}` },
            };
          },
        ),
        move: vi.fn(
          async (payload: {
            path: { file_token: string };
            data: { type: string; folder_token: string };
          }) => {
            movedFiles.push({
              fileToken: payload.path.file_token,
              type: payload.data.type,
              destinationFolderToken: payload.data.folder_token,
            });
            return { code: 0, data: { task_id: "move_task_1" } };
          },
        ),
      },
      media: {
        uploadAll: vi.fn(
          async (payload: {
            data: { file_name: string; parent_node: string; size: number; file: Buffer };
          }) => {
            uploadedMedia.push({
              fileName: payload.data.file_name,
              parentNode: payload.data.parent_node,
              size: payload.data.size,
            });
            return { file_token: `img_tok_${++mediaSeq}` };
          },
        ),
      },
      fileComment: {
        patch: vi.fn(
          async (payload: {
            path: { file_token: string; comment_id: string };
            data: { is_solved: boolean };
          }) => {
            solvedPatches.push({
              fileToken: payload.path.file_token,
              commentId: payload.path.comment_id,
              isSolved: payload.data.is_solved,
            });
            return { code: 0, data: { data: "ok" } };
          },
        ),
        create: vi.fn(async () => ({
          code: 0,
          data: { reply_list: { replies: [{ reply_id: "rep_whole_1" }] } },
        })),
      },
    },
    docx: {
      document: {
        create: vi.fn(
          async (payload: { data: { title: string; folder_token?: string } }) => {
            const docId = `doc_${++docSeq}`;
            createdDocs.set(docId, {
              title: payload.data.title,
              folderToken: payload.data.folder_token,
            });
            docDescendants.set(docId, []);
            return {
              code: 0,
              data: { document: { document_id: docId, title: payload.data.title } },
            };
          },
        ),
      },
      documentBlock: {
        get: vi.fn(async (payload: { path: { document_id: string } }) => {
          const current = docDescendants.get(payload.path.document_id) ?? [];
          const topChildren = current
            .filter((b) => b.parent_id === payload.path.document_id)
            .map((b) => b.block_id);
          return {
            code: 0,
            data: { block: { children: topChildren } },
          };
        }),
        patch: vi.fn(
          async (payload: {
            path: { document_id: string; block_id: string };
            data: { replace_image?: { token: string } };
          }) => {
            if (payload.data.replace_image?.token) {
              replacedImages.push({
                documentId: payload.path.document_id,
                blockId: payload.path.block_id,
                imageToken: payload.data.replace_image.token,
              });
            }
            return { code: 0, data: {} };
          },
        ),
      },
      documentBlockChildren: {
        batchDelete: vi.fn(async (payload: { path: { document_id: string } }) => {
          docDescendants.set(payload.path.document_id, []);
          return { code: 0, data: {} };
        }),
      },
      documentBlockDescendant: {
        create: vi.fn(
          async (payload: {
            path: { document_id: string };
            data: { descendants: DocxBlockNode[] };
          }) => {
            docDescendants.set(payload.path.document_id, payload.data.descendants);
            return {
              code: 0,
              data: {
                children: payload.data.descendants,
                block_id_relations: payload.data.descendants.map((b) => ({
                  temporary_block_id: b.block_id,
                  block_id: `srv_${b.block_id}`,
                })),
              },
            };
          },
        ),
      },
    },
  } as unknown as FeishuSdkClient;

  return {
    client,
    createdFolders,
    movedFiles,
    createdDocs,
    docDescendants,
    replacedImages,
    uploadedMedia,
    commentRequests,
    solvedPatches,
  };
}

describe("Task 3.3: 1:1 Cloud Docs Mirror, 3-Layer TextStyle.folded Review Renderer & Batch Inline Comments", () => {
  let tempDir: string;
  let specDir: string;
  let artifactsDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "specovo-feishu-docs-"));
    specDir = path.join(tempDir, "spec");
    artifactsDir = path.join(tempDir, "artifacts");
    await fs.mkdir(path.join(specDir, "specs", "auth"), { recursive: true });
    await fs.mkdir(path.join(specDir, "specs", "export"), { recursive: true });
    await fs.mkdir(artifactsDir, { recursive: true });

    await fs.writeFile(
      path.join(specDir, "OVERVIEW.md"),
      "# Overview\n\nOrder management service.\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(specDir, "CONSTITUTION.md"),
      "# Constitution\n\n- Strict TypeScript ESM.\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(specDir, "specs", "auth", "session.md"),
      "# Session Capability\n\n### Requirement: Session Expiry\nSessions SHALL expire after 24 hours.\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(specDir, "specs", "export", "csv.md"),
      "# CSV Export\n\n### Requirement: UTF-8 Encoding\nCSV exports MUST be UTF-8.\n",
      "utf8",
    );
  });

  it("renders 5 multi-capability items in 1 single-page Cloud Doc with risk-asymmetric Round-1 TextStyle.folded defaults and Round-2 Revision Delta collapsing untouched sections", () => {
    // Empty / emoji-only headings MUST be rejected while Chinese and English headings pass without English suffix regexes
    expect(() => assertConcreteDecisionHeading("   ")).toThrow(/must not be empty/);
    expect(() => assertConcreteDecisionHeading("🟡   ")).toThrow(/must not be empty/);
    expect(assertConcreteDecisionHeading("🟢 订单分页统一采用游标分页方案")).toBe(
      "订单分页统一采用游标分页方案",
    );

    const verbatimTimeoutClause = [
      "### Requirement: Webhook Delivery Retry Timeout",
      "The webhook dispatcher SHALL retry transient 503 responses with a 30-second per-attempt timeout.",
      "- **Scenario: Transient 503 recovers within 30s**",
      "  - **WHEN** downstream webhook returns HTTP 503 once and 200 on attempt 2 within 12s",
      "  - **THEN** delivery succeeds without marking the subscription degraded.",
    ].join("\n");

    const fiveItems: ReviewDecisionItem[] = [
      {
        id: "item_1_timeout",
        tier: "yellow",
        sourcePath: "specs/auth/session.md",
        decisionHeadline: "Enforce 30-second webhook retry timeout (AI-assumed default)",
        rationale: "Spec interview did not specify exact timeout; defaulted to 30s matching SLA.",
        tradeOffBullets: ["Prevents indefinite socket hang while tolerating cold starts."],
        verbatimContent: verbatimTimeoutClause,
      },
      {
        id: "item_2_utf8",
        tier: "green",
        sourcePath: "specs/export/csv.md",
        decisionHeadline: "Stream CSV export rows in UTF-8 without BOM by default",
        rationale: "Matches existing API encoding convention.",
        verbatimContent: "### Requirement: UTF-8 Stream\nThe exporter MUST stream UTF-8 bytes.",
      },
      {
        id: "item_3_header",
        tier: "green",
        sourcePath: "specs/export/csv.md",
        decisionHeadline: "Emit ISO-8601 Generated-At metadata comment in line 1",
        rationale: "Requested explicitly in sub-thread turn 2.",
        verbatimContent:
          "### Requirement: Header Timestamp\nCSV exports MUST emit `# Generated-At: <ISO-8601>`.",
      },
      {
        id: "item_4_cursor",
        tier: "green",
        sourcePath: "specs/export/csv.md",
        decisionHeadline: "Fetch database rows in 1,000-row keyset cursor batches",
        rationale: "Caps peak memory below 64 MiB.",
        verbatimContent: "### Requirement: Keyset Batching\nQueries SHALL fetch 1,000 rows per batch.",
      },
      {
        id: "item_5_audit",
        tier: "green",
        sourcePath: "specs/auth/session.md",
        decisionHeadline: "Record export download events in session audit trail",
        rationale: "Standard compliance logging.",
        verbatimContent: "### Requirement: Export Audit\nDownloads MUST append an audit entry.",
      },
    ];

    // --- ROUND 1 ---
    const round1 = buildSinglePageReviewDocBlocks({
      gate: "gate_1",
      taskSlug: "add-csv-export",
      title: "Add Streaming CSV Export & Webhook Timeout",
      revisionRound: 1,
      goalSummary: "Add streaming CSV exports with bounded webhook notification retries.",
      outOfScope: ["XLSX spreadsheet export", "Scheduled email digests"],
      removedOrBreaking: ["Legacy `/v0/csv-sync` endpoint removed"],
      items: fiveItems,
    });

    // Pinned top boundary callout (unfolded)
    const calloutsR1 = round1.blocks.filter((b) => b.block_type === DocxBlockType.Callout);
    expect(calloutsR1).toHaveLength(1);
    const r1Serialized = JSON.stringify(round1.blocks);
    expect(r1Serialized).toContain("XLSX spreadsheet export");
    expect(r1Serialized).toContain("Legacy `/v0/csv-sync` endpoint removed");

    // All 5 L1 headings rendered in 1 single-page Cloud Doc, all visible (`folded: false`) on Round 1
    const l1HeadingsR1 = round1.blocks.filter((b) => b.block_type === DocxBlockType.Heading1);
    expect(l1HeadingsR1).toHaveLength(5);
    expect(
      l1HeadingsR1[0]?.heading1?.elements[0]?.text_run?.content.startsWith("🟡 "),
    ).toBe(true);
    for (const h1 of l1HeadingsR1) {
      expect(h1.heading1?.style?.folded).toBe(false);
    }

    // Risk-asymmetric L2 folding: ONLY the 1 `🟡` item has `folded: false`; all 4 `🟢` items have `folded: true`!
    const l2HeadingsR1 = round1.blocks.filter((b) => b.block_type === DocxBlockType.Heading2);
    expect(l2HeadingsR1).toHaveLength(5);
    expect(l2HeadingsR1.map((h) => h.heading2?.style?.folded)).toEqual([
      false, // item_1_timeout (`🟡`) -> EXPANDED!
      true,  // item_2_utf8 (`🟢`) -> COLLAPSED!
      true,  // item_3_header (`🟢`) -> COLLAPSED!
      true,  // item_4_cursor (`🟢`) -> COLLAPSED!
      true,  // item_5_audit (`🟢`) -> COLLAPSED!
    ]);

    // All 5 L3 verbatim headings default to `folded: true` and preserve 100% verbatim text!
    const l3HeadingsR1 = round1.blocks.filter((b) => b.block_type === DocxBlockType.Heading3);
    expect(l3HeadingsR1).toHaveLength(5);
    expect(l3HeadingsR1.every((h) => h.heading3?.style?.folded === true)).toBe(true);
    const firstCodeBlock = round1.blocks.find((b) => b.block_type === DocxBlockType.Code);
    expect(firstCodeBlock?.code?.elements[0]?.text_run?.content).toBe(verbatimTimeoutClause);

    // --- ROUND 2 (after 1 inline comment revising `item_1_timeout` from 30s to 15s) ---
    const round2Items = fiveItems.map((it) =>
      it.id === "item_1_timeout"
        ? {
            ...it,
            decisionHeadline: "Enforce 15-second webhook retry timeout per Maintainer comment",
            touchedInCurrentRound: true,
          }
        : {
            ...it,
            touchedInCurrentRound: false,
          },
    );

    const round2 = buildSinglePageReviewDocBlocks({
      gate: "gate_1",
      taskSlug: "add-csv-export",
      title: "Add Streaming CSV Export & Webhook Timeout",
      revisionRound: 2,
      goalSummary: "Add streaming CSV exports with bounded webhook notification retries.",
      outOfScope: ["XLSX spreadsheet export", "Scheduled email digests"],
      removedOrBreaking: ["Legacy `/v0/csv-sync` endpoint removed"],
      revisionDeltas: [
        {
          quote: "30-second per-attempt timeout",
          priorFeedback: "Change retry timeout to 15 seconds max.",
          resolutionSummary: "Updated timeout requirement from 30s to 15s.",
          targetFile: "specs/auth/session.md",
          relatedItemId: "item_1_timeout",
        },
      ],
      items: round2Items,
    });

    // Round 2 pins `Revision Delta vs. Last Review` callout at the very top (before boundary callout)
    expect(round2.blocks[0]?.block_type).toBe(DocxBlockType.Callout);
    expect(round2.blocks[0]?.block_id).toContain("callout_rev_delta");
    expect(JSON.stringify(round2.blocks.slice(0, 4))).toContain(
      "Revision Delta vs. Last Review (Round 2)",
    );

    // Round 2 collapses all 4 untouched prior sections (`folded: true`) while keeping revised item expanded!
    const l1HeadingsR2 = round2.blocks.filter((b) => b.block_type === DocxBlockType.Heading1);
    expect(l1HeadingsR2.map((h) => h.heading1?.style?.folded)).toEqual([
      false, // item_1_timeout (revised in Round 2)
      true,  // item_2_utf8 (untouched -> collapsed!)
      true,  // item_3_header (untouched -> collapsed!)
      true,  // item_4_cursor (untouched -> collapsed!)
      true,  // item_5_audit (untouched -> collapsed!)
    ]);
  });

  it("mirrors 1:1 spec/ tree into Cloud Docs, locks active review docs during reading, updates living docs on Gate-2 merge, and moves changes/<slug> into changes/archive/", async () => {
    const mock = createMockDocsAndDriveClient();
    const mirror = new SpecCloudDocsMirror({
      client: mock.client,
      projectId: "order-svc",
      rootFolderToken: "fld_root_order",
    });

    const initialSnapshot = await mirror.syncLivingSpecTree(specDir);
    expect(Object.keys(initialSnapshot.documents).sort()).toEqual([
      "CONSTITUTION",
      "OVERVIEW",
      "specs/auth/session",
      "specs/export/csv",
    ]);

    // Reject path traversal outside `spec/`
    await expect(mirror.syncCanonicalSpecFile(specDir, "../outside.md")).rejects.toThrow(
      /escapes spec root/,
    );
    await expect(mirror.ensureChangeFolder("../escape")).rejects.toThrow(/Unsafe or invalid/);

    // Publish Gate-1 review doc inside `changes/add-csv-export/`
    const gate1Published = await mirror.publishReviewDocForGate({
      changeSlug: "add-csv-export",
      reviewInput: {
        gate: "gate_1",
        taskSlug: "add-csv-export",
        title: "Add CSV Export",
        revisionRound: 1,
        goalSummary: "Add streaming CSV export.",
        outOfScope: [],
        removedOrBreaking: [],
        items: [
          {
            id: "i1",
            tier: "green",
            decisionHeadline: "Stream UTF-8 CSV output",
            rationale: "Standard streaming.",
            verbatimContent: "### Requirement: Stream\nSHALL stream UTF-8.",
          },
        ],
      },
    });
    expect(mirror.isReviewDocLocked(gate1Published.documentId)).toBe(true);

    // Background overwrite while Maintainer is actively reading/commenting MUST fail with ReviewDocLockedError
    await expect(
      mirror.publishReviewDocForGate({
        changeSlug: "add-csv-export",
        reviewInput: {
          gate: "gate_1",
          taskSlug: "add-csv-export",
          title: "Accidental Mid-Read Overwrite",
          revisionRound: 1,
          goalSummary: "Should fail.",
          outOfScope: [],
          removedOrBreaking: [],
          items: [],
        },
      }),
    ).rejects.toBeInstanceOf(ReviewDocLockedError);

    // Simulate Gate-2 merge modifying `CONSTITUTION.md` and `specs/auth/session.md` and archiving `changes/add-csv-export/`
    await fs.writeFile(
      path.join(specDir, "CONSTITUTION.md"),
      "# Constitution\n\n- Strict TypeScript ESM.\n- All exports stream in 1,000-row batches.\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(specDir, "specs", "auth", "session.md"),
      "# Session Capability\n\n### Requirement: Session Expiry\nSessions SHALL expire after 12 hours.\n",
      "utf8",
    );

    const preArchiveChangeFolder = mirror.getSnapshot().changeFolders["add-csv-export"]!;
    const archiveFolderToken = mirror.getSnapshot().archiveFolderToken!;

    const mergeResult = await mirror.syncGate2MergeAndArchive({
      specRootDir: specDir,
      changeSlug: "add-csv-export",
      archivedFolderName: "2026-12-19-add-csv-export",
      modifiedLivingSpecPaths: ["CONSTITUTION.md", "specs/auth/session.md"],
    });

    expect(Object.keys(mergeResult.updatedDocIds).sort()).toEqual([
      "CONSTITUTION",
      "specs/auth/session",
    ]);
    expect(mock.movedFiles).toEqual([
      {
        fileToken: preArchiveChangeFolder,
        type: "folder",
        destinationFolderToken: archiveFolderToken,
      },
    ]);

    const postMergeSnapshot = mirror.getSnapshot();
    expect(postMergeSnapshot.changeFolders["add-csv-export"]).toBeUndefined();
    expect(postMergeSnapshot.archivedChangeFolders["2026-12-19-add-csv-export"]).toBe(
      preArchiveChangeFolder,
    );
    expect(mirror.isReviewDocLocked(gate1Published.documentId)).toBe(false);
  });

  it("validates & uploads Gate-2 test screenshots into L3 Image blocks while blocking path traversal and spoofed magic bytes", async () => {
    const mock = createMockDocsAndDriveClient();

    const realShotPath = path.join(artifactsDir, "export-preview.png");
    await fs.writeFile(realShotPath, VALID_1X1_PNG);

    const spoofedShotPath = path.join(artifactsDir, "spoofed.png");
    await fs.writeFile(spoofedShotPath, Buffer.from("<!DOCTYPE html><script>evil()</script>"));

    const outsideFile = path.join(tempDir, "secret.png");
    await fs.writeFile(outsideFile, VALID_1X1_PNG);

    // Reject path traversal outside `artifactsDir`
    await expect(
      readValidatedScreenshotUpload({
        filePath: "../secret.png",
        allowedRootDir: artifactsDir,
      }),
    ).rejects.toThrow(/escapes allowed sandbox directory/);

    // Reject spoofed file whose magic bytes do not match `.png`
    await expect(
      readValidatedScreenshotUpload({
        filePath: "spoofed.png",
        allowedRootDir: artifactsDir,
      }),
    ).rejects.toThrow(/magic bytes do not match/);

    // Valid PNG uploads with randomized UUID filename and attaches to L3 Image block
    const published = await publishSinglePageReviewDoc({
      client: mock.client,
      folderToken: "fld_change_1",
      screenshotAllowedRootDir: artifactsDir,
      reviewInput: {
        gate: "gate_2",
        taskSlug: "add-csv-export",
        title: "CSV Export Verification Report",
        revisionRound: 1,
        goalSummary: "All 4 CSV export scenarios passed live verification.",
        outOfScope: [],
        removedOrBreaking: [],
        items: [
          {
            id: "ver_1",
            tier: "green",
            decisionHeadline: "Verified 10,000-row UTF-8 CSV export completes under 120ms",
            rationale: "Ran vitest integration suite against temporary dataset.",
            verbatimContent: "PASS tests/export/csv.test.ts (4 tests, 112ms)",
            ioSampleCode: "# Generated-At: 2026-12-19T14:25:32Z\nid,amount\nord_1,42.50",
            screenshots: [
              {
                filePath: "export-preview.png",
                caption: "Rendered CSV table preview from test runner",
              },
            ],
          },
        ],
      },
    });

    expect(mock.uploadedMedia).toHaveLength(1);
    expect(mock.uploadedMedia[0]?.fileName).toMatch(/^screenshot-[0-9a-f-]+\.png$/);
    expect(mock.replacedImages).toHaveLength(1);
    expect(mock.replacedImages[0]?.documentId).toBe(published.documentId);
  });

  it("fetches all unresolved inline selection comments in one batch on [ Request Changes ], maps quotes to canonical Git files, posts replies, and marks is_solved=true", async () => {
    const mock = createMockDocsAndDriveClient();
    const commentsClient = new CloudDocBatchCommentsClient(mock.client);

    const canonicalFiles = [
      {
        relativePath: "proposal.md",
        content: [
          "# Change Proposal: Add CSV Export",
          "",
          "## Out of Scope",
          "- Custom standalone Web frontend, OAuth portal, public HTTPS server.",
        ].join("\n"),
      },
      {
        relativePath: "specs/auth/webhook.md",
        content: [
          "# Webhook Delivery",
          "",
          "### Requirement: Retry Timeout",
          "The retry timeout SHALL default to 30 seconds on transient 503 errors.",
        ].join("\n"),
      },
      {
        relativePath: "specs/export/csv.md",
        content: [
          "# CSV Export",
          "",
          "### Requirement: Header Line",
          "CSV exports MUST emit an ISO-8601 `# Generated-At` header line.",
        ].join("\n"),
      },
    ];

    // Fetch all 3 unresolved inline comments across 2 paginated Drive API responses
    const mapped = await commentsClient.fetchAndMapUnresolvedComments(
      "doc_gate1_token",
      canonicalFiles,
    );

    expect(mock.commentRequests[0]).toMatchObject({
      method: "GET",
      url: "/open-apis/drive/v1/files/doc_gate1_token/comments",
      params: {
        file_type: "docx",
        is_solved: false,
      },
    });

    // Strictly 3 unresolved comments returned (`cmt_already_solved` filtered out)
    expect(mapped).toHaveLength(3);

    expect(mapped[0]?.commentId).toBe("cmt_101");
    expect(mapped[0]?.combinedFeedback).toBe("Change retry timeout to 15 seconds max.");
    expect(mapped[0]?.sourceMatches[0]).toMatchObject({
      relativePath: "specs/auth/webhook.md",
      startLine: 4,
    });

    expect(mapped[1]?.commentId).toBe("cmt_102");
    expect(mapped[1]?.combinedFeedback).toBe(
      "Make the comment prefix configurable.\nAgreed, default to `#`.",
    );
    expect(mapped[1]?.sourceMatches[0]).toMatchObject({
      relativePath: "specs/export/csv.md",
      startLine: 4,
    });

    expect(mapped[2]?.commentId).toBe("cmt_103");
    expect(mapped[2]?.sourceMatches[0]).toMatchObject({
      relativePath: "proposal.md",
      startLine: 4,
    });

    // Batch reply and mark all 3 comments `is_solved = true`
    await commentsClient.resolveCommentBatch(
      "doc_gate1_token",
      mapped.map((c) => ({
        commentId: c.commentId,
        replyText: `Updated ${c.sourceMatches[0]?.relativePath ?? "spec"} in Round 2.`,
        isWhole: c.isWhole,
      })),
    );

    const postReplyRequests = mock.commentRequests.filter(
      (r) => r.method === "POST" && r.url.includes("/replies"),
    );
    expect(postReplyRequests).toHaveLength(3);
    expect(mock.solvedPatches).toEqual([
      { fileToken: "doc_gate1_token", commentId: "cmt_101", isSolved: true },
      { fileToken: "doc_gate1_token", commentId: "cmt_102", isSolved: true },
      { fileToken: "doc_gate1_token", commentId: "cmt_103", isSolved: true },
    ]);
  });

  it("inlines canonical proposal.md (Why, Out of Scope, Global Updates) and delta specs/** clauses verbatim into a single Gate-1 review doc", () => {
    const proposalMd = [
      "# Change Proposal: Harden Export Sessions",
      "",
      "## Why",
      "Tenants require strict CSV export auditability and bounded session lifetimes. Legacy sync endpoints bypass session checks.",
      "",
      "## Out of Scope",
      "- Real-time WebSocket progress streaming to external browsers.",
      "",
      "## Global Updates",
      "### `spec/CONSTITUTION.md`",
      "- All bulk exports MUST enforce cursor pagination.",
    ].join("\n");

    const deltaAuthMd = [
      "# Auth Session Delta",
      "",
      "## MODIFIED Requirements",
      "### Requirement: Export Session TTL",
      "Export download tokens SHALL expire within 15 minutes of issuance.",
      "- **Scenario: Expired download token rejected**",
      "  - **WHEN** a client requests `/exports/:id` 16 minutes after token issuance",
      "  - **THEN** the server responds with HTTP 401.",
      "",
      "## REMOVED Requirements",
      "### Requirement: Legacy Anonymous Export Link",
      "Removed unauthenticated `/v0/csv-public` links.",
    ].join("\n");

    const gate1Input = buildGate1ReviewInputFromChangeFiles({
      taskSlug: "harden-export-sessions",
      revisionRound: 1,
      proposalMarkdown: proposalMd,
      deltaSpecFiles: [{ relativePath: "specs/auth/session.md", content: deltaAuthMd }],
    });

    expect(gate1Input.goalSummary).toBe(
      "Tenants require strict CSV export auditability and bounded session lifetimes.",
    );
    expect(gate1Input.outOfScope).toEqual([
      "Real-time WebSocket progress streaming to external browsers.",
    ]);
    expect(gate1Input.removedOrBreaking).toEqual([
      "Legacy Anonymous Export Link (specs/auth/session.md)",
    ]);
    expect(gate1Input.items).toHaveLength(3); // Global Updates (yellow) + MODIFIED (green) + REMOVED (yellow)

    const built = buildSinglePageReviewDocBlocks(gate1Input);
    const allJson = JSON.stringify(built.blocks);
    expect(allJson).toContain("Export download tokens SHALL expire within 15 minutes of issuance.");
    expect(allJson).toContain("All bulk exports MUST enforce cursor pagination.");
  });
});
