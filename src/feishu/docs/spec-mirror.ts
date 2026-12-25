import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  DocxBlockType,
  type DocxBlockNode,
  type FeishuSdkClient,
} from "../types.js";
import {
  clearExistingDocumentChildren,
  publishSinglePageReviewDoc,
  type BuiltSinglePageReviewDoc,
  type SinglePageReviewDocInput,
} from "./review-renderer.js";

const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export class ReviewDocLockedError extends Error {
  public readonly docToken: string;

  constructor(docToken: string) {
    super(
      `Review Cloud Doc "${docToken}" is locked while awaiting Maintainer inline comments; rewrite only upon [ Request Changes ]`,
    );
    this.name = "ReviewDocLockedError";
    this.docToken = docToken;
  }
}

export function assertSafeMirrorSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || !SAFE_SEGMENT_RE.test(trimmed)) {
    throw new Error(`Unsafe or invalid ${label} segment: "${segment}"`);
  }
  return trimmed;
}

async function resolveSandboxedSpecFile(specRootDir: string, relativeFilePath: string): Promise<string> {
  if (!relativeFilePath || relativeFilePath.includes("\0") || path.isAbsolute(relativeFilePath)) {
    throw new Error(`Invalid relative spec path: "${relativeFilePath}"`);
  }
  const realRoot = await fs.realpath(path.resolve(specRootDir));
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const candidate = path.resolve(realRoot, relativeFilePath);
  if (!candidate.startsWith(rootPrefix)) {
    throw new Error(`Spec path "${relativeFilePath}" escapes spec root directory`);
  }
  const realCandidate = await fs.realpath(candidate);
  if (!realCandidate.startsWith(rootPrefix)) {
    throw new Error(`Spec symlink "${relativeFilePath}" escapes spec root directory`);
  }
  return realCandidate;
}

/**
 * Deterministic canonical Markdown -> Feishu `docx` block converter for living
 * `OVERVIEW`, `CONSTITUTION`, and `specs/<domain>/<capability>` Cloud Docs.
 */
export function convertCanonicalMarkdownToDocxBlocks(markdown: string): {
  rootBlockIds: string[];
  blocks: DocxBlockNode[];
} {
  const lines = markdown.split(/\r?\n/);
  const blocks: DocxBlockNode[] = [];
  const rootBlockIds: string[] = [];
  let seq = 0;
  const nextId = () => `md_blk_${++seq}`;

  let inCodeFence = false;
  let codeLines: string[] = [];

  const pushBlock = (node: DocxBlockNode) => {
    rootBlockIds.push(node.block_id);
    blocks.push(node);
  };

  const flushCodeFence = () => {
    pushBlock({
      block_id: nextId(),
      block_type: DocxBlockType.Code,
      code: {
        elements: [{ text_run: { content: codeLines.join("\n") } }],
        style: { wrap: true },
      },
    });
    codeLines = [];
  };

  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      if (inCodeFence) {
        inCodeFence = false;
        flushCodeFence();
      } else {
        inCodeFence = true;
        codeLines = [];
      }
      continue;
    }

    if (inCodeFence) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = (headingMatch[1] ?? "#").length;
      const content = (headingMatch[2] ?? "").trim();
      const elements = [{ text_run: { content } }];
      if (level === 1) {
        pushBlock({
          block_id: nextId(),
          block_type: DocxBlockType.Heading1,
          heading1: { elements, style: { folded: false } },
        });
      } else if (level === 2) {
        pushBlock({
          block_id: nextId(),
          block_type: DocxBlockType.Heading2,
          heading2: { elements, style: { folded: false } },
        });
      } else if (level === 3) {
        pushBlock({
          block_id: nextId(),
          block_type: DocxBlockType.Heading3,
          heading3: { elements, style: { folded: false } },
        });
      } else {
        pushBlock({
          block_id: nextId(),
          block_type: DocxBlockType.Heading4,
          heading4: { elements, style: { folded: false } },
        });
      }
      continue;
    }

    const bulletMatch = /^[-*]\s+(.+)$/.exec(line.trimStart());
    if (bulletMatch) {
      pushBlock({
        block_id: nextId(),
        block_type: DocxBlockType.Bullet,
        bullet: {
          elements: [{ text_run: { content: (bulletMatch[1] ?? "").trim() } }],
        },
      });
      continue;
    }

    pushBlock({
      block_id: nextId(),
      block_type: DocxBlockType.Text,
      text: {
        elements: [{ text_run: { content: trimmed } }],
      },
    });
  }

  if (inCodeFence && codeLines.length > 0) {
    flushCodeFence();
  }

  return { rootBlockIds, blocks };
}

export interface CloudDocsMirrorSnapshot {
  rootFolderToken: string;
  specsFolderToken?: string;
  changesFolderToken?: string;
  archiveFolderToken?: string;
  /** domain -> folderToken */
  domainFolders: Record<string, string>;
  /** active changeSlug -> folderToken */
  changeFolders: Record<string, string>;
  /** archivedFolderName (e.g. `2026-12-19-add-export`) -> folderToken */
  archivedChangeFolders: Record<string, string>;
  /** logical doc key (`OVERVIEW`, `CONSTITUTION`, `specs/auth/session`, etc.) -> documentId */
  documents: Record<string, string>;
}

export interface SpecCloudDocsMirrorOptions {
  client: FeishuSdkClient;
  projectId: string;
  rootFolderToken?: string;
  initialSnapshot?: Partial<CloudDocsMirrorSnapshot>;
  domainOrigin?: string;
}

/**
 * 1:1 `spec/` Feishu Cloud Docs (`docx`) folder & document tree mirror:
 * - Mirrors `OVERVIEW`, `CONSTITUTION`, `specs/<domain>/<capability>`, and `changes/<change-slug>/`
 * - Protects active review Cloud Docs against background overwrites while Maintainers add comments
 * - Atomically updates living Cloud Docs and moves `changes/<change-slug>/` into `changes/archive/` on Gate-2 merge.
 */
export class SpecCloudDocsMirror {
  private readonly client: FeishuSdkClient;
  private readonly projectId: string;
  private readonly domainOrigin: string;

  private rootFolderToken: string;
  private specsFolderToken?: string;
  private changesFolderToken?: string;
  private archiveFolderToken?: string;
  private readonly domainFolders = new Map<string, string>();
  private readonly changeFolders = new Map<string, string>();
  private readonly archivedChangeFolders = new Map<string, string>();
  private readonly documents = new Map<string, string>();
  private readonly lockedReviewDocs = new Set<string>();

  constructor(options: SpecCloudDocsMirrorOptions) {
    this.client = options.client;
    this.projectId = options.projectId;
    this.domainOrigin = (options.domainOrigin ?? "https://feishu.cn").replace(/\/+$/, "");
    this.rootFolderToken =
      options.rootFolderToken?.trim() ?? options.initialSnapshot?.rootFolderToken?.trim() ?? "";

    if (options.initialSnapshot) {
      this.specsFolderToken = options.initialSnapshot.specsFolderToken;
      this.changesFolderToken = options.initialSnapshot.changesFolderToken;
      this.archiveFolderToken = options.initialSnapshot.archiveFolderToken;
      for (const [k, v] of Object.entries(options.initialSnapshot.domainFolders ?? {})) {
        this.domainFolders.set(k, v);
      }
      for (const [k, v] of Object.entries(options.initialSnapshot.changeFolders ?? {})) {
        this.changeFolders.set(k, v);
      }
      for (const [k, v] of Object.entries(options.initialSnapshot.archivedChangeFolders ?? {})) {
        this.archivedChangeFolders.set(k, v);
      }
      for (const [k, v] of Object.entries(options.initialSnapshot.documents ?? {})) {
        this.documents.set(k, v);
      }
    }
  }

  getDocUrl(documentId: string): string {
    return `${this.domainOrigin}/docx/${encodeURIComponent(documentId)}`;
  }

  getFolderUrl(folderToken: string): string {
    return `${this.domainOrigin}/drive/folder/${encodeURIComponent(folderToken)}`;
  }

  getSnapshot(): CloudDocsMirrorSnapshot {
    return {
      rootFolderToken: this.rootFolderToken,
      ...(this.specsFolderToken ? { specsFolderToken: this.specsFolderToken } : {}),
      ...(this.changesFolderToken ? { changesFolderToken: this.changesFolderToken } : {}),
      ...(this.archiveFolderToken ? { archiveFolderToken: this.archiveFolderToken } : {}),
      domainFolders: Object.fromEntries(this.domainFolders),
      changeFolders: Object.fromEntries(this.changeFolders),
      archivedChangeFolders: Object.fromEntries(this.archivedChangeFolders),
      documents: Object.fromEntries(this.documents),
    };
  }

  isReviewDocLocked(docToken: string): boolean {
    return this.lockedReviewDocs.has(docToken.trim());
  }

  lockReviewDocForCommenting(docToken: string): void {
    const clean = docToken.trim();
    if (clean) {
      this.lockedReviewDocs.add(clean);
    }
  }

  unlockReviewDocForNextRound(docToken: string): void {
    this.lockedReviewDocs.delete(docToken.trim());
  }

  /**
   * Ensure the root Cloud Docs directory structure exists:
   * `<projectRoot>/`, `<projectRoot>/specs/`, `<projectRoot>/changes/`, `<projectRoot>/changes/archive/`.
   */
  async ensureBaseFolders(parentRootToken = ""): Promise<{
    rootFolderToken: string;
    specsFolderToken: string;
    changesFolderToken: string;
    archiveFolderToken: string;
  }> {
    if (!this.rootFolderToken) {
      this.rootFolderToken = await this.createDriveFolder(
        `SpecOvO - ${this.projectId} (spec)`,
        parentRootToken,
      );
    }
    if (!this.specsFolderToken) {
      this.specsFolderToken = await this.createDriveFolder("specs", this.rootFolderToken);
    }
    if (!this.changesFolderToken) {
      this.changesFolderToken = await this.createDriveFolder("changes", this.rootFolderToken);
    }
    if (!this.archiveFolderToken) {
      this.archiveFolderToken = await this.createDriveFolder("archive", this.changesFolderToken);
    }
    return {
      rootFolderToken: this.rootFolderToken,
      specsFolderToken: this.specsFolderToken,
      changesFolderToken: this.changesFolderToken,
      archiveFolderToken: this.archiveFolderToken,
    };
  }

  /**
   * Ensure `changes/<change-slug>/` folder exists inside the project's Cloud Docs tree.
   */
  async ensureChangeFolder(changeSlug: string): Promise<string> {
    const safeSlug = assertSafeMirrorSegment(changeSlug, "changeSlug");
    const existing = this.changeFolders.get(safeSlug);
    if (existing) {
      return existing;
    }
    const { changesFolderToken } = await this.ensureBaseFolders();
    const token = await this.createDriveFolder(safeSlug, changesFolderToken);
    this.changeFolders.set(safeSlug, token);
    return token;
  }

  /**
   * Synchronize the full living Git `spec/` tree (`OVERVIEW.md`, `CONSTITUTION.md`, and `specs/<domain>/<capability>.md`)
   * 1:1 into Feishu Cloud Docs.
   */
  async syncLivingSpecTree(specRootDir: string): Promise<CloudDocsMirrorSnapshot> {
    await this.ensureBaseFolders();

    for (const rootFile of ["OVERVIEW.md", "CONSTITUTION.md"] as const) {
      const candidatePath = path.join(specRootDir, rootFile);
      const exists = await this.fileExists(candidatePath);
      if (exists) {
        await this.syncCanonicalSpecFile(specRootDir, rootFile);
      }
    }

    const specsDir = path.join(specRootDir, "specs");
    if (await this.dirExists(specsDir)) {
      const domains = (await fs.readdir(specsDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();

      for (const domain of domains) {
        assertSafeMirrorSegment(domain, "spec domain");
        const domainPath = path.join(specsDir, domain);
        const files = (await fs.readdir(domainPath, { withFileTypes: true }))
          .filter((f) => f.isFile() && f.name.endsWith(".md"))
          .map((f) => f.name)
          .sort();

        for (const fileName of files) {
          const relPath = path.posix.join("specs", domain, fileName);
          await this.syncCanonicalSpecFile(specRootDir, relPath);
        }
      }
    }

    return this.getSnapshot();
  }

  /**
   * Synchronize a single living canonical spec file (`OVERVIEW.md`, `CONSTITUTION.md`, or `specs/<domain>/<capability>.md`).
   */
  async syncCanonicalSpecFile(specRootDir: string, relativeSpecPath: string): Promise<{
    docKey: string;
    documentId: string;
    url: string;
  }> {
    const { rootFolderToken, specsFolderToken } = await this.ensureBaseFolders();
    const normalizedRel = relativeSpecPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const resolvedFile = await resolveSandboxedSpecFile(specRootDir, normalizedRel);
    const markdown = await fs.readFile(resolvedFile, "utf8");

    let docKey: string;
    let docTitle: string;
    let targetFolderToken: string;

    if (normalizedRel === "OVERVIEW.md" || normalizedRel === "CONSTITUTION.md") {
      docKey = normalizedRel.replace(/\.md$/, "");
      docTitle = docKey;
      targetFolderToken = rootFolderToken;
    } else {
      const parts = normalizedRel.split("/");
      if (parts.length !== 3 || parts[0] !== "specs" || !parts[2]?.endsWith(".md")) {
        throw new Error(
          `Unsupported living spec path "${relativeSpecPath}"; expected OVERVIEW.md, CONSTITUTION.md, or specs/<domain>/<capability>.md`,
        );
      }
      const domain = assertSafeMirrorSegment(parts[1] ?? "", "spec domain");
      const capability = assertSafeMirrorSegment(
        (parts[2] ?? "").replace(/\.md$/, ""),
        "spec capability",
      );
      let domainFolderToken = this.domainFolders.get(domain);
      if (!domainFolderToken) {
        domainFolderToken = await this.createDriveFolder(domain, specsFolderToken);
        this.domainFolders.set(domain, domainFolderToken);
      }
      docKey = `specs/${domain}/${capability}`;
      docTitle = capability;
      targetFolderToken = domainFolderToken;
    }

    const existingDocId = this.documents.get(docKey);
    if (existingDocId && this.lockedReviewDocs.has(existingDocId)) {
      throw new ReviewDocLockedError(existingDocId);
    }

    const documentId = await this.upsertMarkdownDoc({
      existingDocId,
      folderToken: targetFolderToken,
      title: docTitle,
      markdown,
    });
    this.documents.set(docKey, documentId);

    return {
      docKey,
      documentId,
      url: this.getDocUrl(documentId),
    };
  }

  /**
   * Publish a Gate-1 or Gate-2 single-page review Cloud Doc inside `changes/<change-slug>/`
   * and immediately lock it against accidental rewrites while Maintainers add inline comments.
   */
  async publishReviewDocForGate(params: {
    changeSlug: string;
    reviewInput: SinglePageReviewDocInput;
    screenshotAllowedRootDir?: string;
    screenshotAllowedRootDirs?: readonly string[];
    allowUnlockForNextRound?: boolean;
  }): Promise<{
    documentId: string;
    url: string;
    changeFolderToken: string;
    built: BuiltSinglePageReviewDoc;
  }> {
    const safeSlug = assertSafeMirrorSegment(params.changeSlug, "changeSlug");
    const changeFolderToken = await this.ensureChangeFolder(safeSlug);
    const docKey = `changes/${safeSlug}/${params.reviewInput.gate}`;
    const existingDocToken = this.documents.get(docKey);

    if (existingDocToken && this.lockedReviewDocs.has(existingDocToken)) {
      if (!params.allowUnlockForNextRound) {
        throw new ReviewDocLockedError(existingDocToken);
      }
      this.unlockReviewDocForNextRound(existingDocToken);
    }

    const published = await publishSinglePageReviewDoc({
      client: this.client,
      folderToken: changeFolderToken,
      ...(existingDocToken ? { existingDocToken } : {}),
      reviewInput: params.reviewInput,
      ...(params.screenshotAllowedRootDir
        ? { screenshotAllowedRootDir: params.screenshotAllowedRootDir }
        : {}),
      ...(params.screenshotAllowedRootDirs
        ? { screenshotAllowedRootDirs: params.screenshotAllowedRootDirs }
        : {}),
    });

    this.documents.set(docKey, published.documentId);
    // Keep the published review doc stable while Maintainers read and highlight passages.
    this.lockReviewDocForCommenting(published.documentId);

    return {
      documentId: published.documentId,
      url: this.getDocUrl(published.documentId),
      changeFolderToken,
      built: published.built,
    };
  }

  /**
   * Atomically update modified living Cloud Docs (`OVERVIEW`, `CONSTITUTION`, `specs/<domain>/<capability>`)
   * and move `changes/<change-slug>/` into `changes/archive/` upon Gate-2 merge.
   */
  async syncGate2MergeAndArchive(params: {
    specRootDir: string;
    changeSlug: string;
    archivedFolderName?: string;
    modifiedLivingSpecPaths: readonly string[];
  }): Promise<{
    updatedDocIds: Record<string, string>;
    archivedFolderToken?: string;
    archiveTargetName: string;
  }> {
    const safeSlug = assertSafeMirrorSegment(params.changeSlug, "changeSlug");
    const archiveTargetName = params.archivedFolderName
      ? assertSafeMirrorSegment(params.archivedFolderName, "archivedFolderName")
      : safeSlug;

    const { archiveFolderToken } = await this.ensureBaseFolders();

    const updatedDocIds: Record<string, string> = {};
    for (const relPath of params.modifiedLivingSpecPaths) {
      const synced = await this.syncCanonicalSpecFile(params.specRootDir, relPath);
      updatedDocIds[synced.docKey] = synced.documentId;
    }

    // Release any active review-doc locks for this merged change.
    for (const gateKey of [`changes/${safeSlug}/gate_1`, `changes/${safeSlug}/gate_2`]) {
      const docId = this.documents.get(gateKey);
      if (docId) {
        this.unlockReviewDocForNextRound(docId);
      }
    }

    const activeChangeFolderToken = this.changeFolders.get(safeSlug);
    if (activeChangeFolderToken) {
      const moveRes = await this.client.drive.file.move({
        path: { file_token: activeChangeFolderToken },
        data: {
          type: "folder",
          folder_token: archiveFolderToken,
        },
      });
      if (moveRes.code !== undefined && moveRes.code !== 0) {
        throw new Error(
          `Failed to move Cloud Docs folder "changes/${safeSlug}" to "changes/archive": ${moveRes.msg ?? String(moveRes.code)}`,
        );
      }

      this.changeFolders.delete(safeSlug);
      this.archivedChangeFolders.set(archiveTargetName, activeChangeFolderToken);

      for (const gateSuffix of ["gate_1", "gate_2"] as const) {
        const oldKey = `changes/${safeSlug}/${gateSuffix}`;
        const docId = this.documents.get(oldKey);
        if (docId) {
          this.documents.delete(oldKey);
          this.documents.set(`changes/archive/${archiveTargetName}/${gateSuffix}`, docId);
        }
      }
    }

    return {
      updatedDocIds,
      ...(activeChangeFolderToken ? { archivedFolderToken: activeChangeFolderToken } : {}),
      archiveTargetName,
    };
  }

  private async createDriveFolder(name: string, parentFolderToken: string): Promise<string> {
    const res = await this.client.drive.file.createFolder({
      data: {
        name,
        folder_token: parentFolderToken,
      },
    });
    if (res.code !== undefined && res.code !== 0) {
      throw new Error(`Failed to create Drive folder "${name}": ${res.msg ?? String(res.code)}`);
    }
    const token = res.data?.token;
    if (!token) {
      throw new Error(`Feishu drive.file.createFolder("${name}") returned no folder token`);
    }
    return token;
  }

  private async upsertMarkdownDoc(params: {
    existingDocId?: string;
    folderToken: string;
    title: string;
    markdown: string;
  }): Promise<string> {
    let documentId = params.existingDocId?.trim() ?? "";
    if (!documentId) {
      const createRes = await this.client.docx.document.create({
        data: {
          title: params.title,
          folder_token: params.folderToken,
        },
      });
      if (createRes.code !== undefined && createRes.code !== 0) {
        throw new Error(
          `Failed to create Cloud Doc "${params.title}": ${createRes.msg ?? String(createRes.code)}`,
        );
      }
      documentId = createRes.data?.document?.document_id ?? "";
      if (!documentId) {
        throw new Error(`docx.document.create("${params.title}") returned no document_id`);
      }
    } else {
      await clearExistingDocumentChildren(this.client, documentId);
    }

    const converted = convertCanonicalMarkdownToDocxBlocks(params.markdown);
    if (converted.blocks.length > 0) {
      const descendants = converted.blocks.map((b) => ({
        ...b,
        parent_id: b.parent_id ?? documentId,
      }));
      const insertRes = await this.client.docx.documentBlockDescendant.create({
        path: {
          document_id: documentId,
          block_id: documentId,
        },
        data: {
          children_id: converted.rootBlockIds,
          descendants: descendants as unknown as NonNullable<
            NonNullable<
              Parameters<FeishuSdkClient["docx"]["documentBlockDescendant"]["create"]>[0]
            >["data"]
          >["descendants"],
          index: 0,
        },
      });
      if (insertRes.code !== undefined && insertRes.code !== 0) {
        throw new Error(
          `Failed to write blocks to Cloud Doc "${params.title}": ${insertRes.msg ?? String(insertRes.code)}`,
        );
      }
    }

    return documentId;
  }

  private async fileExists(p: string): Promise<boolean> {
    try {
      const st = await fs.stat(p);
      return st.isFile();
    } catch {
      return false;
    }
  }

  private async dirExists(p: string): Promise<boolean> {
    try {
      const st = await fs.stat(p);
      return st.isDirectory();
    } catch {
      return false;
    }
  }
}
