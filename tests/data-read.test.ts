import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ZodType } from "zod";
import type { DataverseAuth } from "../src/auth.js";
import { DataverseClient } from "../src/client.js";
import type { PageSizeSettings } from "../src/config.js";
import { RefusedError } from "../src/errors.js";
import type { HttpRequest } from "../src/http.js";
import { registerDataReadTools } from "../src/tools/data-read.js";
import { EntitySetCatalog } from "../src/tools/shared/paths.js";
import { createMockServer, GUID } from "./helpers.js";

function readTools(client: unknown, entitySets?: EntitySetCatalog) {
  const server = createMockServer();
  registerDataReadTools(server, {
    client: client as DataverseClient,
    entitySets,
  });
  return server.tools;
}

describe("path arguments of the read tools", () => {
  it.each(["accounts/../WhoAmI", "accounts(1)", "accounts?$top=1"])(
    "query_records refuses the entity set %j",
    async (entity_set) => {
      const client = { get: vi.fn() };
      await expect(
        readTools(client).get("query_records")!.handler({ entity_set }),
      ).rejects.toThrow(/Invalid entity set name/);
      expect(client.get).not.toHaveBeenCalled();
    },
  );

  it("get_record refuses an id that is not a GUID", async () => {
    const client = { get: vi.fn() };
    await expect(
      readTools(client)
        .get("get_record")!
        .handler({
          entity_set: "accounts",
          id: `${GUID})/../contacts(${GUID}`,
        }),
    ).rejects.toThrow(/Invalid record id/);
    expect(client.get).not.toHaveBeenCalled();
  });
});

describe("EntitySetCatalog", () => {
  function metadataClient(known: string[]) {
    return {
      get: vi.fn(async (path: string) => {
        const filter = new URLSearchParams(
          path.slice(path.indexOf("?") + 1),
        ).get("$filter");
        const name = /EntitySetName eq '(.*)'$/.exec(filter ?? "")?.[1];
        return {
          value: known
            .filter((n) => n === name)
            .map((n) => ({ EntitySetName: n })),
        };
      }),
    };
  }

  // A plain name in the first segment can be an unbound function: without
  // the catalog, query_records would call WhoAmI.
  it("keeps query_records from calling a function by its name", async () => {
    const client = metadataClient(["accounts"]);
    const tools = readTools(
      client,
      new EntitySetCatalog(client as unknown as DataverseClient),
    );
    await expect(
      tools.get("query_records")!.handler({ entity_set: "WhoAmI" }),
    ).rejects.toThrow("Unknown entity set: 'WhoAmI'");
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get.mock.calls[0]![0]).toMatch(/^\/EntityDefinitions\?/);
  });

  it("looks a found entity set up once, and a missing one each time", async () => {
    const client = metadataClient(["accounts"]);
    const catalog = new EntitySetCatalog(client as unknown as DataverseClient);

    await catalog.assertExists("accounts");
    await catalog.assertExists("accounts");
    expect(client.get).toHaveBeenCalledTimes(1);

    await expect(catalog.assertExists("Accounts")).rejects.toThrow(/Unknown/);
    await expect(catalog.assertExists("Accounts")).rejects.toThrow(/Unknown/);
    expect(client.get).toHaveBeenCalledTimes(3);
  });

  // The server builds a catalog per request, on that call's client, so the
  // lookup is counted for the call; the names found are shared by the calls
  // of one Dataverse user (#78, #203).
  it("shares the names found between catalogs given the same set", async () => {
    const client = metadataClient(["accounts"]);
    const known = new Set<string>();
    const asClient = client as unknown as DataverseClient;

    await new EntitySetCatalog(asClient, known).assertExists("accounts");
    await new EntitySetCatalog(asClient, known).assertExists("accounts");
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  // list_record_documents' table lookup is its check (#203).
  it("finds a table each time it is asked, and remembers the name found", async () => {
    const client = metadataClient(["accounts"]);
    const catalog = new EntitySetCatalog(client as unknown as DataverseClient);

    expect(await catalog.lookUp("accounts", "EntitySetName")).toEqual({
      EntitySetName: "accounts",
    });
    expect(await catalog.lookUp("accounts", "EntitySetName")).toBeDefined();
    expect(await catalog.lookUp("WhoAmI", "EntitySetName")).toBeUndefined();
    expect(client.get).toHaveBeenCalledTimes(3);

    await catalog.assertExists("accounts");
    await expect(catalog.assertExists("WhoAmI")).rejects.toThrow(/Unknown/);
    expect(client.get).toHaveBeenCalledTimes(4);
  });
});

// #193: pages, the cursor, and the limits on top and page_size.
describe("query_records paging", () => {
  const ORG = "https://org.crm.dynamics.com";
  const BASE = `${ORG}/api/data/v9.2`;
  const KEY = "cursor-key-for-tests-0123456789abcdef";

  /** A real client over a fake Dataverse that answers each request in turn. */
  function paged(pages: Array<{ value: unknown[]; next?: string }>) {
    const requests: HttpRequest[] = [];
    const auth = { getToken: async () => "token" } as unknown as DataverseAuth;
    const client = new DataverseClient(auth, ORG, {
      executor: {
        execute: async (request) => {
          requests.push(request);
          const page = pages[requests.length - 1];
          if (!page) throw new Error("no more pages in this test");
          return {
            status: 200,
            headers: new Headers(),
            body: JSON.stringify({
              value: page.value,
              ...(page.next && { "@odata.nextLink": page.next }),
            }),
          };
        },
      },
    });
    return { client, requests };
  }

  function queryTool(
    client: DataverseClient,
    pageSize?: PageSizeSettings,
    entitySets?: EntitySetCatalog,
  ) {
    const server = createMockServer();
    registerDataReadTools(server, {
      client,
      cursorKey: KEY,
      ...(pageSize && { pageSize }),
      ...(entitySets && { entitySets }),
    });
    return server.tools.get("query_records")!;
  }

  async function query(tool: ReturnType<typeof queryTool>, args: object) {
    const result = await tool.handler(args);
    return JSON.parse(result.content[0].text) as {
      records: unknown[];
      more: boolean | "unknown";
      cursor?: string;
    };
  }

  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ name: `row ${i}` }));

  it("returns one page as an object, with more false and no cursor", async () => {
    const { client, requests } = paged([{ value: rows(2) }]);
    expect(
      await query(queryTool(client), {
        entity_set: "accounts",
        select: "name",
      }),
    ).toEqual({ records: rows(2), more: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`${BASE}/accounts?%24select=name`);
  });

  it("sends the default page size when neither top nor page_size is given", async () => {
    const { client, requests } = paged([{ value: [] }]);
    await query(queryTool(client, { default: 50, max: 200 }), {
      entity_set: "accounts",
    });
    expect(requests[0]!.headers.Prefer).toBe("odata.maxpagesize=50");
  });

  it("sends 5000 when no page sizes are passed, as on stdio", async () => {
    const { client, requests } = paged([{ value: [] }]);
    await query(queryTool(client), { entity_set: "accounts" });
    expect(requests[0]!.headers.Prefer).toBe("odata.maxpagesize=5000");
  });

  it("follows several pages through the cursor, with the first call's page size", async () => {
    const next2 = `${BASE}/accounts?$filter=name%20eq%20'x'&$skiptoken=%3Ccookie%20pagenumber=%222%22/%3E`;
    const next3 = `${BASE}/accounts?$filter=name%20eq%20'x'&$skiptoken=%3Ccookie%20pagenumber=%223%22/%3E`;
    const { client, requests } = paged([
      { value: rows(2), next: next2 },
      { value: rows(2), next: next3 },
      { value: rows(1) },
    ]);
    const tool = queryTool(client);

    const first = await query(tool, {
      entity_set: "accounts",
      filter: "name eq 'x'",
      page_size: 2,
    });
    expect(first).toMatchObject({ more: true, cursor: expect.any(String) });
    const second = await query(tool, {
      entity_set: "accounts",
      cursor: first.cursor,
    });
    expect(second).toMatchObject({ more: true, cursor: expect.any(String) });
    const third = await query(tool, {
      entity_set: "accounts",
      cursor: second.cursor,
    });
    expect(third).toEqual({ records: rows(1), more: false });

    // The next links reach Dataverse unchanged, on the configured host.
    expect(requests.map((r) => r.url)).toEqual([
      `${BASE}/accounts?%24filter=name+eq+%27x%27`,
      next2,
      next3,
    ]);
    expect(requests.map((r) => r.headers.Prefer)).toEqual([
      "odata.maxpagesize=2",
      "odata.maxpagesize=2",
      "odata.maxpagesize=2",
    ]);
  });

  it("does not put the org URL in the cursor", async () => {
    const { client } = paged([
      { value: rows(1), next: `${BASE}/accounts?$skiptoken=abc` },
    ]);
    const { cursor } = await query(queryTool(client), {
      entity_set: "accounts",
      page_size: 1,
    });
    const [payload, signature] = cursor!.split(".");
    expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const decoded = Buffer.from(payload!, "base64url").toString("utf8");
    expect(decoded).not.toContain("org.crm.dynamics.com");
    expect(JSON.parse(decoded)).toEqual({
      path: "/accounts?$skiptoken=abc",
      pageSize: 1,
      chain: expect.stringMatching(/^[0-9a-f]{16}$/),
      page: 2,
    });
  });

  it("issues no cursor for a next link outside the configured environment", async () => {
    const { client } = paged([
      { value: rows(1), next: "https://evil.example/api/data/v9.2/accounts?x" },
    ]);
    await expect(
      query(queryTool(client), { entity_set: "accounts", page_size: 1 }),
    ).rejects.toThrow(/outside the configured environment/);
  });

  const fieldsOf = (fields: Record<string, unknown>) => ({
    path: "/accounts?$skiptoken=abc",
    pageSize: 10,
    chain: "0123456789abcdef",
    page: 2,
    ...fields,
  });
  const base64url = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = (payload: string, key = KEY) =>
    `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
  /** A cursor this server could have issued, with any fields. */
  const cursorOf = (fields: Record<string, unknown>) =>
    signed(base64url(fieldsOf(fields)));
  // What an agent can make without the key.
  const forged = (fields: Record<string, unknown>) =>
    `${base64url(fieldsOf(fields))}.${"A".repeat(43)}`;
  const genuine = cursorOf({});

  it.each([
    ["another entity set", cursorOf({ path: "/contacts?$skiptoken=abc" })],
    [
      "an entity set that only starts the same",
      cursorOf({ path: "/accountsx?$skiptoken=abc" }),
    ],
    ["a path into a record", cursorOf({ path: "/accounts(1)/x?y" })],
    ["no query", cursorOf({ path: "/accounts" })],
    ["an absolute URL", cursorOf({ path: "https://evil.example/accounts?x" })],
    ["a page size above the maximum", cursorOf({ pageSize: 5001 })],
    ["a bad chain", cursorOf({ chain: "x" })],
    ["page 1", cursorOf({ page: 1 })],
    ["an extra field", cursorOf({ url: "https://evil.example" })],
    ["characters outside base64url", "not a cursor!"],
    ["no JSON in it", signed(Buffer.from("{").toString("base64url"))],
    // #193, P1 from review: a forged cursor sent a FetchXML query to a
    // table another tool guards.
    [
      "a forged FetchXML query",
      forged({
        path: `/accounts?fetchXml=${encodeURIComponent("<fetch><entity name='account'/></fetch>")}`,
      }),
    ],
    ["no signature", base64url(fieldsOf({}))],
    [
      "another key's signature",
      signed(base64url(fieldsOf({})), "x".repeat(32)),
    ],
    [
      "a payload changed after signing",
      `${base64url(fieldsOf({ pageSize: 11 }))}.${genuine.split(".")[1]}`,
    ],
    ["a cut signature", genuine.slice(0, -1)],
    ["the old unsigned format", base64url(fieldsOf({}))],
  ])("refuses a cursor with %s before any request", async (_, cursor) => {
    const { client, requests } = paged([]);
    const lookups = { get: vi.fn() };
    const tool = queryTool(
      client,
      undefined,
      new EntitySetCatalog(lookups as unknown as DataverseClient),
    );
    const error = await tool
      .handler({ entity_set: "accounts", cursor })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RefusedError);
    expect((error as RefusedError).check).toBe("cursor");
    // The message quotes no part of the cursor.
    expect((error as RefusedError).message).not.toContain("skiptoken");
    expect(requests).toHaveLength(0);
    expect(lookups.get).not.toHaveBeenCalled();
  });

  it("checks a cursor's entity set like a fresh call's", async () => {
    const { client, requests } = paged([]);
    await expect(
      queryTool(client).handler({
        entity_set: "accounts/../WhoAmI",
        cursor: cursorOf({ path: "/accounts/../WhoAmI?x" }),
      }),
    ).rejects.toThrow(/Invalid entity set name/);
    expect(requests).toHaveLength(0);
  });

  it.each([
    [3, false],
    [2, "unknown"],
  ])("with top %d over 2 records, more is %j", async (top, more) => {
    const { client, requests } = paged([{ value: rows(2) }]);
    expect(
      await query(queryTool(client), { entity_set: "accounts", top }),
    ).toEqual({ records: rows(2), more });
    expect(requests[0]!.url).toBe(`${BASE}/accounts?%24top=${top}`);
    expect(requests[0]!.headers.Prefer).toBeUndefined();
  });

  it("with top and a next link anyway, more is unknown and there is no cursor", async () => {
    const { client } = paged([
      { value: rows(2), next: `${BASE}/accounts?$skiptoken=abc` },
    ]);
    expect(
      await query(queryTool(client), { entity_set: "accounts", top: 10 }),
    ).toEqual({ records: rows(2), more: "unknown" });
  });

  describe("input validation", () => {
    const schema = queryTool(paged([]).client, { default: 50, max: 200 })
      .inputSchema as ZodType;
    const issues = (args: object) => {
      const result = schema.safeParse({ entity_set: "accounts", ...args });
      return result.success
        ? []
        : result.error.issues.map((i) => [i.path.join("."), i.message]);
    };

    it("passes top and page_size within the maximum", () => {
      expect(issues({ top: 200 })).toEqual([]);
      expect(issues({ page_size: 1 })).toEqual([]);
    });

    it.each(["top", "page_size"])("refuses %s above the maximum", (field) => {
      expect(issues({ [field]: 201 })).toEqual([
        [field, expect.stringContaining("200")],
      ]);
    });

    it("refuses top with page_size, naming both", () => {
      expect(issues({ top: 10, page_size: 10 })).toEqual([
        ["page_size", expect.stringMatching(/^top and page_size/)],
      ]);
    });

    it.each(["select", "filter", "orderby", "expand", "top", "page_size"])(
      "refuses cursor with %s, naming it",
      (field) => {
        const value = field === "top" || field === "page_size" ? 5 : "x";
        expect(issues({ cursor: "abc", [field]: value })).toEqual([
          [
            field,
            `cursor cannot be used with ${field}: the query is already in the cursor. Pass only entity_set and cursor.`,
          ],
        ]);
      },
    );
  });
});
