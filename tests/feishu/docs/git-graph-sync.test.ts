import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectProjectGitGraphSnapshot,
  parseTasksMarkdownChecklist,
  runGit,
} from "../../../src/execution/index.js";
import {
  buildGitGraphAddonRecord,
  buildProjectBoardDocBlocks,
  computeGitGraphSnapshotContentHash,
  GIT_GRAPH_DATA_MARKER,
  GIT_GRAPH_MAX_DATA_CHARS,
  parseGitGraphDataBlockContent,
  ProjectBoardDocSynchronizer,
  serializeGitGraphDataBlockContent,
  validateGitGraphSnapshot,
  type GitGraphSnapshot,
} from "../../../src/feishu/docs/index.js";
import {
  DocxBlockType,
  type DocxBlockNode,
  type FeishuSdkClient,
} from "../../../src/feishu/types.js";
import {
  createDefaultGlobalConfig,
  emitJsonSchemasSync,
  FeishuConfigSchema,
  ProjectConfigSchema,
  SchemaValidationError,
  SpecovoStore,
  validateWithSchema,
  type WorkflowState,
} from "../../../src/storage/index.js";
import { ProjectGitGraphWatcher } from "../../../src/workflow/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `specovo-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeWorkflow(
  project: string,
  overrides: Partial<WorkflowState> & { slug: string },
): WorkflowState {
  const now = overrides.updatedAt ?? "2026-12-26T12:00:00.000Z";
  return {
    project,
    threadId: `omt_${overrides.slug}`,
    requesterId: "ou_member_1",
    requesterName: "Dev Alice",
    stage: "coding",
    revisionRound: 1,
    flaggedDecisions: [],
    checkedDecisions: [],
    approvalState: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createSeededGitProject(options?: {
  readonly projectName?: string;
  readonly addonComponentTypeId?: string;
}) {
  const root = makeTempDir("git-graph");
  const homeDir = path.join(root, "specovo-home");
  const repoDir = path.join(root, "demo-repo");
  const projectName = options?.projectName ?? "demo-app";
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new SpecovoStore({
    homeDir,
    env: { ...process.env, FEISHU_APP_SECRET: "git-graph-secret" },
  });
  store.initializeSync(createDefaultGlobalConfig(), {
    appId: "cli_git_graph_test",
    appSecretEnvVar: "FEISHU_APP_SECRET",
    domain: "feishu",
    ...(options?.addonComponentTypeId
      ? { gitGraphAddonComponentTypeId: options.addonComponentTypeId }
      : {}),
    globalAdmins: ["ou_admin"],
  });
  store.writeProjectConfig({
    name: projectName,
    repoPath: repoDir,
    chatId: "oc_demo_git",
    maintainers: ["ou_maint_a"],
    members: ["ou_member_1"],
    initialized: true,
    cloudDocsRootToken: "fld_demo_git",
  });

  // Write a commented per-project config.jsonc to assert machine updates never touch it.
  const projectConfigOverridePath = store.paths.projectOverrideConfigPath(projectName);
  fs.writeFileSync(
    projectConfigOverridePath,
    "// Team custom project override comment\n{\n  \"workflow\": { \"idleTimeoutMinutes\": 45 }\n}\n",
    { mode: 0o600 },
  );

  return { root, homeDir, repoDir, projectName, store, projectConfigOverridePath };
}

/**
 * Stateful Feishu Docx mock that simulates real server block IDs (`blk_srv_<n>`),
 * ordered root `children`, range-based `batchDelete`, indexed `descendant.create`,
 * `documentBlock.list`, and `documentBlock.patch` (`update_text_elements`).
 */
function createStatefulDocxMockClient() {
  let docSeq = 0;
  let blockSeq = 0;

  interface DocState {
    title: string;
    rootChildren: string[];
    blocks: Map<string, DocxBlockNode>;
  }

  const docs = new Map<string, DocState>();
  const deletedBlockIds: string[] = [];
  const batchDeleteCalls: Array<{
    documentId: string;
    startIndex: number;
    endIndex: number;
    deletedIds: string[];
  }> = [];
  const descendantCreateCalls: Array<{
    documentId: string;
    index: number;
    rootIds: string[];
  }> = [];
  const patchCalls: Array<{
    documentId: string;
    blockId: string;
    content: string;
  }> = [];
  const chatTabs: Array<{
    tab_id: string;
    tab_name: string;
    tab_type: string;
    tab_content?: { doc?: string };
  }> = [];

  const getAllDocApiCallCount = () =>
    batchDeleteCalls.length + descendantCreateCalls.length + patchCalls.length;

  const client = {
    request: vi.fn(async (req: { method: string; url: string; data?: Record<string, unknown> }) => {
      if (req.url.endsWith("/list_tabs")) {
        return { code: 0, data: { chat_tabs: chatTabs } };
      }
      if (req.url.endsWith("/chat_tabs")) {
        const incoming = (req.data?.chat_tabs ?? []) as Array<{
          tab_name: string;
          tab_type: string;
          tab_content?: { doc?: string };
        }>;
        const created = incoming.map((t, i) => ({
          tab_id: `tab_${chatTabs.length + i + 1}`,
          ...t,
        }));
        chatTabs.push(...created);
        return { code: 0, data: { chat_tabs: created } };
      }
      return { code: 0, data: {} };
    }),
    docx: {
      document: {
        create: vi.fn(async (payload: { data: { title: string } }) => {
          const docId = `doc_board_${++docSeq}`;
          docs.set(docId, {
            title: payload.data.title,
            rootChildren: [],
            blocks: new Map(),
          });
          return { code: 0, data: { document: { document_id: docId } } };
        }),
      },
      documentBlock: {
        get: vi.fn(async (payload: { path: { document_id: string; block_id: string } }) => {
          const doc = docs.get(payload.path.document_id);
          if (!doc) {
            return { code: 1770002, msg: "document not found" };
          }
          if (payload.path.block_id === payload.path.document_id) {
            return {
              code: 0,
              data: {
                block: {
                  block_id: payload.path.document_id,
                  block_type: DocxBlockType.Page,
                  children: [...doc.rootChildren],
                },
              },
            };
          }
          const block = doc.blocks.get(payload.path.block_id);
          if (!block) {
            return { code: 1770002, msg: "block not found" };
          }
          return { code: 0, data: { block } };
        }),
        list: vi.fn(async (payload: { path: { document_id: string } }) => {
          const doc = docs.get(payload.path.document_id);
          if (!doc) {
            return { code: 1770002, msg: "document not found" };
          }
          return {
            code: 0,
            data: {
              items: Array.from(doc.blocks.values()),
              has_more: false,
            },
          };
        }),
        patch: vi.fn(
          async (payload: {
            path: { document_id: string; block_id: string };
            data: { update_text_elements?: { elements?: Array<{ text_run?: { content?: string } }> } };
          }) => {
            const doc = docs.get(payload.path.document_id);
            const block = doc?.blocks.get(payload.path.block_id);
            if (!doc || !block) {
              return { code: 1770002, msg: `block "${payload.path.block_id}" not found` };
            }
            const content =
              payload.data.update_text_elements?.elements
                ?.map((e) => e.text_run?.content ?? "")
                .join("") ?? "";
            patchCalls.push({
              documentId: payload.path.document_id,
              blockId: payload.path.block_id,
              content,
            });
            if (block.code) {
              block.code = {
                ...block.code,
                elements: [{ text_run: { content } }],
              };
            } else if (block.text) {
              block.text = {
                ...block.text,
                elements: [{ text_run: { content } }],
              };
            }
            return { code: 0, data: { block } };
          },
        ),
      },
      documentBlockChildren: {
        batchDelete: vi.fn(
          async (payload: {
            path: { document_id: string; block_id: string };
            data: { start_index: number; end_index: number };
          }) => {
            const doc = docs.get(payload.path.document_id);
            if (!doc) {
              return { code: 1770002, msg: "document not found" };
            }
            const removed = doc.rootChildren.splice(
              payload.data.start_index,
              payload.data.end_index - payload.data.start_index,
            );
            for (const id of removed) {
              deletedBlockIds.push(id);
              const node = doc.blocks.get(id);
              for (const childId of node?.children ?? []) {
                doc.blocks.delete(childId);
              }
              doc.blocks.delete(id);
            }
            batchDeleteCalls.push({
              documentId: payload.path.document_id,
              startIndex: payload.data.start_index,
              endIndex: payload.data.end_index,
              deletedIds: removed,
            });
            return { code: 0, data: {} };
          },
        ),
      },
      documentBlockDescendant: {
        create: vi.fn(
          async (payload: {
            path: { document_id: string; block_id: string };
            data: {
              children_id: string[];
              descendants: DocxBlockNode[];
              index?: number;
            };
          }) => {
            const doc = docs.get(payload.path.document_id);
            if (!doc) {
              return { code: 1770002, msg: "document not found" };
            }
            const relations: Array<{ temporary_block_id: string; block_id: string }> = [];
            const idMap = new Map<string, string>();
            for (const node of payload.data.descendants) {
              const realId = `blk_srv_${++blockSeq}`;
              idMap.set(node.block_id, realId);
              relations.push({ temporary_block_id: node.block_id, block_id: realId });
            }
            for (const node of payload.data.descendants) {
              const realId = idMap.get(node.block_id)!;
              const remapped: DocxBlockNode = {
                ...node,
                block_id: realId,
                parent_id:
                  node.parent_id && idMap.has(node.parent_id)
                    ? idMap.get(node.parent_id)!
                    : payload.path.document_id,
                ...(node.children
                  ? { children: node.children.map((c) => idMap.get(c) ?? c) }
                  : {}),
              };
              doc.blocks.set(realId, remapped);
            }
            const realRootIds = payload.data.children_id.map((c) => idMap.get(c) ?? c);
            const insertIdx = payload.data.index ?? 0;
            doc.rootChildren.splice(insertIdx, 0, ...realRootIds);
            descendantCreateCalls.push({
              documentId: payload.path.document_id,
              index: insertIdx,
              rootIds: realRootIds,
            });
            return {
              code: 0,
              data: { block_id_relations: relations },
            };
          },
        ),
      },
    },
  } as unknown as FeishuSdkClient;

  return {
    client,
    docs,
    deletedBlockIds,
    batchDeleteCalls,
    descendantCreateCalls,
    patchCalls,
    getAllDocApiCallCount,
    manuallyDeleteBlock(docId: string, blockId: string) {
      const doc = docs.get(docId);
      if (!doc) return;
      doc.rootChildren = doc.rootChildren.filter((id) => id !== blockId);
      doc.blocks.delete(blockId);
    },
  };
}

describe("Git Graph Schemas, Collector, Zero-Flicker Docx Sync & Event-Driven Watcher", () => {
  it("validates gitGraphAddonComponentTypeId, ProjectConfig board anchor fields, emitted JSON schemas, and deterministic contentHash", () => {
    const validFeishu = validateWithSchema(
      FeishuConfigSchema,
      {
        appId: "cli_123",
        gitGraphAddonComponentTypeId: "blk_6789abcdef012345",
        globalAdmins: ["ou_admin"],
      },
      "FeishuConfig",
    );
    expect(validFeishu.gitGraphAddonComponentTypeId).toBe("blk_6789abcdef012345");

    for (const badId of ["", "invalid-id", "blk_", "blk_bad-dash", "addon_123"]) {
      expect(() =>
        validateWithSchema(
          FeishuConfigSchema,
          {
            appId: "cli_123",
            gitGraphAddonComponentTypeId: badId,
            globalAdmins: ["ou_admin"],
          },
          "FeishuConfig",
        ),
      ).toThrowError(SchemaValidationError);
    }

    const validProject = validateWithSchema(
      ProjectConfigSchema,
      {
        name: "api",
        repoPath: "/srv/repos/api",
        chatId: "oc_api",
        maintainers: ["ou_m1"],
        members: ["ou_u1"],
        initialized: true,
        boardDocToken: "doc_1",
        boardChatTabId: "tab_1",
        boardAddonBlockId: "blk_addon_1",
        boardDataBlockId: "blk_data_1",
        boardDataHash: "a".repeat(64),
      },
      "ProjectConfig",
    );
    expect(validProject.boardAddonBlockId).toBe("blk_addon_1");
    expect(validProject.boardDataBlockId).toBe("blk_data_1");
    expect(validProject.boardDataHash).toBe("a".repeat(64));

    const { store } = createSeededGitProject();
    const emitted = emitJsonSchemasSync(store.paths);
    const feishuSchema = JSON.parse(fs.readFileSync(emitted.feishuSchemaPath, "utf8")) as {
      properties: Record<string, { pattern?: string }>;
    };
    const projectSchema = JSON.parse(fs.readFileSync(emitted.projectSchemaPath, "utf8")) as {
      properties: Record<string, unknown>;
    };
    expect(feishuSchema.properties.gitGraphAddonComponentTypeId?.pattern).toBe(
      "^blk_[A-Za-z0-9_]+$",
    );
    expect(projectSchema.properties.boardAddonBlockId).toBeDefined();
    expect(projectSchema.properties.boardDataBlockId).toBeDefined();
    expect(projectSchema.properties.boardDataHash).toBeDefined();

    // Deterministic contentHash ignores syncedAt and object key order
    const baseSnapshot: GitGraphSnapshot = {
      version: 1,
      project: "api",
      defaultBranch: "main",
      emptyRepo: true,
      truncatedHistory: false,
      syncedAt: "2026-12-26T10:00:00.000Z",
      contentHash: "0".repeat(64),
      branches: [],
      tags: [],
      commits: [],
      workflows: [],
    };
    const h1 = computeGitGraphSnapshotContentHash(baseSnapshot);
    const h2 = computeGitGraphSnapshotContentHash({
      ...baseSnapshot,
      syncedAt: "2026-12-26T23:59:59.000Z",
      contentHash: "f".repeat(64),
    });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);

    const validatedSnap = validateGitGraphSnapshot({ ...baseSnapshot, contentHash: h1 });
    const serialized = serializeGitGraphDataBlockContent(validatedSnap);
    expect(serialized.startsWith(`${GIT_GRAPH_DATA_MARKER}\n`)).toBe(true);
    expect(parseGitGraphDataBlockContent(serialized)).toEqual(validatedSnap);
    expect(parseGitGraphDataBlockContent("not-a-marker")).toBeUndefined();

    const fullRec = JSON.parse(buildGitGraphAddonRecord(validatedSnap, 60_000)) as {
      snapshot?: GitGraphSnapshot;
    };
    expect(fullRec.snapshot?.project).toBe("api");
    const compactRec = JSON.parse(buildGitGraphAddonRecord(validatedSnap, 120)) as {
      snapshot?: GitGraphSnapshot;
      contentHash: string;
    };
    expect(compactRec.snapshot).toBeUndefined();
    expect(compactRec.contentHash).toBe(h1);

    // tasks.md checklist parsing
    const parsedChecklist = parseTasksMarkdownChecklist(
      [
        "# Tasks",
        "- [x] 1.1 Add schemas",
        "- [ ] 1.2 Implement collector",
        "* [X] Extra item without number",
      ].join("\n"),
    );
    expect(parsedChecklist).toEqual([
      { id: "1.1", text: "1.1 Add schemas", done: true },
      { id: "1.2", text: "1.2 Implement collector", done: false },
      { id: "t3", text: "Extra item without number", done: true },
    ]);
  });

  it("handles unborn empty Git repositories gracefully with emptyRepo: true", async () => {
    const { repoDir, projectName, store } = createSeededGitProject({
      projectName: "greenfield",
      addonComponentTypeId: "blk_gitgraph01",
    });
    await runGit(repoDir, ["init", "-b", "main"]);

    const snapshot = await collectProjectGitGraphSnapshot({
      store,
      projectId: projectName,
      nowIso: () => "2026-12-26T12:00:00.000Z",
    });

    expect(snapshot.emptyRepo).toBe(true);
    expect(snapshot.defaultBranch).toBe("main");
    expect(snapshot.branches).toEqual([]);
    expect(snapshot.tags).toEqual([]);
    expect(snapshot.commits).toEqual([]);
    expect(snapshot.truncatedHistory).toBe(false);
    expect(snapshot.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("collects multi-branch topology, --no-ff & fast-forward workflow spans, active worktree tasks/dirty/conflicts/overlaps, zero host paths, and <= 85,000 char bounding", async () => {
    const { root, repoDir, projectName, store } = createSeededGitProject({
      projectName: "demo",
      addonComponentTypeId: "blk_gitgraph01",
    });

    // Create a bare remote to test `origin/main` + ahead/behind upstream tracking
    const remoteDir = path.join(root, "origin.git");
    fs.mkdirSync(remoteDir, { recursive: true });
    await runGit(remoteDir, ["init", "--bare"]);

    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["remote", "add", "origin", remoteDir]);

    // Base commit on main
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "header.ts"), "export const title = 'v1';\n");
    fs.writeFileSync(path.join(repoDir, "src", "shared.ts"), "export const shared = 1;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", `Initial commit from ${repoDir}`]);
    await runGit(repoDir, ["push", "-u", "origin", "main"]);
    await runGit(repoDir, ["tag", "-a", "v0.1.0", "-m", "Release 0.1.0"]);

    // Create `dev` branch
    await runGit(repoDir, ["checkout", "-b", "dev"]);
    fs.writeFileSync(path.join(repoDir, "src", "dev.ts"), "export const dev = true;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "Add dev scaffold"]);

    // Switch back to main and create a --no-ff merged workflow (`init-auth`, 2 commits + merge commit)
    await runGit(repoDir, ["checkout", "main"]);
    const noFfBaseSha = (await runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    await runGit(repoDir, ["checkout", "-b", "specovo/init-auth"]);
    fs.writeFileSync(path.join(repoDir, "src", "auth.ts"), "export const auth = 1;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "feat(auth): add token verifier"]);
    fs.writeFileSync(path.join(repoDir, "src", "auth.ts"), "export const auth = 2;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "test(auth): cover edge cases"]);
    await runGit(repoDir, ["checkout", "main"]);
    await runGit(repoDir, ["merge", "--no-ff", "specovo/init-auth", "-m", "Merge init-auth"]);
    const noFfMergeSha = (await runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    await runGit(repoDir, ["branch", "-d", "specovo/init-auth"]);

    // Fast-forward merged workflow (`ff-polish`, 2 linear commits)
    const ffBaseSha = (await runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    await runGit(repoDir, ["checkout", "-b", "specovo/ff-polish"]);
    fs.writeFileSync(path.join(repoDir, "src", "polish.ts"), "export const p = 1;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "chore: polish step 1"]);
    fs.writeFileSync(path.join(repoDir, "src", "polish.ts"), "export const p = 2;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "chore: polish step 2"]);
    await runGit(repoDir, ["checkout", "main"]);
    await runGit(repoDir, ["merge", "--ff-only", "specovo/ff-polish"]);
    const ffCommitSha = (await runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    await runGit(repoDir, ["branch", "-d", "specovo/ff-polish"]);

    // Fork two active worktrees from current main
    const activeBaseSha = (await runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    const wtSearch = store.paths.worktreeDir(projectName, "feat-search");
    const wtHeader = store.paths.worktreeDir(projectName, "fix-header");
    fs.mkdirSync(path.dirname(wtSearch), { recursive: true });
    await runGit(repoDir, ["worktree", "add", "-b", "specovo/feat-search", wtSearch, "main"]);
    await runGit(repoDir, ["worktree", "add", "-b", "specovo/fix-header", wtHeader, "main"]);

    // Advance `main` modifying `src/header.ts` so `fix-header` will conflict while `feat-search` remains clean!
    fs.writeFileSync(path.join(repoDir, "src", "header.ts"), "export const title = 'main-v2';\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "hotfix: update header on main"]);

    // Work in `feat-search`: clean change + shared file overlap + tasks.md + dirty file
    fs.writeFileSync(path.join(wtSearch, "src", "search.ts"), "export const search = true;\n");
    fs.writeFileSync(path.join(wtSearch, "src", "shared.ts"), "export const shared = 2;\n");
    fs.mkdirSync(path.join(wtSearch, "spec", "changes", "feat-search"), { recursive: true });
    fs.writeFileSync(
      path.join(wtSearch, "spec", "changes", "feat-search", "tasks.md"),
      [
        "# Tasks",
        `- [x] 1.1 Build index (avoid leaking ${store.homeDir})`,
        "- [x] 1.2 Add query parser",
        "- [ ] 1.3 Wire UI",
        "- [ ] 1.4 Add docs",
      ].join("\n"),
    );
    await runGit(wtSearch, ["add", "."]);
    await runGit(wtSearch, ["commit", "-m", "feat(search): initial search engine"]);
    // Leave an uncommitted dirty file in `feat-search`
    fs.writeFileSync(path.join(wtSearch, "src", "draft.ts"), "export const draft = 1;\n");

    // Work in `fix-header`: conflicting edit on `src/header.ts` + overlapping edit on `src/shared.ts`
    fs.writeFileSync(path.join(wtHeader, "src", "header.ts"), "export const title = 'fix-v2';\n");
    fs.writeFileSync(path.join(wtHeader, "src", "shared.ts"), "export const shared = 3;\n");
    await runGit(wtHeader, ["add", "."]);
    await runGit(wtHeader, ["commit", "-m", "fix(header): redesign title"]);

    // Fork a third active worktree AFTER main's hotfix so it is strictly fast-forwardable (`behindCount: 0`, `aheadCount: 1`)
    const wtFf = store.paths.worktreeDir(projectName, "feat-ff");
    await runGit(repoDir, ["worktree", "add", "-b", "specovo/feat-ff", wtFf, "main"]);
    fs.writeFileSync(path.join(wtFf, "src", "ff.ts"), "export const ff = true;\n");
    await runGit(wtFf, ["add", "."]);
    await runGit(wtFf, ["commit", "-m", "feat(ff): fast-forward ready change"]);

    // Persist WorkflowState records
    store.writeWorkflowState(
      makeWorkflow(projectName, {
        slug: "init-auth",
        title: "Init Auth",
        stage: "merged",
        codeBaseRef: "main",
        codeBaseSha: noFfBaseSha,
        codeTargetBranch: "main",
        codeCommitSha: noFfMergeSha,
        updatedAt: "2026-12-26T10:00:00.000Z",
      }),
    );
    store.writeWorkflowState(
      makeWorkflow(projectName, {
        slug: "ff-polish",
        title: "Fast-Forward Polish",
        stage: "merged",
        codeBaseRef: "main",
        codeBaseSha: ffBaseSha,
        codeTargetBranch: "main",
        codeCommitSha: ffCommitSha,
        updatedAt: "2026-12-26T10:30:00.000Z",
      }),
    );
    store.writeWorkflowState(
      makeWorkflow(projectName, {
        slug: "feat-search",
        title: "Add Search",
        stage: "coding",
        branch: "specovo/feat-search",
        codeBaseRef: "main",
        codeBaseSha: activeBaseSha,
        codeTargetBranch: "main",
        planDocToken: "doxcn_search_plan",
        coder: { harness: "claude", model: "claude-sonnet-4-6" },
        updatedAt: "2026-12-26T11:00:00.000Z",
      }),
    );
    store.writeWorkflowState(
      makeWorkflow(projectName, {
        slug: "fix-header",
        title: "Fix Header",
        stage: "outcome_review",
        riskTier: "yellow",
        branch: "specovo/fix-header",
        codeBaseRef: "main",
        codeBaseSha: activeBaseSha,
        codeTargetBranch: "main",
        acceptanceDocToken: "doxcn_header_acc",
        updatedAt: "2026-12-26T11:30:00.000Z",
      }),
    );
    store.writeWorkflowState(
      makeWorkflow(projectName, {
        slug: "feat-ff",
        title: "Fast-Forward Ready",
        stage: "coding",
        branch: "specovo/feat-ff",
        codeBaseRef: "main",
        codeTargetBranch: "main",
        updatedAt: "2026-12-26T11:45:00.000Z",
      }),
    );

    const snapshot = await collectProjectGitGraphSnapshot({
      store,
      projectId: projectName,
      nowIso: () => "2026-12-26T12:00:00.000Z",
    });

    // Branches & upstream tracking & divergence from default branch & tags
    const mainBr = snapshot.branches.find((b) => b.name === "main");
    expect(mainBr).toMatchObject({
      kind: "local",
      isDefault: true,
      isCurrentHead: true,
      upstream: "origin/main",
      behindUpstream: 0,
    });
    expect(mainBr?.aheadOfDefault).toBeUndefined();
    expect(mainBr?.behindDefault).toBeUndefined();
    expect((mainBr?.aheadOfUpstream ?? 0) >= 4).toBe(true);

    const devBr = snapshot.branches.find((b) => b.name === "dev");
    expect(devBr).toMatchObject({
      kind: "local",
      isDefault: false,
      aheadOfDefault: 1,
      behindDefault: 6,
    });

    const originMainBr = snapshot.branches.find((b) => b.name === "origin/main");
    expect(originMainBr).toMatchObject({
      kind: "remote",
      isDefault: false,
      aheadOfDefault: 0,
      behindDefault: 6,
    });

    const featFfBr = snapshot.branches.find((b) => b.name === "specovo/feat-ff");
    expect(featFfBr).toMatchObject({
      kind: "workflow",
      workflowSlug: "feat-ff",
      aheadOfDefault: 1,
      behindDefault: 0,
    });
    expect(snapshot.branches.some((b) => b.name === "origin/HEAD")).toBe(false);
    expect(
      snapshot.branches.some(
        (b) => b.name === "specovo/feat-search" && b.kind === "workflow" && b.workflowSlug === "feat-search",
      ),
    ).toBe(true);
    expect(snapshot.tags.some((t) => t.name === "v0.1.0")).toBe(true);

    // Both --no-ff and fast-forward merged workflow spans grouped cleanly
    const initAuthWf = snapshot.workflows.find((w) => w.slug === "init-auth")!;
    expect(initAuthWf.spanCommitShas).toHaveLength(3); // 2 feature commits + 1 merge commit
    for (const sha of initAuthWf.spanCommitShas) {
      expect(snapshot.commits.find((c) => c.sha === sha)?.workflowSlug).toBe("init-auth");
    }

    const ffWf = snapshot.workflows.find((w) => w.slug === "ff-polish")!;
    expect(ffWf.spanCommitShas).toHaveLength(2);
    for (const sha of ffWf.spanCommitShas) {
      expect(snapshot.commits.find((c) => c.sha === sha)?.workflowSlug).toBe("ff-polish");
    }

    // Active worktree `feat-search`: clean merge against main, tasks.md 2/4, 1 dirty file, sibling overlap on src/shared.ts
    const searchWf = snapshot.workflows.find((w) => w.slug === "feat-search")!;
    expect(searchWf.isActive).toBe(true);
    expect(searchWf.tasksDone).toBe(2);
    expect(searchWf.tasksTotal).toBe(4);
    expect(searchWf.tasksChecklist).toHaveLength(4);
    expect(searchWf.dirtyFileCount).toBe(1);
    expect(searchWf.dirtyFiles).toEqual([{ path: "src/draft.ts", status: "A" }]);
    expect(searchWf.coderLabel).toBe("Coder=claude/claude-sonnet-4-6");
    expect(searchWf.reviewDocUrl).toBe("https://feishu.cn/docx/doxcn_search_plan");
    expect(searchWf.mergeReadiness).toMatchObject({
      targetBranch: "main",
      aheadCount: 1,
      behindCount: 1,
      status: "clean",
      conflictFiles: [],
      overlappingSlugs: ["fix-header"],
      overlappingFiles: ["src/shared.ts"],
    });

    // Active worktree `fix-header`: real merge conflict on `src/header.ts` + sibling overlap on `src/shared.ts`
    const headerWf = snapshot.workflows.find((w) => w.slug === "fix-header")!;
    expect(headerWf.mergeReadiness).toMatchObject({
      targetBranch: "main",
      aheadCount: 1,
      behindCount: 1,
      status: "conflict",
      conflictFiles: ["src/header.ts"],
      overlappingSlugs: ["feat-search"],
      overlappingFiles: ["src/shared.ts"],
    });

    // Active worktree `feat-ff`: ahead of main with 0 behind -> `fast_forward`
    const ffActiveWf = snapshot.workflows.find((w) => w.slug === "feat-ff")!;
    expect(ffActiveWf.mergeReadiness).toMatchObject({
      targetBranch: "main",
      aheadCount: 1,
      behindCount: 0,
      status: "fast_forward",
      conflictFiles: [],
      overlappingSlugs: [],
      overlappingFiles: [],
    });

    // Zero host-path disclosure anywhere in serialized payload
    const serialized = serializeGitGraphDataBlockContent(snapshot);
    expect(serialized.length).toBeLessThanOrEqual(GIT_GRAPH_MAX_DATA_CHARS);
    expect(serialized).not.toContain(repoDir);
    expect(serialized).not.toContain(store.homeDir);
    expect(serialized).not.toContain("/home/");
    expect(serialized).not.toContain("~/.specovo");

    // Deterministic payload bounding under a tight budget trims older files/commits and marks truncatedHistory: true
    const tightBudget = 4_200;
    const bounded = await collectProjectGitGraphSnapshot({
      store,
      projectId: projectName,
      maxDataChars: tightBudget,
      nowIso: () => "2026-12-26T12:00:00.000Z",
    });
    const boundedSerialized = serializeGitGraphDataBlockContent(bounded);
    expect(boundedSerialized.length).toBeLessThanOrEqual(tightBudget);
    expect(bounded.truncatedHistory).toBe(true);
    expect(bounded.branches.length).toBe(snapshot.branches.length);
  });

  it("omits add_ons when gitGraphAddonComponentTypeId is unset and skips syncProjectGitGraphData with 0 OpenAPI calls", async () => {
    const { repoDir, projectName, store } = createSeededGitProject({
      projectName: "text-only-app",
    });
    await runGit(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Text Only\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "init"]);

    const mock = createStatefulDocxMockClient();
    const sync = new ProjectBoardDocSynchronizer({
      store,
      getClient: () => mock.client,
    });

    const boardRes = await sync.syncProjectBoard(projectName);
    expect(boardRes.boardAddonBlockId).toBeUndefined();
    expect(boardRes.boardDataBlockId).toBeUndefined();
    const doc = mock.docs.get(boardRes.boardDocToken)!;
    expect(
      Array.from(doc.blocks.values()).some((b) => b.block_type === DocxBlockType.AddOns),
    ).toBe(false);

    const callsBefore = mock.getAllDocApiCallCount();
    const dataRes = await sync.syncProjectGitGraphData(projectName);
    expect(dataRes).toEqual({
      updated: false,
      skipped: true,
      reason: "addon_not_configured",
    });
    expect(mock.getAllDocApiCallCount()).toBe(callsBefore);
  });

  it("embeds add_ons + folded SPECOVO_GIT_GRAPH_DATA_V1 block, deduplicates unchanged hashes with 0 API calls, patches in-place without unmounting boardAddonBlockId, and self-heals deleted blocks", async () => {
    const { repoDir, projectName, store, projectConfigOverridePath } =
      createSeededGitProject({
        projectName: "synced-app",
        addonComponentTypeId: "blk_gitgraph_prod_01",
      });
    await runGit(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const v = 1;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "feat: initial"]);

    const mock = createStatefulDocxMockClient();
    let clockMinute = 0;
    const sync = new ProjectBoardDocSynchronizer({
      store,
      getClient: () => mock.client,
      nowIso: () => `2026-12-26T12:${String(clockMinute++).padStart(2, "0")}:00.000Z`,
    });

    // 1. Initial syncProjectBoard embeds AddOns + folded Heading1 + Code data block and persists real server IDs
    const initial = await sync.syncProjectBoard(projectName);
    expect(initial.boardAddonBlockId).toMatch(/^blk_srv_/);
    expect(initial.boardDataBlockId).toMatch(/^blk_srv_/);
    expect(initial.boardDataHash).toMatch(/^[0-9a-f]{64}$/);

    const savedProject = store.readProjectConfig(projectName);
    expect(savedProject.boardAddonBlockId).toBe(initial.boardAddonBlockId);
    expect(savedProject.boardDataBlockId).toBe(initial.boardDataBlockId);
    expect(savedProject.boardDataHash).toBe(initial.boardDataHash);
    // Project override config.jsonc comments remain untouched!
    expect(fs.readFileSync(projectConfigOverridePath, "utf8")).toContain(
      "// Team custom project override comment",
    );

    const doc = mock.docs.get(initial.boardDocToken)!;
    const addonBlock = doc.blocks.get(initial.boardAddonBlockId!)!;
    expect(addonBlock.block_type).toBe(DocxBlockType.AddOns);
    expect(addonBlock.add_ons?.component_type_id).toBe("blk_gitgraph_prod_01");
    const dataBlock = doc.blocks.get(initial.boardDataBlockId!)!;
    expect(dataBlock.block_type).toBe(DocxBlockType.Code);
    expect(
      parseGitGraphDataBlockContent(dataBlock.code?.elements[0]?.text_run?.content ?? "")
        ?.commits,
    ).toHaveLength(1);

    // 2. Calling syncProjectGitGraphData when nothing changed makes ZERO OpenAPI calls (even though clockMinute advanced!)
    const callsBeforeDedup = mock.getAllDocApiCallCount();
    const dedup = await sync.syncProjectGitGraphData(projectName);
    expect(dedup).toMatchObject({
      updated: false,
      skipped: true,
      reason: "unchanged_hash",
      boardAddonBlockId: initial.boardAddonBlockId,
      boardDataBlockId: initial.boardDataBlockId,
    });
    expect(mock.getAllDocApiCallCount()).toBe(callsBeforeDedup);

    // 3. New local commit -> syncProjectGitGraphData patches ONLY boardDataBlockId in-place (0 batchDelete, 0 descendant.create!)
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const v = 2;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "feat: second commit"]);

    const deletesBeforePatch = mock.batchDeleteCalls.length;
    const createsBeforePatch = mock.descendantCreateCalls.length;
    const patched = await sync.syncProjectGitGraphData(projectName);
    expect(patched).toMatchObject({
      updated: true,
      skipped: false,
      reason: "patched",
      boardAddonBlockId: initial.boardAddonBlockId,
      boardDataBlockId: initial.boardDataBlockId,
    });
    expect(patched.contentHash).not.toBe(initial.boardDataHash);
    expect(mock.batchDeleteCalls.length).toBe(deletesBeforePatch);
    expect(mock.descendantCreateCalls.length).toBe(createsBeforePatch);
    expect(mock.patchCalls).toHaveLength(1);
    expect(mock.patchCalls[0]?.blockId).toBe(initial.boardDataBlockId);
    expect(
      parseGitGraphDataBlockContent(mock.patchCalls[0]!.content)?.commits,
    ).toHaveLength(2);

    // 4. Workflow state transition -> syncProjectBoard preserves BOTH boardAddonBlockId and boardDataBlockId without ever deleting them!
    store.writeWorkflowState(
      makeWorkflow(projectName, {
        slug: "add-cache",
        title: "Add Cache",
        stage: "plan_review",
      }),
    );
    const afterTransition = await sync.syncProjectBoard(projectName);
    expect(afterTransition.boardAddonBlockId).toBe(initial.boardAddonBlockId);
    expect(afterTransition.boardDataBlockId).toBe(initial.boardDataBlockId);
    expect(mock.deletedBlockIds).not.toContain(initial.boardAddonBlockId);
    expect(mock.deletedBlockIds).not.toContain(initial.boardDataBlockId);
    // Add-on block remains right after summary callout, data block remains at the bottom
    expect(doc.rootChildren[1]).toBe(initial.boardAddonBlockId);
    expect(doc.rootChildren[doc.rootChildren.length - 1]).toBe(initial.boardDataBlockId);

    // 5. Self-heal when user manually deletes ONLY boardDataBlockId -> recreates data block while STILL keeping boardAddonBlockId intact!
    mock.manuallyDeleteBlock(initial.boardDocToken, initial.boardDataBlockId!);
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const v = 3;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "feat: third commit"]);

    const healedData = await sync.syncProjectGitGraphData(projectName);
    expect(healedData.updated).toBe(true);
    expect(healedData.selfHealed).toBe(true);
    expect(healedData.boardAddonBlockId).toBe(initial.boardAddonBlockId);
    expect(healedData.boardDataBlockId).toBeDefined();
    expect(healedData.boardDataBlockId).not.toBe(initial.boardDataBlockId);
    expect(mock.deletedBlockIds).not.toContain(initial.boardAddonBlockId);

    // 6. Self-heal when user manually deletes boardAddonBlockId -> recreates both cleanly!
    mock.manuallyDeleteBlock(initial.boardDocToken, initial.boardAddonBlockId!);
    const healedAddon = await sync.syncProjectBoard(projectName);
    expect(healedAddon.boardAddonBlockId).toBeDefined();
    expect(healedAddon.boardAddonBlockId).not.toBe(initial.boardAddonBlockId);
    expect(doc.blocks.get(healedAddon.boardAddonBlockId!)?.block_type).toBe(
      DocxBlockType.AddOns,
    );
  });

  it("ProjectGitGraphWatcher detects live commits with debounced single-flight sync and shuts down cleanly", async () => {
    const { repoDir, projectName, store } = createSeededGitProject({
      projectName: "watched-app",
      addonComponentTypeId: "blk_gitgraph_watch01",
    });
    await runGit(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const step = 1;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "initial commit"]);

    const mock = createStatefulDocxMockClient();
    const boardSync = new ProjectBoardDocSynchronizer({
      store,
      getClient: () => mock.client,
    });
    await boardSync.syncProjectBoard(projectName);
    expect(mock.patchCalls).toHaveLength(0);

    let syncInvocations = 0;
    const watcher = new ProjectGitGraphWatcher({
      store,
      debounceMs: 60,
      syncProjectGitGraphData: async (pid) => {
        syncInvocations += 1;
        await boardSync.syncProjectGitGraphData(pid);
      },
    });
    watcher.start();

    try {
      expect(watcher.getWatchedDirectories(projectName).length).toBeGreaterThan(0);

      // Idle repo triggers 0 sync calls
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(syncInvocations).toBe(0);

      // Perform two rapid commits -> debounced watcher pushes updated commit graph in-place
      fs.writeFileSync(path.join(repoDir, "app.ts"), "export const step = 2;\n");
      await runGit(repoDir, ["add", "."]);
      await runGit(repoDir, ["commit", "-m", "live commit 2"]);
      fs.writeFileSync(path.join(repoDir, "app.ts"), "export const step = 3;\n");
      await runGit(repoDir, ["add", "."]);
      await runGit(repoDir, ["commit", "-m", "live commit 3"]);

      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const latestPatch = mock.patchCalls[mock.patchCalls.length - 1];
        const parsed = latestPatch
          ? parseGitGraphDataBlockContent(latestPatch.content)
          : undefined;
        if (parsed?.commits.some((c) => c.subject === "live commit 3")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      const finalPatch = mock.patchCalls[mock.patchCalls.length - 1];
      expect(finalPatch).toBeDefined();
      const parsedFinal = parseGitGraphDataBlockContent(finalPatch!.content);
      expect(parsedFinal?.commits.map((c) => c.subject)).toContain("live commit 3");
      expect(mock.batchDeleteCalls).toHaveLength(0);

      // Dynamically create an active worktree, re-register project watchers, and verify a worktree commit triggers sync
      const wtDir = store.paths.worktreeDir(projectName, "live-wt");
      fs.mkdirSync(path.dirname(wtDir), { recursive: true });
      await runGit(repoDir, ["worktree", "add", "-b", "specovo/live-wt", wtDir, "main"]);
      store.writeWorkflowState(
        makeWorkflow(projectName, {
          slug: "live-wt",
          title: "Live Worktree",
          stage: "coding",
          branch: "specovo/live-wt",
          codeBaseRef: "main",
          codeTargetBranch: "main",
        }),
      );
      watcher.watchProject(projectName);

      fs.writeFileSync(path.join(wtDir, "wt-feature.ts"), "export const wt = 1;\n");
      await runGit(wtDir, ["add", "."]);
      await runGit(wtDir, ["commit", "-m", "worktree live commit"]);

      const wtDeadline = Date.now() + 4_000;
      while (Date.now() < wtDeadline) {
        const latestPatch = mock.patchCalls[mock.patchCalls.length - 1];
        const parsed = latestPatch
          ? parseGitGraphDataBlockContent(latestPatch.content)
          : undefined;
        if (parsed?.commits.some((c) => c.subject === "worktree live commit")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      const wtPatch = mock.patchCalls[mock.patchCalls.length - 1];
      const parsedWt = wtPatch ? parseGitGraphDataBlockContent(wtPatch.content) : undefined;
      expect(parsedWt?.commits.map((c) => c.subject)).toContain("worktree live commit");
    } finally {
      await watcher.close();
    }

    // After close(), further commits do not trigger watcher callbacks
    const countAfterClose = syncInvocations;
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const step = 4;\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "post-close commit 4"]);
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(syncInvocations).toBe(countAfterClose);
  });

  it("buildProjectBoardDocBlocks omits add_ons when snapshot or componentTypeId is absent", () => {
    const { store, projectName } = createSeededGitProject();
    const project = store.readProjectConfig(projectName);
    const built = buildProjectBoardDocBlocks({
      project,
      tasks: [],
      webOrigin: "https://feishu.cn",
    });
    expect(built.addonTempBlockId).toBeUndefined();
    expect(built.dataTempBlockId).toBeUndefined();
    expect(built.blocks.some((b) => b.block_type === DocxBlockType.AddOns)).toBe(false);
  });

  it("preserves repo-relative home/ and non-ASCII filenames and rebuilds add_ons when gitGraphAddonComponentTypeId migrates", async () => {
    const { store, repoDir, projectName } = createSeededGitProject({
      addonComponentTypeId: "blk_old_component_01",
    });
    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "user.name", "Spec Tester"]);
    await runGit(repoDir, ["config", "user.email", "tester@example.com"]);
    fs.mkdirSync(path.join(repoDir, "home"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "home/index.ts"), "export const home = true;\n");
    fs.writeFileSync(path.join(repoDir, "docs/说明.md"), "# 中文说明\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "feat: add home module and localized doc"]);

    const snapshot = await collectProjectGitGraphSnapshot({ store, projectId: projectName });
    const files = snapshot.commits[0]?.files?.map((f) => f.path) ?? [];
    expect(files).toContain("home/index.ts");
    expect(files).toContain("docs/说明.md");
    expect(JSON.stringify(snapshot)).not.toContain("/tmp/");
    expect(JSON.stringify(snapshot)).not.toContain("/home/");

    const mock = createStatefulDocxMockClient();
    const syncer = new ProjectBoardDocSynchronizer({
      store,
      getClient: () => mock.client,
      nowIso: () => "2026-12-27T05:00:00.000Z",
    });
    const first = await syncer.syncProjectBoard(projectName);
    expect(first.boardAddonBlockId).toBeTruthy();

    // Migrate `gitGraphAddonComponentTypeId` to a new component ID and verify rebuild replaces the old add_ons block.
    const feishuCfg = store.readFeishuConfig();
    store.writeFeishuConfig({
      ...feishuCfg,
      gitGraphAddonComponentTypeId: "blk_new_component_02",
    });
    const second = await syncer.syncProjectBoard(projectName);
    expect(second.boardAddonBlockId).toBeTruthy();
    expect(second.boardAddonBlockId).not.toBe(first.boardAddonBlockId);
    const liveBlocks = mock.docs.get(second.boardDocToken)?.blocks;
    const newAddonBlock = second.boardAddonBlockId
      ? liveBlocks?.get(second.boardAddonBlockId)
      : undefined;
    expect(newAddonBlock?.add_ons?.component_type_id).toBe("blk_new_component_02");
  });
});
