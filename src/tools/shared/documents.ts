// From a Dataverse record to one file in its SharePoint folder (#94). Dataverse
// knows where the folder is (sharepointdocumentlocation, sharepointsite);
// Microsoft Graph holds the files. The agent names a file only by its path
// inside the record's folder: the site, library and folder come from
// Dataverse, never from the agent, since a Graph URL or item id would reach
// any file the app registration can read.

import type { ServerContext } from "@modelcontextprotocol/server";
import type { DataverseClient } from "../../client.js";
import { RefusedError } from "../../errors.js";
import { type GraphClient, GraphError } from "../../graph.js";
import { escapeODataString } from "./odata.js";
import {
  assertEntitySetName,
  assertRecordId,
  type EntitySetCatalog,
  findEntitySet,
  unknownEntitySet,
} from "./paths.js";

/** The size limit when none is configured: 25 MiB. */
export const DEFAULT_DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;

/** Upper bound for the configured limit, a sanity limit against typos. */
export const MAX_DOCUMENT_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Why a record's file could not be found. Safe to log: `reason` and the class
 * name. The message is not: it names folders and files.
 */
export type DocumentFailure =
  | "document-management-off"
  | "no-location"
  | "several-locations"
  | "unsupported-location"
  | "library-not-found"
  | "not-found"
  | "not-a-file"
  | "outside-folder"
  | "other-record-folder";

export class DocumentError extends Error {
  constructor(
    readonly reason: DocumentFailure,
    message: string,
  ) {
    super(message);
    this.name = "DocumentError";
  }
}

// Control characters, a backslash (a separator to Windows and to some URL
// parsers), and a colon, which ends a path in Graph's `root:/…:` syntax and
// which SharePoint does not allow in names.
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what this refuses.
const FORBIDDEN_CHARACTERS = /[\\:\x00-\x1f\x7f]/;
// A separator sent encoded, so that it would survive a check on `/` and be
// decoded later.
const ENCODED_SEPARATOR = /%(2f|5c)/i;

/**
 * The segments of a file's path inside the record's folder: `/` separates
 * subfolders. Refuses what could leave the folder or name something else
 * than what was written.
 *
 * @internal Exported for its tests: each refusal is checked case by case,
 * not through a tool call.
 */
export function parseDocumentPath(path: string): string[] {
  const refuse = (why: string): never => {
    throw new RefusedError(
      "document-path",
      `Invalid document path (${why}): ${path}. Give the file's path inside the record's folder, with '/' between subfolders, e.g. 'Contracts/offer.pdf'.`,
      path,
    );
  };
  if (path === "") refuse("empty");
  if (FORBIDDEN_CHARACTERS.test(path)) {
    refuse("a backslash, a colon or a control character");
  }
  if (ENCODED_SEPARATOR.test(path)) refuse("an encoded separator");
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "") refuse("an empty segment");
    if (segment === "." || segment === "..") refuse(`a '${segment}' segment`);
  }
  return segments;
}

/** Where a record's folder is, as Dataverse records it. */
interface RecordFolder {
  /** The site's absolute URL, e.g. `https://contoso.sharepoint.com/sites/crm`. */
  siteUrl: string;
  /** The document library inside the site, e.g. `account`. */
  library: string;
  /** The record's folder inside the library. */
  folder: string;
  /** The record's document location. */
  locationId: string;
}

/** A file found in a record's folder, before its content is read. */
export interface LocatedDocument {
  driveId: string;
  itemId: string;
  name: string;
  size: number;
  mimeType: string;
}

export interface DocumentRequest {
  entity_set: string;
  id: string;
  path: string;
}

export interface LocateDeps {
  /** The caller's client: the record and its locations are read as the caller. */
  client: DataverseClient;
  /**
   * The application user's client, for the one lookup that only refuses:
   * whether the path leads into another record's folder. Read as the
   * caller, a location the caller may not see would let the path through.
   * Defaults to `client`, which on stdio is the application user anyway.
   */
  applicationClient?: DataverseClient;
  entitySets?: EntitySetCatalog;
  graph: GraphClient;
  maxBytes: number;
  signal?: AbortSignal;
}

const LOOKUP_NAMES = {
  Prefer:
    'odata.include-annotations="Microsoft.Dynamics.CRM.lookuplogicalname"',
};
const PARENT = "_parentsiteorlocation_value";
const PARENT_TABLE = `${PARENT}@Microsoft.Dynamics.CRM.lookuplogicalname`;
const REGARDING = "_regardingobjectid_value";
const REGARDING_TABLE = `${REGARDING}@Microsoft.Dynamics.CRM.lookuplogicalname`;

interface LocationRow {
  sharepointdocumentlocationid?: string;
  relativeurl?: string | null;
  absoluteurl?: string | null;
  servicetype?: number | null;
  [PARENT]?: string | null;
  [PARENT_TABLE]?: string;
  [REGARDING_TABLE]?: string;
}

const LOCATION_COLUMNS = `relativeurl,absoluteurl,servicetype,${PARENT}`;
// SharePoint; 1 is OneDrive, not covered.
const SHAREPOINT = 0;

const trimSlashes = (value: string) => value.replace(/^\/+|\/+$/g, "");

function unsupported(why: string): DocumentError {
  return new DocumentError(
    "unsupported-location",
    `The record's document location has a shape this server does not support: ${why}. Supported: a folder in a document library of a SharePoint site, as Dataverse's document management creates it.`,
  );
}

/**
 * The record's folder, from Dataverse, read as the caller. The record itself
 * is read first: Dataverse does not check access to a record behind its
 * documents, so a caller who cannot read the record gets no file.
 */
async function resolveRecordFolder(
  deps: Pick<LocateDeps, "client" | "entitySets">,
  entitySet: string,
  id: string,
): Promise<RecordFolder> {
  const { client, entitySets } = deps;
  assertEntitySetName(entitySet);
  assertRecordId(id);
  await entitySets?.assertExists(entitySet);

  const table = await findEntitySet<{
    EntitySetName?: string;
    LogicalName?: string;
    PrimaryIdAttribute?: string;
    IsDocumentManagementEnabled?: boolean;
  }>(
    client,
    entitySet,
    "EntitySetName,LogicalName,PrimaryIdAttribute,IsDocumentManagementEnabled",
  );
  if (!table?.LogicalName || !table.PrimaryIdAttribute) {
    throw unknownEntitySet(entitySet);
  }
  if (!table.IsDocumentManagementEnabled) {
    throw new DocumentError(
      "document-management-off",
      `Document management is off for the table '${table.LogicalName}', so its records have no SharePoint folder.`,
    );
  }

  await client.get(`/${entitySet}(${id})?$select=${table.PrimaryIdAttribute}`);

  const locations = (await client.request(
    `/sharepointdocumentlocations?$select=sharepointdocumentlocationid,${LOCATION_COLUMNS},${REGARDING}&$filter=${encodeURIComponent(`${REGARDING} eq ${id} and statecode eq 0`)}`,
    { headers: LOOKUP_NAMES },
  )) as { value?: LocationRow[] };
  // The id alone does not name the record: ids are unique per table, and a
  // caller may choose one on create. A location regarding a record of
  // another table with the same id would hand out that record's files.
  const rows = (locations.value ?? []).filter(
    (row) => row[REGARDING_TABLE] === table.LogicalName,
  );
  if (rows.length === 0) {
    throw new DocumentError(
      "no-location",
      `The record ${entitySet}(${id}) has no document location: no SharePoint folder has been created for it yet.`,
    );
  }
  if (rows.length > 1) {
    throw new DocumentError(
      "several-locations",
      `The record ${entitySet}(${id}) has ${rows.length} active document locations; this server supports one per record.`,
    );
  }
  // Checked above: there is exactly one.
  const location = rows[0] as LocationRow;
  if ((location.servicetype ?? SHAREPOINT) !== SHAREPOINT) {
    throw unsupported("the location is not on SharePoint (OneDrive?)");
  }
  if (location.absoluteurl) {
    throw unsupported("the location has an absolute URL");
  }
  const folder = trimSlashes(location.relativeurl ?? "");
  if (!folder) throw unsupported("the location has no relative URL");
  if (!location.sharepointdocumentlocationid) {
    throw unsupported("the location has no id");
  }
  if (
    !location[PARENT] ||
    location[PARENT_TABLE] !== "sharepointdocumentlocation"
  ) {
    throw unsupported("the location does not sit in a document library");
  }

  const parent = (await client.request(
    `/sharepointdocumentlocations(${location[PARENT]})?$select=${LOCATION_COLUMNS}`,
    { headers: LOOKUP_NAMES },
  )) as LocationRow;
  const library = trimSlashes(parent.relativeurl ?? "");
  if (parent.absoluteurl || !library) {
    throw unsupported("the document library has no relative URL");
  }
  if (!parent[PARENT] || parent[PARENT_TABLE] !== "sharepointsite") {
    throw unsupported("the location is nested deeper than one library");
  }

  const site = (await client.get(
    `/sharepointsites(${parent[PARENT]})?$select=absoluteurl`,
  )) as { absoluteurl?: string | null };
  if (!site.absoluteurl || !/^https:\/\//i.test(site.absoluteurl)) {
    throw unsupported("the SharePoint site has no https URL");
  }
  return {
    siteUrl: site.absoluteurl,
    library,
    folder,
    locationId: location.sharepointdocumentlocationid,
  };
}

/**
 * Refuses a path into the folder of another record. With a folder structure
 * based on Account or Contact, the folders of related records (an
 * opportunity, a quote) sit inside their account's or contact's folder, and
 * reading the account says nothing of access to them. Such a folder has a
 * document location whose parent is this record's.
 */
async function assertNotOtherRecordFolder(
  client: DataverseClient,
  folder: RecordFolder,
  segments: readonly string[],
): Promise<void> {
  if (segments.length < 2) return;
  // Inactive ones too: a deactivated location's folder is still there. The
  // name is in the filter, so one page always holds the answer; Dataverse
  // compares it case-insensitively, as SharePoint names folders.
  const filter = `${PARENT} eq ${folder.locationId} and relativeurl eq '${escapeODataString(segments[0] ?? "")}'`;
  const children = (await client.get(
    `/sharepointdocumentlocations?$select=relativeurl&$filter=${encodeURIComponent(filter)}`,
  )) as { value?: { relativeurl?: string | null }[] };
  const first = segments[0]?.toLowerCase();
  if (
    (children.value ?? []).some(
      (child) => trimSlashes(child.relativeurl ?? "").toLowerCase() === first,
    )
  ) {
    throw new DocumentError(
      "other-record-folder",
      `'${segments[0]}' in the record's folder is the folder of another record; get its files from that record.`,
    );
  }
}

/** Each segment encoded on its own, so that `#`, `?` and `%` stay in the name. */
const encodePath = (segments: readonly string[]) =>
  segments.map((s) => encodeURIComponent(s)).join("/");

/** A path's segments as written: Dataverse's relative URLs are not encoded. */
const rawSegments = (path: string) =>
  trimSlashes(path)
    .split("/")
    .filter((s) => s !== "");

/** A URL path's segments, decoded: `%20` in a URL is a space in the name. */
function decodedSegments(path: string): string[] {
  return rawSegments(path).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
}

const samePath = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  a.every((s, i) => s.toLowerCase() === b[i]?.toLowerCase());

interface DriveItem {
  id?: string;
  name?: string;
  size?: number;
  file?: { mimeType?: string };
  folder?: unknown;
  parentReference?: { driveId?: string; path?: string };
}

/**
 * Finds the file in Graph: the site by its URL, the library among the site's
 * drives by its webUrl (a library's Graph name can differ from its URL), and
 * the item by its path. Then checks what Graph answered, so that whatever it
 * resolved the path to, only a file inside the record's folder is returned.
 */
async function locateDocument(
  deps: LocateDeps,
  folder: RecordFolder,
  segments: readonly string[],
  path: string,
): Promise<LocatedDocument> {
  const { graph, signal } = deps;
  const site = new URL(folder.siteUrl);
  const sitePath = decodedSegments(site.pathname);
  const siteRef = sitePath.length
    ? `/sites/${site.host}:/${encodePath(sitePath)}`
    : `/sites/${site.host}`;
  const graphSite = (await graph.get(`${siteRef}?$select=id`, signal)) as {
    id?: string;
  };
  if (!graphSite.id) {
    throw new GraphError("status", `Microsoft Graph returned no site id`);
  }

  // Every page: on a site with many libraries, the record's may be on a
  // later one.
  const drives: { id?: string; webUrl?: string }[] = [];
  let next: string | undefined =
    `/sites/${encodeURIComponent(graphSite.id)}/drives?$select=id,webUrl`;
  while (next) {
    const page = (await graph.get(next, signal)) as {
      value?: { id?: string; webUrl?: string }[];
      "@odata.nextLink"?: string;
    };
    drives.push(...(page.value ?? []));
    next = page["@odata.nextLink"];
  }
  const libraryPath = [...sitePath, ...rawSegments(folder.library)];
  const matches = drives.filter((d) => {
    if (!d.id || !d.webUrl) return false;
    try {
      return samePath(decodedSegments(new URL(d.webUrl).pathname), libraryPath);
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) {
    throw new DocumentError(
      "library-not-found",
      matches.length === 0
        ? `No document library '${folder.library}' on the SharePoint site the record's location points to.`
        : `More than one document library on the site matches '${folder.library}'.`,
    );
  }
  const driveId = matches[0]?.id as string;

  const folderSegments = rawSegments(folder.folder);
  let item: DriveItem;
  try {
    item = (await graph.get(
      `/drives/${encodeURIComponent(driveId)}/root:/${encodePath([...folderSegments, ...segments])}?$select=id,name,size,file,folder,parentReference`,
      signal,
    )) as DriveItem;
  } catch (err) {
    if (err instanceof GraphError && err.status === 404) {
      throw new DocumentError(
        "not-found",
        `No file '${path}' in the record's folder.`,
      );
    }
    throw err;
  }
  if (!item.file) {
    throw new DocumentError(
      "not-a-file",
      `'${path}' in the record's folder is a folder, not a file.`,
    );
  }

  // The parent Graph reports must be the folder the path names: the record's
  // folder, or a subfolder of it.
  const expectedParent = [...folderSegments, ...segments.slice(0, -1)];
  // Graph has been seen to write this path unencoded; an encoded one is
  // accepted too.
  const prefix = `/drives/${driveId}/root:`;
  const parentPath = item.parentReference?.path;
  const within =
    typeof parentPath === "string" &&
    parentPath.startsWith(prefix) &&
    (samePath(rawSegments(parentPath.slice(prefix.length)), expectedParent) ||
      samePath(
        decodedSegments(parentPath.slice(prefix.length)),
        expectedParent,
      ));
  if (item.parentReference?.driveId !== driveId || !within) {
    throw new DocumentError(
      "outside-folder",
      `Microsoft Graph resolved '${path}' to an item outside the record's folder; it is not returned.`,
    );
  }
  if (typeof item.id !== "string" || typeof item.size !== "number") {
    throw new GraphError(
      "status",
      "Microsoft Graph returned an item with no id or size",
    );
  }
  if (item.size > deps.maxBytes) {
    throw new RefusedError(
      "document-size",
      `The file '${path}' is ${item.size} bytes, above this server's limit of ${deps.maxBytes} bytes.`,
    );
  }
  return {
    driveId,
    itemId: item.id,
    name: item.name ?? segments[segments.length - 1] ?? "document",
    size: item.size,
    mimeType: item.file.mimeType ?? "application/octet-stream",
  };
}

/** The record's folder, then the file in it: every check, no content yet. */
export async function findRecordDocument(
  deps: LocateDeps,
  request: DocumentRequest,
): Promise<LocatedDocument> {
  // The path first: a bad one is refused before any request.
  const segments = parseDocumentPath(request.path);
  const folder = await resolveRecordFolder(
    deps,
    request.entity_set,
    request.id,
  );
  await assertNotOtherRecordFolder(
    deps.applicationClient ?? deps.client,
    folder,
    segments,
  );
  return locateDocument(deps, folder, segments, request.path);
}

/** The Graph path of a located file's content. */
function contentPath(document: LocatedDocument): string {
  return `/drives/${encodeURIComponent(document.driveId)}/items/${encodeURIComponent(document.itemId)}/content`;
}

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
    expectedBytes: document.size,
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
