import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  readValidatedScreenshotUpload,
  SpecCloudDocsMirror,
  uploadCardMessageScreenshot,
} from "../../../src/feishu/docs/index.js";
import type { DocxBlockNode, FeishuSdkClient } from "../../../src/feishu/types.js";

const VALID_1X1_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function createMockDocsAndDriveClient() {
  let folderSeq = 0;
  let docSeq = 0;
  let imageSeq = 0;

  const createdFolders: Array<{ token: string; name: string; parentToken: string }> = [];
  const movedFiles: Array<{ fileToken: string; type: string; destinationFolderToken: string }> = [];
  const createdDocs = new Map<string, { title: string; folderToken?: string }>();
  const docDescendants = new Map<string, DocxBlockNode[]>();
  const uploadedCardImages: Array<{ imageKey: string; bytes: number }> = [];

  const client = {
    request: vi.fn(async () => ({ code: 0, data: {} })),
    im: {
      v1: {
        image: {
          create: vi.fn(
            async (payload: { data: { image_type: "message"; image: Buffer } }) => {
              const imageKey = `img_v3_${++imageSeq}`;
              uploadedCardImages.push({
                imageKey,
                bytes: payload.data.image.length,
              });
              return { code: 0, data: { image_key: imageKey } };
            },
          ),
        },
      },
    },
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
        patch: vi.fn(async () => ({ code: 0, data: {} })),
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
    uploadedCardImages,
  };
}

describe("1:1 Spec Cloud Docs Mirror & Validated Card Screenshot Uploads", () => {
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

  it("mirrors 1:1 spec/ tree into Cloud Docs, updates living docs on merge, and moves changes/<slug> into changes/archive/ without per-round Review Docs", async () => {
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

    const preArchiveChangeFolder = await mirror.ensureChangeFolder("add-csv-export");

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
  });

  it("validates & uploads inline card screenshots via im.v1.image.create while blocking path traversal and spoofed magic bytes", async () => {
    const mock = createMockDocsAndDriveClient();

    const realShotPath = path.join(artifactsDir, "export-preview.png");
    await fs.writeFile(realShotPath, VALID_1X1_PNG);

    const spoofedShotPath = path.join(artifactsDir, "spoofed.png");
    await fs.writeFile(spoofedShotPath, Buffer.from("<!DOCTYPE html><script>evil()</script>"));

    const outsideFile = path.join(tempDir, "secret.png");
    await fs.writeFile(outsideFile, VALID_1X1_PNG);

    await expect(
      readValidatedScreenshotUpload({
        filePath: "../secret.png",
        allowedRootDir: artifactsDir,
      }),
    ).rejects.toThrow(/escapes allowed sandbox directory/);

    await expect(
      readValidatedScreenshotUpload({
        filePath: "spoofed.png",
        allowedRootDir: artifactsDir,
      }),
    ).rejects.toThrow(/magic bytes do not match/);

    const imageKey = await uploadCardMessageScreenshot({
      client: mock.client,
      filePath: "export-preview.png",
      allowedRootDirs: [artifactsDir],
    });
    expect(imageKey).toBe("img_v3_1");
    expect(mock.uploadedCardImages).toEqual([
      { imageKey: "img_v3_1", bytes: VALID_1X1_PNG.length },
    ]);
  });
});
