import { describe, expect, it } from "vitest";
import { DataverseCallerDeniedError, RefusedError } from "../src/errors.js";
import {
  DocumentError,
  findRecordDocument,
  parseDocumentPath,
} from "../src/tools/shared/documents.js";
import {
  CONTENT,
  CONTENT_URL,
  DEFAULT_ANSWERS,
  DRIVE,
  FILE_NAME,
  FOLDER,
  fakeDataverse,
  fakeGraph,
  type GraphRequest,
  ITEM_ANSWER,
  ITEM_URL,
  PATH,
  RECORD,
  SUBFOLDER,
} from "./documents-fixtures.js";

const MAX = 25 * 1024 * 1024;

function setup(
  answers: Parameters<typeof fakeDataverse>[0] = {},
  routes: Parameters<typeof fakeGraph>[0] = {},
  maxBytes = MAX,
) {
  const dataverse: { step: string; path: string }[] = [];
  const graphRequests: GraphRequest[] = [];
  const deps = {
    client: fakeDataverse(answers, dataverse),
    graph: fakeGraph(routes, graphRequests),
    maxBytes,
  };
  const find = (path = PATH, entity_set = "accounts", id = RECORD) =>
    findRecordDocument(deps, { entity_set, id, path });
  return { find, dataverse, graphRequests };
}

describe("parseDocumentPath", () => {
  it.each([
    ["offer.pdf", ["offer.pdf"]],
    [
      "Contracts 2026/Offer #1 (100%)?.pdf",
      ["Contracts 2026", "Offer #1 (100%)?.pdf"],
    ],
    ["a/b/c.txt", ["a", "b", "c.txt"]],
    ["..offer", ["..offer"]],
  ])("accepts %j", (path, segments) => {
    expect(parseDocumentPath(path)).toEqual(segments);
  });

  it.each([
    "",
    "/offer.pdf",
    "offer.pdf/",
    "a//b",
    "..",
    "../offer.pdf",
    "a/../b",
    "./offer.pdf",
    "a/./b",
    "a\\b",
    "..\\secret",
    "a%2Fb",
    "a%2fb",
    "a%5Cb",
    "a:b",
    "a\tb",
    "a\nb",
    "a\u0000b",
  ])("refuses %j", (path) => {
    expect(() => parseDocumentPath(path)).toThrow(RefusedError);
    try {
      parseDocumentPath(path);
    } catch (err) {
      expect((err as RefusedError).check).toBe("document-path");
      expect((err as RefusedError).value).toBe(path);
    }
  });
});

describe("findRecordDocument", () => {
  it("follows the location chain to a file in a subfolder", async () => {
    const { find, dataverse, graphRequests } = setup();
    expect(await find()).toEqual({
      driveId: DRIVE,
      itemId: ITEM_ANSWER.id,
      name: FILE_NAME,
      size: CONTENT.byteLength,
      mimeType: "application/pdf",
    });
    // The record before anything about its documents.
    expect(dataverse.map((r) => r.step)).toEqual([
      "metadata",
      "record",
      "locations",
      "library",
      "site",
      "children",
    ]);
    expect(dataverse[2]?.path).toContain(
      encodeURIComponent(
        `_regardingobjectid_value eq ${RECORD} and statecode eq 0`,
      ),
    );
    // Each segment encoded on its own; no content is read yet.
    expect(graphRequests.map((r) => r.url)).toContain(ITEM_URL);
    expect(graphRequests.map((r) => r.url)).not.toContain(CONTENT_URL);
    expect(graphRequests.every((r) => r.method === "GET")).toBe(true);
  });

  it.each(["../offer.pdf", "a%2Fb.pdf", "a\\b.pdf"])(
    "refuses %j before any request",
    async (path) => {
      const { find, dataverse, graphRequests } = setup();
      await expect(find(path)).rejects.toMatchObject({
        check: "document-path",
      });
      expect(dataverse).toEqual([]);
      expect(graphRequests).toEqual([]);
    },
  );

  it("gives a caller who cannot read the record no file, and sends Graph nothing", async () => {
    const denied = new DataverseCallerDeniedError(
      { method: "GET", url: "/accounts" },
      JSON.stringify({ error: { code: "0x80040220", message: "no" } }),
      { name: "dave", objectId: RECORD },
    );
    const { find, dataverse, graphRequests } = setup({ record: denied });
    await expect(find()).rejects.toBe(denied);
    expect(dataverse.map((r) => r.step)).toEqual(["metadata", "record"]);
    expect(graphRequests).toEqual([]);
  });

  it("refuses a record id that is not a GUID and a bad entity set name", async () => {
    const { find, dataverse } = setup();
    await expect(find(PATH, "accounts", "x")).rejects.toMatchObject({
      check: "record-id",
    });
    await expect(find(PATH, "accounts/../x")).rejects.toMatchObject({
      check: "entity-set-name",
    });
    expect(dataverse).toEqual([]);
  });

  const reasons: [string, Parameters<typeof fakeDataverse>[0], string][] = [
    [
      "a table with document management off",
      {
        metadata: {
          value: [
            {
              EntitySetName: "accounts",
              LogicalName: "account",
              PrimaryIdAttribute: "accountid",
              IsDocumentManagementEnabled: false,
            },
          ],
        },
      },
      "document-management-off",
    ],
    ["a record with no location", { locations: { value: [] } }, "no-location"],
    [
      "a record with two locations",
      {
        locations: {
          value: [
            ...(DEFAULT_ANSWERS.locations as { value: unknown[] }).value,
            ...(DEFAULT_ANSWERS.locations as { value: unknown[] }).value,
          ],
        },
      },
      "several-locations",
    ],
    [
      "a location with an absolute URL",
      {
        locations: {
          value: [
            {
              ...(DEFAULT_ANSWERS.locations as { value: object[] }).value[0],
              absoluteurl: "https://elsewhere.example/folder",
            },
          ],
        },
      },
      "unsupported-location",
    ],
    [
      "a OneDrive location",
      {
        locations: {
          value: [
            {
              ...(DEFAULT_ANSWERS.locations as { value: object[] }).value[0],
              servicetype: 1,
            },
          ],
        },
      },
      "unsupported-location",
    ],
    [
      "a location nested deeper than a library",
      {
        library: {
          ...(DEFAULT_ANSWERS.library as object),
          "_parentsiteorlocation_value@Microsoft.Dynamics.CRM.lookuplogicalname":
            "sharepointdocumentlocation",
        },
      },
      "unsupported-location",
    ],
  ];

  it.each(reasons)(
    "names the case for %s, and sends Graph nothing",
    async (_, answers, reason) => {
      const { find, graphRequests } = setup(answers);
      const error = await find().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DocumentError);
      expect((error as DocumentError).reason).toBe(reason);
      expect(graphRequests).toEqual([]);
    },
  );

  // Ids are unique per table only, and a caller may choose one on create:
  // a location regarding another table's record with the same id is not
  // this record's.
  it("ignores a location regarding a record of another table with the same id", async () => {
    const [own] = (DEFAULT_ANSWERS.locations as { value: object[] }).value;
    const { find, graphRequests } = setup({
      locations: {
        value: [
          {
            ...own,
            "_regardingobjectid_value@Microsoft.Dynamics.CRM.lookuplogicalname":
              "lead",
          },
        ],
      },
    });
    await expect(find()).rejects.toMatchObject({ reason: "no-location" });
    expect(graphRequests).toEqual([]);
  });

  // A folder structure based on Account or Contact puts the folders of
  // related records inside their account's or contact's.
  it("refuses a path into the folder of another record, before Graph", async () => {
    const { find, dataverse, graphRequests } = setup({
      children: { value: [{ relativeurl: "contracts 2026" }] },
    });
    await expect(find()).rejects.toMatchObject({
      reason: "other-record-folder",
    });
    expect(graphRequests).toEqual([]);
    // Active or not: a deactivated location's folder is still there. The
    // name is in the filter, so one page holds the answer.
    const children = decodeURIComponent(
      dataverse.find((r) => r.step === "children")?.path ?? "",
    );
    expect(children).not.toContain("statecode");
    // Every form a slash-trimmed comparison reads as the name.
    for (const form of [
      SUBFOLDER,
      `/${SUBFOLDER}`,
      `${SUBFOLDER}/`,
      `/${SUBFOLDER}/`,
    ]) {
      expect(children).toContain(`relativeurl eq '${form}'`);
    }
  });

  // Read as the caller, a location the caller may not see would let the
  // path through.
  it("looks for other records' folders as the application user", async () => {
    const caller: { step: string; path: string }[] = [];
    const app: { step: string; path: string }[] = [];
    const deps = {
      client: fakeDataverse({}, caller),
      applicationClient: fakeDataverse(
        { children: { value: [{ relativeurl: SUBFOLDER }] } },
        app,
      ),
      graph: fakeGraph(),
      maxBytes: MAX,
    };
    await expect(
      findRecordDocument(deps, {
        entity_set: "accounts",
        id: RECORD,
        path: PATH,
      }),
    ).rejects.toMatchObject({ reason: "other-record-folder" });
    expect(caller.map((r) => r.step)).not.toContain("children");
    expect(app.map((r) => r.step)).toEqual(["children"]);
  });

  it("finds the library on a later page of the site's drives", async () => {
    const drives = `https://graph.microsoft.com/v1.0/sites/${encodeURIComponent("contoso.sharepoint.com,aaaa,bbbb")}/drives?$select=id,webUrl`;
    const page2 =
      "https://graph.microsoft.com/v1.0/sites/x/drives?$skiptoken=2";
    const { find } = setup(
      {},
      {
        [drives]: () =>
          Response.json({
            value: [
              {
                id: "b!drive-docs",
                webUrl:
                  "https://contoso.sharepoint.com/sites/crm/Shared%20Documents",
              },
            ],
            "@odata.nextLink": page2,
          }),
        [page2]: () =>
          Response.json({
            value: [
              {
                id: DRIVE,
                webUrl: "https://contoso.sharepoint.com/sites/crm/account",
              },
            ],
          }),
      },
    );
    await expect(find()).resolves.toMatchObject({ driveId: DRIVE });
  });

  it("does not look for other records' folders for a file at the top", async () => {
    const { find, dataverse } = setup(
      {},
      {
        [ITEM_URL.replace(`/${encodeURIComponent(SUBFOLDER)}`, "")]: () =>
          Response.json({
            ...ITEM_ANSWER,
            parentReference: {
              driveId: DRIVE,
              path: `/drives/${DRIVE}/root:/${FOLDER}`,
            },
          }),
      },
    );
    await find(FILE_NAME);
    expect(dataverse.map((r) => r.step)).not.toContain("children");
  });

  it("refuses an unknown entity set", async () => {
    const { find } = setup({ metadata: { value: [] } });
    await expect(find()).rejects.toMatchObject({ check: "unknown-entity-set" });
  });

  it("says so when the library is not on the site", async () => {
    const { find } = setup({
      library: { ...(DEFAULT_ANSWERS.library as object), relativeurl: "lead" },
    });
    await expect(find()).rejects.toMatchObject({ reason: "library-not-found" });
  });

  it("says so when the file does not exist", async () => {
    const { find } = setup(
      {},
      { [ITEM_URL]: () => Response.json({}, { status: 404 }) },
    );
    await expect(find()).rejects.toMatchObject({ reason: "not-found" });
  });

  it("refuses a folder", async () => {
    const { file: _, ...folder } = ITEM_ANSWER;
    const { find } = setup(
      {},
      { [ITEM_URL]: () => Response.json({ ...folder, folder: {} }) },
    );
    await expect(find()).rejects.toMatchObject({ reason: "not-a-file" });
  });

  it.each([
    ["another folder", `/drives/${DRIVE}/root:/Someone else_3333`, DRIVE],
    [
      "the record's folder for a file in a subfolder",
      `/drives/${DRIVE}/root:/${FOLDER}`,
      DRIVE,
    ],
    [
      "another drive",
      `/drives/b!other/root:/${FOLDER}/Contracts 2026`,
      "b!other",
    ],
  ])("never returns an item Graph places in %s", async (_, path, driveId) => {
    const { find } = setup(
      {},
      {
        [ITEM_URL]: () =>
          Response.json({ ...ITEM_ANSWER, parentReference: { driveId, path } }),
      },
    );
    await expect(find()).rejects.toMatchObject({ reason: "outside-folder" });
  });

  it("refuses a file above the limit before its content is read", async () => {
    const { find, graphRequests } = setup({}, {}, CONTENT.byteLength - 1);
    const error = await find().catch((e: unknown) => e);
    expect(error).toMatchObject({ check: "document-size" });
    expect((error as Error).message).toContain(`${CONTENT.byteLength} bytes`);
    expect((error as Error).message).toContain(
      `${CONTENT.byteLength - 1} bytes`,
    );
    expect(graphRequests.map((r) => r.url)).not.toContain(CONTENT_URL);
  });
});
