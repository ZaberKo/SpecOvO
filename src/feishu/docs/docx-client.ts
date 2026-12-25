import type { DocxBlockNode, FeishuSdkClient } from "../types.js";

type SdkDescendantPayload = NonNullable<
  NonNullable<
    Parameters<FeishuSdkClient["docx"]["documentBlockDescendant"]["create"]>[0]
  >["data"]
>["descendants"];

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
    throw new Error(
      `Failed to inspect existing document blocks for "${documentId}": ${getRes.msg ?? String(getRes.code)}`,
    );
  }
  const childCount = getRes.data?.block?.children?.length ?? 0;
  if (childCount > 0) {
    const delRes = await client.docx.documentBlockChildren.batchDelete({
      path: {
        document_id: documentId,
        block_id: documentId,
      },
      data: {
        start_index: 0,
        end_index: childCount,
      },
    });
    if (delRes.code !== undefined && delRes.code !== 0) {
      throw new Error(
        `Failed to clear document blocks for "${documentId}": ${delRes.msg ?? String(delRes.code)}`,
      );
    }
  }
}

export interface ReplaceDocumentDescendantsParams {
  readonly client: FeishuSdkClient;
  readonly documentId: string;
  readonly rootBlockIds: string[];
  readonly blocks: readonly DocxBlockNode[];
  readonly clearExisting?: boolean;
  readonly skipClearIfUnsupported?: boolean;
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

  const insertRes = await params.client.docx.documentBlockDescendant.create({
    path: {
      document_id: params.documentId,
      block_id: params.documentId,
    },
    data: {
      children_id: params.rootBlockIds,
      descendants: descendants as unknown as SdkDescendantPayload,
      index: 0,
    },
  });
  if (insertRes.code !== undefined && insertRes.code !== 0) {
    const prefix = params.errorContext ?? `Failed to populate Cloud Doc "${params.documentId}"`;
    throw new Error(`${prefix}: ${insertRes.msg ?? String(insertRes.code)}`);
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
