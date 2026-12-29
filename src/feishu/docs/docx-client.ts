import type { DocxBlockNode, FeishuSdkClient } from "../types.js";

type SdkDescendantPayload = NonNullable<
  NonNullable<
    Parameters<FeishuSdkClient["docx"]["documentBlockDescendant"]["create"]>[0]
  >["data"]
>["descendants"];

export class DocxBlockApiError extends Error {
  public readonly code?: number;

  public constructor(message: string, code?: number) {
    super(message);
    this.name = "DocxBlockApiError";
    if (code !== undefined) {
      this.code = code;
    }
  }
}

/**
 * Inspects a Feishu `docx` document root block and returns its ordered direct
 * child block IDs, or `undefined` when `documentBlock.get` is unavailable and
 * `skipIfUnsupported` is enabled.
 */
export async function listDocumentRootChildIds(
  client: FeishuSdkClient,
  documentId: string,
  options?: { readonly skipIfUnsupported?: boolean },
): Promise<string[] | undefined> {
  if (
    options?.skipIfUnsupported &&
    typeof client.docx?.documentBlock?.get !== "function"
  ) {
    return undefined;
  }

  const getRes = (await client.docx.documentBlock.get({
    path: {
      document_id: documentId,
      block_id: documentId,
    },
  })) as {
    code?: number;
    msg?: string;
    data?: {
      block?: {
        children?: string[];
      };
    };
  };
  if (getRes.code !== undefined && getRes.code !== 0) {
    throw new DocxBlockApiError(
      `Failed to inspect existing document blocks for "${documentId}": ${getRes.msg ?? String(getRes.code)}`,
      getRes.code,
    );
  }
  return [...(getRes.data?.block?.children ?? [])];
}

/**
 * Lists all blocks in a Feishu `docx` document via paginated `docx.documentBlock.list`,
 * returning `undefined` if `documentBlock.list` is unavailable and `skipIfUnsupported` is set.
 */
export async function listDocumentBlocks(
  client: FeishuSdkClient,
  documentId: string,
  options?: { readonly skipIfUnsupported?: boolean },
): Promise<DocxBlockNode[] | undefined> {
  if (
    options?.skipIfUnsupported &&
    typeof client.docx?.documentBlock?.list !== "function"
  ) {
    return undefined;
  }

  const allBlocks: DocxBlockNode[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 50; page += 1) {
    const listRes = (await client.docx.documentBlock.list({
      path: {
        document_id: documentId,
      },
      params: {
        page_size: 500,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    })) as {
      code?: number;
      msg?: string;
      data?: {
        items?: DocxBlockNode[];
        has_more?: boolean;
        page_token?: string;
      };
    };
    if (listRes.code !== undefined && listRes.code !== 0) {
      throw new DocxBlockApiError(
        `Failed to list document blocks for "${documentId}": ${listRes.msg ?? String(listRes.code)}`,
        listRes.code,
      );
    }
    if (Array.isArray(listRes.data?.items)) {
      allBlocks.push(...listRes.data.items);
    }
    if (!listRes.data?.has_more || !listRes.data?.page_token) {
      break;
    }
    pageToken = listRes.data.page_token;
  }

  return allBlocks;
}

/**
 * Batch-deletes root child blocks in half-open index range `[startIndex, endIndex)`.
 */
export async function deleteDocumentChildRange(
  client: FeishuSdkClient,
  documentId: string,
  startIndex: number,
  endIndex: number,
): Promise<void> {
  if (endIndex <= startIndex) {
    return;
  }
  const delRes = await client.docx.documentBlockChildren.batchDelete({
    path: {
      document_id: documentId,
      block_id: documentId,
    },
    data: {
      start_index: startIndex,
      end_index: endIndex,
    },
  });
  if (delRes.code !== undefined && delRes.code !== 0) {
    throw new DocxBlockApiError(
      `Failed to delete document blocks [${startIndex}, ${endIndex}) for "${documentId}": ${delRes.msg ?? String(delRes.code)}`,
      delRes.code,
    );
  }
}

/**
 * Updates a single text/code block's content in-place via `docx.documentBlock.patch`
 * (`update_text_elements`), pushing live collaborative changes without recreating blocks.
 */
export async function patchDocumentBlockText(
  client: FeishuSdkClient,
  documentId: string,
  blockId: string,
  content: string,
): Promise<void> {
  if (typeof client.docx?.documentBlock?.patch !== "function") {
    throw new DocxBlockApiError(
      `Feishu docx.documentBlock.patch is unavailable for "${documentId}/${blockId}"`,
    );
  }
  const patchRes = await client.docx.documentBlock.patch({
    path: {
      document_id: documentId,
      block_id: blockId,
    },
    data: {
      update_text_elements: {
        elements: [{ text_run: { content } }],
      },
    },
  });
  if (patchRes.code !== undefined && patchRes.code !== 0) {
    throw new DocxBlockApiError(
      `Failed to patch document block "${blockId}" in "${documentId}": ${patchRes.msg ?? String(patchRes.code)}`,
      patchRes.code,
    );
  }
}

/**
 * Inspects a Feishu `docx` document root block and batch-deletes all existing
 * child blocks so the document can be cleanly repopulated in-place.
 */
export async function clearExistingDocumentChildren(
  client: FeishuSdkClient,
  documentId: string,
  options?: { readonly skipIfUnsupported?: boolean },
): Promise<void> {
  if (
    options?.skipIfUnsupported &&
    (typeof client.docx?.documentBlock?.get !== "function" ||
      typeof client.docx?.documentBlockChildren?.batchDelete !== "function")
  ) {
    return;
  }

  const children = await listDocumentRootChildIds(client, documentId, options);
  const childCount = children?.length ?? 0;
  if (childCount > 0) {
    await deleteDocumentChildRange(client, documentId, 0, childCount);
  }
}

export interface ReplaceDocumentDescendantsParams {
  readonly client: FeishuSdkClient;
  readonly documentId: string;
  readonly rootBlockIds: string[];
  readonly blocks: readonly DocxBlockNode[];
  readonly clearExisting?: boolean;
  readonly skipClearIfUnsupported?: boolean;
  readonly insertIndex?: number;
  readonly errorContext?: string;
}

/**
 * Optionally clears existing root children on `documentId` and inserts a hierarchical
 * `DocxBlockNode[]` tree via `docx.documentBlockDescendant.create`, returning any
 * temporary-to-server `block_id_relations` mapping.
 */
export async function replaceDocumentDescendants(
  params: ReplaceDocumentDescendantsParams,
): Promise<{ readonly blockIdMap: Map<string, string> }> {
  if (params.clearExisting) {
    await clearExistingDocumentChildren(params.client, params.documentId, {
      skipIfUnsupported: params.skipClearIfUnsupported,
    });
  }

  const blockIdMap = new Map<string, string>();
  if (params.blocks.length === 0) {
    return { blockIdMap };
  }

  const descendants = params.blocks.map((block) => ({
    ...block,
    parent_id: block.parent_id ?? params.documentId,
  }));

  const MAX_BATCH_ROOT_BLOCKS = 50;
  const MAX_BATCH_TOTAL_BLOCKS = 500;

  if (
    params.rootBlockIds.length <= MAX_BATCH_ROOT_BLOCKS &&
    descendants.length <= MAX_BATCH_TOTAL_BLOCKS
  ) {
    const insertRes = await params.client.docx.documentBlockDescendant.create({
      path: {
        document_id: params.documentId,
        block_id: params.documentId,
      },
      data: {
        children_id: params.rootBlockIds,
        descendants: descendants as unknown as SdkDescendantPayload,
        index: params.insertIndex ?? 0,
      },
    });
    if (insertRes.code !== undefined && insertRes.code !== 0) {
      const prefix = params.errorContext ?? `Failed to populate Cloud Doc "${params.documentId}"`;
      throw new DocxBlockApiError(
        `${prefix}: ${insertRes.msg ?? String(insertRes.code)}`,
        insertRes.code,
      );
    }
    const relations = (
      insertRes.data as
        | {
            block_id_relations?: Array<{ temporary_block_id?: string; block_id?: string }>;
          }
        | undefined
    )?.block_id_relations;
    for (const rel of relations ?? []) {
      if (rel.temporary_block_id && rel.block_id) {
        blockIdMap.set(rel.temporary_block_id, rel.block_id);
      }
    }
    return { blockIdMap };
  }

  // Build subtree lookup by `block_id` / `children` so large documents chunk cleanly
  // without ever splitting a parent table/list block from its nested child blocks.
  const byId = new Map<string, (typeof descendants)[number]>();
  for (const node of descendants) {
    byId.set(node.block_id, node);
  }
  const collectSubtree = (rootId: string): Array<(typeof descendants)[number]> => {
    const collected: Array<(typeof descendants)[number]> = [];
    const seen = new Set<string>();
    const visit = (id: string): void => {
      if (seen.has(id)) return;
      const node = byId.get(id);
      if (!node) return;
      seen.add(id);
      collected.push(node);
      for (const childId of node.children ?? []) {
        visit(childId);
      }
    };
    visit(rootId);
    return collected;
  };

  let batchRoots: string[] = [];
  let batchDescendants: Array<(typeof descendants)[number]> = [];
  let nextIndex = params.insertIndex ?? 0;

  const flushBatch = async (): Promise<void> => {
    if (batchRoots.length === 0) {
      return;
    }
    const insertRes = await params.client.docx.documentBlockDescendant.create({
      path: {
        document_id: params.documentId,
        block_id: params.documentId,
      },
      data: {
        children_id: batchRoots,
        descendants: batchDescendants as unknown as SdkDescendantPayload,
        index: nextIndex,
      },
    });
    if (insertRes.code !== undefined && insertRes.code !== 0) {
      const prefix = params.errorContext ?? `Failed to populate Cloud Doc "${params.documentId}"`;
      throw new DocxBlockApiError(
        `${prefix}: ${insertRes.msg ?? String(insertRes.code)}`,
        insertRes.code,
      );
    }
    const relations = (
      insertRes.data as
        | {
            block_id_relations?: Array<{ temporary_block_id?: string; block_id?: string }>;
          }
        | undefined
    )?.block_id_relations;
    for (const rel of relations ?? []) {
      if (rel.temporary_block_id && rel.block_id) {
        blockIdMap.set(rel.temporary_block_id, rel.block_id);
      }
    }
    nextIndex += batchRoots.length;
    batchRoots = [];
    batchDescendants = [];
  };

  for (const rootId of params.rootBlockIds) {
    const subtree = collectSubtree(rootId);
    if (
      batchRoots.length > 0 &&
      (batchRoots.length + 1 > MAX_BATCH_ROOT_BLOCKS ||
        batchDescendants.length + subtree.length > MAX_BATCH_TOTAL_BLOCKS)
    ) {
      await flushBatch();
    }
    batchRoots.push(rootId);
    batchDescendants.push(...subtree);
  }
  await flushBatch();

  return { blockIdMap };
}
