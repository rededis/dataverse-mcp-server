import type {
  CallToolResult,
  ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphClient } from "../graph.js";
import {
  contentPath,
  type DocumentRequest,
  findRecordDocument,
  type LocatedDocument,
} from "./shared/documents.js";
import type { ToolDeps, ToolRegistrar } from "./types.js";

/**
 * How a found file reaches the client: the stdio package saves it to disk,
 * the server hands out a link that resources/read serves. Neither puts the
 * content in the tool's result.
 */
export interface DocumentDelivery {
  /** What the tool returns, for its description. */
  returns: string;
  deliver(
    document: LocatedDocument,
    request: DocumentRequest,
    ctx: ServerContext,
  ): Promise<CallToolResult>;
}

export interface DocumentsDeps {
  graph: GraphClient;
  /** Files above this size are refused before their content is read. */
  maxBytes: number;
  delivery: DocumentDelivery;
}

const DOWNLOAD_RECORD_DOCUMENT_INPUT = z.object({
  entity_set: z
    .string()
    .describe("Entity set name of the record (plural, e.g. 'accounts')"),
  id: z.string().describe("Record GUID"),
  path: z
    .string()
    .describe(
      "The file's path inside the record's SharePoint folder, as list_record_documents returns it, with '/' between subfolders, e.g. 'offer.pdf' or 'Contracts/offer.pdf'",
    ),
});

// A progress notification at most every this many bytes, and at the end.
const PROGRESS_STEP_BYTES = 1024 * 1024;

/**
 * Reads a located file's content, telling the client how far it got when the
 * request asked for progress (a progressToken in its _meta).
 */
export async function readDocument(
  graph: GraphClient,
  document: LocatedDocument,
  maxBytes: number,
  ctx: ServerContext,
  onChunk: (chunk: Uint8Array) => void | Promise<void>,
): Promise<number> {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  let read = 0;
  let reported = 0;
  const report = async () => {
    if (progressToken === undefined) return;
    reported = read;
    await ctx.mcpReq.notify({
      method: "notifications/progress",
      params: { progressToken, progress: read, total: document.size },
    });
  };
  const total = await graph.download(contentPath(document), {
    maxBytes,
    signal: ctx.mcpReq.signal,
    onChunk: async (chunk) => {
      await onChunk(chunk);
      read += chunk.byteLength;
      if (read - reported >= PROGRESS_STEP_BYTES) await report();
    },
  });
  if (read !== reported) await report();
  return total;
}

export function registerDocumentsDownloadTools(
  server: ToolRegistrar,
  deps: ToolDeps,
): void {
  const { client, entitySets, documents } = deps;
  // Only when the entry point enabled it: it needs Graph permissions that an
  // installation may not have (DATAVERSE_DOCUMENTS_DOWNLOAD, a role's group).
  if (!documents) return;
  const { graph, maxBytes, delivery } = documents;

  server.registerTool(
    "download_record_document",
    {
      description: `Get one file from the SharePoint folder of a Dataverse record (document management), by its path inside that folder. The folder is the one the record's document location in Dataverse points to; no other folder or file can be reached. ${delivery.returns} Read-only: nothing in SharePoint changes. The record is read first, so a caller who cannot read it gets an error and no file; SharePoint's own permissions are not applied. A table without document management, a record with no folder or one nested in another record's folder, a path with '..', a backslash or an encoded separator, a path into the folder of another record, a missing file and a file above ${maxBytes} bytes are errors. To find the paths, use list_record_documents.`,
      inputSchema: DOWNLOAD_RECORD_DOCUMENT_INPUT,
    },
    async (request, ctx) => {
      const document = await findRecordDocument(
        { client, entitySets, graph, maxBytes, signal: ctx.mcpReq.signal },
        request,
      );
      return delivery.deliver(document, request, ctx);
    },
  );
}
