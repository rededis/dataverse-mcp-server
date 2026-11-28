// download_record_document on the server (#94): the tool returns a
// resource_link, and resources/read on it serves the file. Nothing is written
// to disk: the file passes through memory once, as one base64 blob, since
// MCP returns a resource's contents whole (the spec has no ranges or
// streaming of contents).

import {
  type McpServer,
  type ReadResourceResult,
  ResourceTemplate,
  type ServerContext,
  UriTemplate,
} from "@modelcontextprotocol/server";
import { RefusedError } from "../errors.js";
import type { DocumentDelivery } from "../tools/documents-download.js";
import {
  type DocumentRequest,
  findRecordDocument,
  type LocateDeps,
  readDocument,
} from "../tools/shared/documents.js";

/**
 * One URI per record and path. The path is one segment, encoded with
 * encodeURIComponent, so its `/` cannot be taken for the template's.
 */
export const DOCUMENT_URI_SCHEME = "dataverse-document:";
const DOCUMENT_URI_TEMPLATE = `${DOCUMENT_URI_SCHEME}///{entity_set}/{id}/{path}`;
const TEMPLATE = new UriTemplate(DOCUMENT_URI_TEMPLATE);

/** Whether the SDK would hand this URI to the document resource. */
export function isDocumentUri(uri: string): boolean {
  try {
    return TEMPLATE.match(uri) !== null;
  } catch {
    // Too long for the SDK to match.
    return false;
  }
}

/** @internal Exported for its tests, which read the URI the tool links. */
export function documentUri(request: DocumentRequest): string {
  return `${DOCUMENT_URI_SCHEME}///${encodeURIComponent(request.entity_set)}/${encodeURIComponent(request.id)}/${encodeURIComponent(request.path)}`;
}

/** The tool's half: every check, then a link; no content is read here. */
export const linkDelivery: DocumentDelivery = {
  returns:
    "Returns a resource_link to the file, with its name, size in bytes and MIME type; the content is not in the result. Read the link with resources/read to get the file as one base64 blob: the record and the file are checked again then.",
  async deliver(document, request) {
    const uri = documentUri(request);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              uri,
              name: document.name,
              size: document.size,
              mimeType: document.mimeType,
            },
            null,
            2,
          ),
        },
        {
          type: "resource_link" as const,
          uri,
          name: document.name,
          mimeType: document.mimeType,
          size: document.size,
        },
      ],
    };
  },
};

/** A read's share of the budget, held until its response is delivered. */
export interface Reservation {
  /** The bytes taken when the read started, its own included. */
  readonly inFlightBytes: number;
  /**
   * Takes more, up to `bytes` in all, when the read must hold more than it
   * took (a file longer than Graph reported); refuses when that does not fit.
   */
  grow(bytes: number): void;
  /** Gives it all back; calling it again does nothing. */
  release(): void;
}

/**
 * The bytes the server's document reads may hold at once
 * (documents.maxBytesInFlight). A read takes its file's size before it
 * downloads, grows that while it holds more, and gives it back once its
 * response has been written out or the client went away. A read that does
 * not fit is refused at once, not queued, so no call waits unseen.
 */
export class DocumentReadBudget {
  private inFlight = 0;

  constructor(readonly maxBytesInFlight: number) {}

  /** The read's reservation, or a refusal. */
  take(bytes: number): Reservation {
    this.assertFits(bytes, bytes);
    this.inFlight += bytes;
    let held = bytes;
    let released = false;
    return {
      inFlightBytes: this.inFlight,
      grow: (total) => {
        if (released || total <= held) return;
        this.assertFits(total - held, total);
        this.inFlight += total - held;
        held = total;
      },
      release: () => {
        if (released) return;
        released = true;
        this.inFlight -= held;
      },
    };
  }

  private assertFits(more: number, bytes: number): void {
    if (this.inFlight + more > this.maxBytesInFlight) {
      throw new DocumentBudgetError(
        this.inFlight,
        bytes,
        this.maxBytesInFlight,
      );
    }
  }
}

/** A read refused because the others running hold the budget. */
export class DocumentBudgetError extends RefusedError {
  constructor(
    /** The bytes the other reads held. */
    readonly inFlightBytes: number,
    bytes: number,
    maxBytesInFlight: number,
  ) {
    super(
      "document-budget",
      `The server is busy reading other files: this one (${bytes} bytes) does not fit in its budget of ${maxBytesInFlight} bytes for reads at once, ${inFlightBytes} of which are taken. Try again shortly.`,
    );
  }
}

/** The request a resource URI names, decoded once. */
export function documentRequestOf(
  variables: Record<string, string | string[]>,
): DocumentRequest {
  const one = (name: string): string => {
    const value = variables[name];
    if (typeof value !== "string") {
      throw new RefusedError(
        "document-path",
        `Invalid document URI: '${name}' is missing or repeated`,
      );
    }
    try {
      return decodeURIComponent(value);
    } catch {
      throw new RefusedError(
        "document-path",
        `Invalid document URI: '${name}' is not percent-encoded correctly`,
        value,
      );
    }
  };
  return { entity_set: one("entity_set"), id: one("id"), path: one("path") };
}

/**
 * Reads the file a URI names: the record is read as the caller again and the
 * file is located again, since a client may send any URI, not only one this
 * server handed out. On success the reservation is the caller's to release
 * once the response is delivered; on failure it is given back here.
 */
export async function readDocumentResource(
  deps: LocateDeps & { budget: DocumentReadBudget },
  uri: URL,
  request: DocumentRequest,
  ctx: ServerContext,
  onBudget: (inFlightBytes: number) => void,
): Promise<{
  result: ReadResourceResult;
  size: number;
  reservation: Reservation;
}> {
  const document = await findRecordDocument(deps, request);
  const reservation = deps.budget.take(document.size);
  onBudget(reservation.inFlightBytes);
  try {
    return {
      ...(await readTaken(deps, uri, document, ctx, reservation)),
      reservation,
    };
  } catch (error) {
    reservation.release();
    throw error;
  }
}

async function readTaken(
  deps: LocateDeps,
  uri: URL,
  document: Awaited<ReturnType<typeof findRecordDocument>>,
  ctx: ServerContext,
  reservation: Reservation,
): Promise<{ result: ReadResourceResult; size: number }> {
  // One buffer of the reported size, grown only if more arrives: the file
  // is held once, then as base64.
  let buffer = Buffer.allocUnsafe(document.size);
  let length = 0;
  const size = await readDocument(
    deps.graph,
    document,
    deps.maxBytes,
    ctx,
    (chunk) => {
      if (length + chunk.byteLength > buffer.byteLength) {
        const needed = length + chunk.byteLength;
        let bytes = Math.min(deps.maxBytes, needed * 2);
        // The budget covers what is allocated, not what Graph reported. Twice
        // what is needed when that fits, else just what is needed.
        try {
          reservation.grow(bytes);
        } catch (error) {
          if (!(error instanceof DocumentBudgetError) || bytes === needed) {
            throw error;
          }
          bytes = needed;
          reservation.grow(bytes);
        }
        const grown = Buffer.allocUnsafe(bytes);
        buffer.copy(grown, 0, 0, length);
        buffer = grown;
      }
      buffer.set(chunk, length);
      length += chunk.byteLength;
    },
  );
  return {
    size,
    result: {
      contents: [
        {
          uri: uri.href,
          mimeType: document.mimeType,
          blob: buffer.subarray(0, length).toString("base64"),
        },
      ],
    },
  };
}

export type DocumentReader = (
  uri: URL,
  variables: Record<string, string | string[]>,
  ctx: ServerContext,
) => Promise<ReadResourceResult>;

export function registerDocumentResource(
  server: McpServer,
  read: DocumentReader,
): void {
  server.registerResource(
    "record-document",
    new ResourceTemplate(DOCUMENT_URI_TEMPLATE, { list: undefined }),
    {
      description:
        "A file from the SharePoint folder of a Dataverse record, as download_record_document links it. Read-only.",
    },
    read,
  );
}
