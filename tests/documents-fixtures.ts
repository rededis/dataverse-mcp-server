// A record with a SharePoint folder, as Dataverse and Microsoft Graph answer
// for it (#94). Every name, host and id here is made up. The shapes are the
// ones the dev org and Graph returned for names with spaces and '&'; names
// with '#', '%' or '?' were not seen live.

import type { DataverseClient } from "../src/client.js";
import { GraphClient } from "../src/graph.js";

export const RECORD = "22222222-2222-2222-2222-222222222222";
const LOCATION = "33333333-3333-3333-3333-333333333333";
const LIBRARY = "44444444-4444-4444-4444-444444444444";
const SITE = "55555555-5555-5555-5555-555555555555";

const SITE_URL = "https://contoso.sharepoint.com/sites/crm";
// '%20' stays as written: Dataverse stores relative URLs unencoded.
export const FOLDER = "Fabrikam & Co %20_2222222222222222";
export const SUBFOLDER = "Contracts 2026";
// '#', '%' and '?' would cut or change the path if not encoded per segment.
export const FILE_NAME = "Offer #1 (100%)?.pdf";
export const PATH = `${SUBFOLDER}/${FILE_NAME}`;
export const DRIVE = "b!drive-account";
const ITEM = "01ITEM";
const GRAPH_SITE = "contoso.sharepoint.com,aaaa,bbbb";
export const STORAGE_URL =
  "https://contoso.sharepoint.com/sites/crm/_layouts/15/download.aspx?UniqueId=x&tempauth=y";

/** Bytes 0 to 255, twice: any text decoding along the way would change them. */
export const CONTENT = new Uint8Array(512).map((_, i) => i % 256);

/** 2.5 MiB of bytes 0 to 255, for downloads that arrive in many chunks. */
export const LARGE_CONTENT = new Uint8Array(5 * 512 * 1024).map(
  (_, i) => (i * 7) % 256,
);

/** A body that arrives in pieces of `size` bytes, as a network stream does. */
export function chunked(bytes: Uint8Array, size = 64 * 1024): Response {
  let offset = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
      },
    }),
  );
}

const enc = encodeURIComponent;

type Answer = unknown | Error;

/** What each step of the location chain answers, by default and as overridden. */
export interface DataverseAnswers {
  metadata: Answer;
  record: Answer;
  locations: Answer;
  library: Answer;
  site: Answer;
  /** The locations whose parent is the record's: other records' folders. */
  children: Answer;
}

const LOOKUP = "@Microsoft.Dynamics.CRM.lookuplogicalname";

export const DEFAULT_ANSWERS: DataverseAnswers = {
  metadata: {
    value: [
      {
        // Also what the server's entity set catalog looks for.
        EntitySetName: "accounts",
        LogicalName: "account",
        PrimaryIdAttribute: "accountid",
        IsDocumentManagementEnabled: true,
      },
    ],
  },
  record: { accountid: RECORD },
  locations: {
    value: [
      {
        sharepointdocumentlocationid: LOCATION,
        _regardingobjectid_value: RECORD,
        [`_regardingobjectid_value${LOOKUP}`]: "account",
        relativeurl: FOLDER,
        absoluteurl: null,
        servicetype: 0,
        _parentsiteorlocation_value: LIBRARY,
        [`_parentsiteorlocation_value${LOOKUP}`]: "sharepointdocumentlocation",
      },
    ],
  },
  library: {
    relativeurl: "account",
    absoluteurl: null,
    servicetype: 0,
    _parentsiteorlocation_value: SITE,
    [`_parentsiteorlocation_value${LOOKUP}`]: "sharepointsite",
  },
  site: { absoluteurl: SITE_URL },
  children: { value: [] },
};

function step(path: string): keyof DataverseAnswers {
  if (path.startsWith("/EntityDefinitions?")) return "metadata";
  if (path.startsWith("/accounts(")) return "record";
  if (path.startsWith("/sharepointdocumentlocations?")) {
    return decodeURIComponent(path).includes("_parentsiteorlocation_value eq")
      ? "children"
      : "locations";
  }
  if (path.startsWith(`/sharepointdocumentlocations(${LIBRARY})`)) {
    return "library";
  }
  if (path.startsWith(`/sharepointsites(${SITE})`)) return "site";
  throw new Error(`unexpected Dataverse request: ${path}`);
}

/**
 * A Dataverse client that answers the location chain. `requests` lists each
 * step asked for, and on whose behalf (`as`).
 */
export function fakeDataverse(
  answers: Partial<DataverseAnswers> = {},
  requests: { step: string; path: string; as?: string }[] = [],
  as?: string,
): DataverseClient {
  const answer = async (path: string) => {
    const name = step(path);
    requests.push({ step: name, path, ...(as && { as }) });
    const value = { ...DEFAULT_ANSWERS, ...answers }[name];
    if (value instanceof Error) throw value;
    return structuredClone(value);
  };
  return {
    get: answer,
    request: answer,
    onBehalfOf: ({ objectId }: { objectId: string }) =>
      fakeDataverse(answers, requests, objectId),
    observed: () => fakeDataverse(answers, requests, as),
  } as unknown as DataverseClient;
}

export interface GraphRequest {
  url: string;
  method: string;
  authorization?: string;
}

const GRAPH = "https://graph.microsoft.com/v1.0";
export const ITEM_URL = `${GRAPH}/drives/${enc(DRIVE)}/root:/${enc(FOLDER)}/${enc(SUBFOLDER)}/${enc(FILE_NAME)}?$select=id,name,size,file,folder,parentReference`;
export const CONTENT_URL = `${GRAPH}/drives/${enc(DRIVE)}/items/${ITEM}/content`;

export const ITEM_ANSWER = {
  id: ITEM,
  name: FILE_NAME,
  size: CONTENT.byteLength,
  file: { mimeType: "application/pdf" },
  parentReference: {
    driveId: DRIVE,
    path: `/drives/${DRIVE}/root:/${FOLDER}/${SUBFOLDER}`,
  },
};

type Route = () => Response;

function defaultRoutes(): Record<string, Route> {
  return {
    [`${GRAPH}/sites/contoso.sharepoint.com:/sites/crm?$select=id`]: () =>
      Response.json({ id: GRAPH_SITE }),
    [`${GRAPH}/sites/${enc(GRAPH_SITE)}/drives?$select=id,webUrl`]: () =>
      Response.json({
        value: [
          {
            id: "b!drive-docs",
            webUrl: `${SITE_URL}/Shared%20Documents`,
          },
          // Graph names this library "Accounts"; its URL is what matches.
          { id: DRIVE, webUrl: `${SITE_URL}/account` },
        ],
      }),
    [ITEM_URL]: () => Response.json(ITEM_ANSWER),
    [CONTENT_URL]: () =>
      new Response(null, { status: 302, headers: { Location: STORAGE_URL } }),
    [STORAGE_URL]: () => new Response(CONTENT),
  };
}

/** A Graph client over a fake fetch; routes replace the defaults by URL. */
export function fakeGraph(
  routes: Record<string, Route> = {},
  requests: GraphRequest[] = [],
): GraphClient {
  const all = { ...defaultRoutes(), ...routes };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      method: init?.method ?? "GET",
      ...(headers.has("authorization") && {
        authorization: headers.get("authorization") as string,
      }),
    });
    const route = all[url];
    if (!route) return Response.json({ error: "not found" }, { status: 404 });
    return route();
  };
  return new GraphClient(
    { getToken: async () => "graph-token" },
    {
      fetch: fetch as typeof globalThis.fetch,
      // Waits are allowed up to the default and taken at once.
      maxRetryWaitMs: 15_000,
      sleep: async () => {},
    },
  );
}
