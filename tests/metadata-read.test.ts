import { describe, expect, it, vi } from "vitest";
import { DataverseApiError } from "../src/errors.js";
import { outcomeOf } from "../src/server/audit.js";
import { registerAllTools } from "../src/tools/all.js";
import { createMockServer, notFound, stdio } from "./helpers.js";

const notFoundBody = (message: string) =>
  notFound(JSON.stringify({ error: { code: "0x80060888", message } }));
// A metadata read of a table that does not exist.
const TABLE_NOT_FOUND = notFoundBody(
  "Entity With Id = LogicalName='nosuchtable' does not exist.",
);
// The audit outcome of a 404 retold as "… not found".
const DATAVERSE_404 = {
  outcome: "dataverse-error",
  error: { class: "DataverseApiError", status: 404, code: "0x80060888" },
};

// The JSON of a tool result.
const parse = (result: { content: Array<{ text: string }> }) =>
  JSON.parse(result.content[0]!.text);

// The LogicalNames of a list_entities result, in its order.
const names = (result: { content: Array<{ text: string }> }) =>
  parse(result).tables.map((e: { LogicalName: string }) => e.LogicalName);

// The i-th of a run of MetadataIds.
const guid = (i: number) =>
  `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`;

const EMPTY = { tables: [], total: 0, truncated: false };

describe("list_entities filters", () => {
  it("applies the prefix client-side when no solution is set", async () => {
    // Metadata entities answer HTTP 501 to `startswith`, so the filter must not
    // reach the server. Asserting on the generated filter string is what let this
    // ship broken: the assertion agreed with the code and neither agreed with
    // Dataverse.
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [
          { LogicalName: "contoso_x" },
          { LogicalName: "account" },
          { LogicalName: "contoso_y" },
        ],
      }),
    } as any;
    registerAllTools(server, {
      client,
      entityPrefix: "contoso_",
      ...stdio(),
    });

    const result = await server.tools.get("list_entities")!.handler({});
    expect(client.get).toHaveBeenCalledTimes(1);

    const url = client.get.mock.calls[0][0] as string;
    expect(url).not.toContain("startswith");
    const qs = new URLSearchParams(url.slice(url.indexOf("?") + 1));
    expect(qs.get("$filter")).toBeNull();

    // The prefix is honoured — just on the rows that came back
    expect(names(result)).toEqual(["contoso_x", "contoso_y"]);
  });

  it("returns every table when neither filter is set", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [{ LogicalName: "account" }, { LogicalName: "contoso_x" }],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("list_entities")!.handler({});
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.content[0].text)).toEqual({
      tables: [
        { LogicalName: "account", DisplayName: null },
        { LogicalName: "contoso_x", DisplayName: null },
      ],
      total: 2,
      truncated: false,
    });
  });

  it("follows @odata.nextLink when the unfiltered read is paginated", async () => {
    // The prefix is applied to whatever comes back, so a dropped page would
    // silently shrink the result rather than fail.
    const server = createMockServer();
    const nextLink =
      "https://org.crm.dynamics.com/api/data/v9.2/EntityDefinitions?$skiptoken=page2";
    const client = {
      get: vi
        .fn()
        .mockResolvedValueOnce({
          value: [{ LogicalName: "contoso_a" }],
          "@odata.nextLink": nextLink,
        })
        .mockResolvedValueOnce({
          value: [{ LogicalName: "contoso_b" }, { LogicalName: "account" }],
        }),
    } as any;
    registerAllTools(server, {
      client,
      entityPrefix: "contoso_",
      ...stdio(),
    });

    const result = await server.tools.get("list_entities")!.handler({});
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.get.mock.calls[1][0]).toBe(nextLink);

    // A table on page 2 must survive the prefix filter
    expect(names(result)).toEqual(["contoso_a", "contoso_b"]);
  });

  it("resolves solution to entity MetadataIds and filters", async () => {
    const server = createMockServer();
    const solutionId = "11111111-1111-1111-1111-111111111111";
    const entityA = "22222222-2222-2222-2222-222222222222";
    const entityB = "33333333-3333-3333-3333-333333333333";
    const client = {
      get: vi
        .fn()
        .mockResolvedValueOnce({ value: [{ solutionid: solutionId }] })
        .mockResolvedValueOnce({
          value: [{ objectid: entityA }, { objectid: entityB }],
        })
        .mockResolvedValueOnce({
          value: [{ LogicalName: "contoso_a" }, { LogicalName: "contoso_b" }],
        }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("list_entities")!
      .handler({ solution: "MySolution" });

    expect(client.get).toHaveBeenCalledTimes(3);
    const solutionsUrl = client.get.mock.calls[0][0] as string;
    expect(solutionsUrl).toMatch(/^\/solutions\?/);
    expect(
      new URLSearchParams(
        solutionsUrl.slice(solutionsUrl.indexOf("?") + 1),
      ).get("$filter"),
    ).toBe("uniquename eq 'MySolution'");

    const componentsUrl = client.get.mock.calls[1][0] as string;
    expect(componentsUrl).toMatch(/^\/solutioncomponents\?/);
    const componentsQs = new URLSearchParams(
      componentsUrl.slice(componentsUrl.indexOf("?") + 1),
    );
    expect(componentsQs.get("$filter")).toBe(
      `_solutionid_value eq ${solutionId} and componenttype eq 1`,
    );

    const entitiesUrl = client.get.mock.calls[2][0] as string;
    expect(entitiesUrl).toMatch(/^\/EntityDefinitions\?/);
    const entitiesQs = new URLSearchParams(
      entitiesUrl.slice(entitiesUrl.indexOf("?") + 1),
    );
    expect(entitiesQs.get("$filter")).toBe(
      `(MetadataId eq ${entityA} or MetadataId eq ${entityB})`,
    );
    expect(result.content[0].text).toContain("contoso_a");
    expect(result.content[0].text).toContain("contoso_b");
  });

  it("applies prefix client-side when combined with solution (Dataverse rejects startswith+or on metadata)", async () => {
    const server = createMockServer();
    const solutionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const entityA = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const entityB = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const client = {
      get: vi
        .fn()
        .mockResolvedValueOnce({ value: [{ solutionid: solutionId }] })
        .mockResolvedValueOnce({
          value: [{ objectid: entityA }, { objectid: entityB }],
        })
        .mockResolvedValueOnce({
          value: [{ LogicalName: "contoso_a" }, { LogicalName: "account" }],
        }),
    } as any;
    registerAllTools(server, {
      client,
      entityPrefix: "contoso_",
      ...stdio(),
    });

    const result = await server.tools
      .get("list_entities")!
      .handler({ solution: "MySolution" });

    const entitiesUrl = client.get.mock.calls[2][0] as string;
    const entitiesQs = new URLSearchParams(
      entitiesUrl.slice(entitiesUrl.indexOf("?") + 1),
    );
    // prefix MUST NOT be in the OData filter — it is applied client-side
    expect(entitiesQs.get("$filter")).toBe(
      `(MetadataId eq ${entityA} or MetadataId eq ${entityB})`,
    );
    expect(result.content[0].text).toContain("contoso_a");
    expect(result.content[0].text).not.toContain("account");
  });

  it("uses default solution when parameter omitted", async () => {
    const server = createMockServer();
    const solutionId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const client = {
      get: vi
        .fn()
        .mockResolvedValueOnce({ value: [{ solutionid: solutionId }] })
        .mockResolvedValueOnce({ value: [] }),
    } as any;
    registerAllTools(server, {
      client,
      ...stdio(false),
      solutionName: "DefaultSol",
    });

    const result = await server.tools.get("list_entities")!.handler({});
    expect(client.get).toHaveBeenCalledTimes(2);
    const solutionsUrl = client.get.mock.calls[0][0] as string;
    const solutionsQs = new URLSearchParams(
      solutionsUrl.slice(solutionsUrl.indexOf("?") + 1),
    );
    expect(solutionsQs.get("$filter")).toBe("uniquename eq 'DefaultSol'");
    expect(JSON.parse(result.content[0].text)).toEqual(EMPTY);
  });

  it("empty-string solution parameter disables default solution filter", async () => {
    const server = createMockServer();
    const client = { get: vi.fn().mockResolvedValue({ value: [] }) } as any;
    registerAllTools(server, {
      client,
      ...stdio(false),
      solutionName: "DefaultSol",
    });

    await server.tools.get("list_entities")!.handler({ solution: "" });
    expect(client.get).toHaveBeenCalledTimes(1);
    const url = client.get.mock.calls[0][0] as string;
    expect(url).toMatch(/^\/EntityDefinitions/);
    expect(url).not.toContain("%24filter");
  });

  it("throws a helpful error when solution is not found", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValueOnce({ value: [] }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("list_entities")!.handler({ solution: "Missing" }),
    ).rejects.toThrow(/Solution not found: 'Missing'/);
  });

  it("returns an empty list when solution has no entity components", async () => {
    const server = createMockServer();
    const solutionId = "dddddddd-dddd-dddd-dddd-dddddddddddd";
    const client = {
      get: vi
        .fn()
        .mockResolvedValueOnce({ value: [{ solutionid: solutionId }] })
        .mockResolvedValueOnce({ value: [] }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("list_entities")!
      .handler({ solution: "Empty" });
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(JSON.parse(result.content[0].text)).toEqual(EMPTY);
  });

  it("follows @odata.nextLink when solutioncomponents is paginated", async () => {
    const server = createMockServer();
    const solutionId = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    const entityA = "11111111-2222-3333-4444-555555555555";
    const entityB = "22222222-3333-4444-5555-666666666666";
    const nextLink =
      "https://org.crm.dynamics.com/api/data/v9.2/solutioncomponents?$skiptoken=page2";
    const client = {
      get: vi
        .fn()
        .mockResolvedValueOnce({ value: [{ solutionid: solutionId }] })
        .mockResolvedValueOnce({
          value: [{ objectid: entityA }],
          "@odata.nextLink": nextLink,
        })
        .mockResolvedValueOnce({ value: [{ objectid: entityB }] })
        .mockResolvedValueOnce({ value: [] }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("list_entities")!.handler({ solution: "Paged" });

    // solutions + components page1 + components page2 + entities chunk
    expect(client.get).toHaveBeenCalledTimes(4);
    expect(client.get.mock.calls[2][0]).toBe(nextLink);

    const entitiesUrl = client.get.mock.calls[3][0] as string;
    const entitiesQs = new URLSearchParams(
      entitiesUrl.slice(entitiesUrl.indexOf("?") + 1),
    );
    expect(entitiesQs.get("$filter")).toBe(
      `(MetadataId eq ${entityA} or MetadataId eq ${entityB})`,
    );
  });

  it("chunks large MetadataId lists into multiple EntityDefinitions calls", async () => {
    const server = createMockServer();
    const solutionId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
    const ids = Array.from({ length: 120 }, (_, i) => guid(i));
    const client = {
      get: vi
        .fn()
        .mockResolvedValueOnce({ value: [{ solutionid: solutionId }] })
        .mockResolvedValueOnce({
          value: ids.map((objectid) => ({ objectid })),
        })
        .mockResolvedValue({ value: [] }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("list_entities")!.handler({ solution: "Huge" });

    // 1 solutions + 1 components + ceil(120 / 50) = 3 entity chunks = 5 total
    expect(client.get).toHaveBeenCalledTimes(5);
  });
});

describe("list_entities result", () => {
  const CAP = 500;
  // `count` tables named table_0000…, handed out in reverse order so that
  // the sort is visible.
  const name = (i: number, prefix = "table_") =>
    `${prefix}${String(i).padStart(4, "0")}`;
  const rows = (count: number, prefix = "table_") =>
    Array.from({ length: count }, (_, i) => ({
      LogicalName: name(count - 1 - i, prefix),
      EntitySetName: `${name(count - 1 - i, prefix)}s`,
    }));
  const expectCapped = (
    parsed: Record<string, unknown> & {
      tables: Array<{ LogicalName: string }>;
    },
    total: number,
    prefix = "table_",
  ) => {
    expect(parsed.tables).toHaveLength(CAP);
    expect(parsed.tables.at(0)?.LogicalName).toBe(name(0, prefix));
    expect(parsed.tables.at(CAP - 1)?.LogicalName).toBe(name(CAP - 1, prefix));
    expect(parsed.total).toBe(total);
    expect(parsed.truncated).toBe(true);
    expect(parsed.hint).toContain(`first ${CAP} of ${total}`);
    expect(parsed.hint).toMatch(/prefix/);
    expect(parsed.hint).toMatch(/solution/);
  };

  it("bounds an unfiltered call over the cap, sorted, and says it is incomplete", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({ value: rows(CAP + 234) }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const parsed = parse(await server.tools.get("list_entities")!.handler({}));
    expectCapped(parsed, CAP + 234);
    const sorted = [...parsed.tables].map((t) => t.LogicalName).sort();
    expect(
      parsed.tables.map((t: { LogicalName: string }) => t.LogicalName),
    ).toEqual(sorted);
  });

  it("bounds a prefix call over the cap", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [...rows(CAP + 1, "msdyn_"), ...rows(10, "account")],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const parsed = parse(
      await server.tools.get("list_entities")!.handler({ prefix: "msdyn_" }),
    );
    expectCapped(parsed, CAP + 1, "msdyn_");
  });

  it("bounds a solution call over the cap", async () => {
    const server = createMockServer();
    const ids = Array.from({ length: CAP + 50 }, (_, i) => guid(i));
    const all = rows(CAP + 50);
    let chunk = 0;
    const client = {
      get: vi.fn(async (url: string) => {
        if (url.startsWith("/solutions?"))
          return {
            value: [{ solutionid: "11111111-1111-1111-1111-111111111111" }],
          };
        if (url.startsWith("/solutioncomponents?"))
          return { value: ids.map((objectid) => ({ objectid })) };
        const value = all.slice(chunk * 50, chunk * 50 + 50);
        chunk++;
        return { value };
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const parsed = parse(
      await server.tools.get("list_entities")!.handler({ solution: "Big" }),
    );
    expectCapped(parsed, CAP + 50);
  });

  it("returns every table, not truncated, at the cap", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({ value: rows(CAP) }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const parsed = parse(await server.tools.get("list_entities")!.handler({}));
    expect(parsed.tables).toHaveLength(CAP);
    expect(parsed.total).toBe(CAP);
    expect(parsed.truncated).toBe(false);
    expect(parsed).not.toHaveProperty("hint");
  });

  it("flattens labels, omits an empty description and gives null for a missing display name", async () => {
    const label = (text: string) => ({
      LocalizedLabels: [
        { Label: text, LanguageCode: 1033, IsManaged: true, MetadataId: "x" },
      ],
      UserLocalizedLabel: {
        Label: text,
        LanguageCode: 1033,
        IsManaged: true,
        MetadataId: "x",
      },
    });
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [
          {
            LogicalName: "contact",
            EntitySetName: "contacts",
            DisplayName: label("Contact"),
            Description: label(
              "Person with whom a business unit has a relationship.",
            ),
          },
          {
            LogicalName: "account",
            EntitySetName: "accounts",
            DisplayName: label("Account"),
            Description: label(""),
          },
          {
            LogicalName: "bare",
            EntitySetName: "bares",
            DisplayName: { LocalizedLabels: [], UserLocalizedLabel: null },
            Description: { LocalizedLabels: [], UserLocalizedLabel: null },
          },
        ],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("list_entities")!.handler({});
    const url = client.get.mock.calls[0][0] as string;
    const qs = new URLSearchParams(url.slice(url.indexOf("?") + 1));
    expect(qs.get("$select")).toBe(
      "LogicalName,DisplayName,EntitySetName,Description",
    );
    expect(parse(result)).toEqual({
      tables: [
        {
          LogicalName: "account",
          EntitySetName: "accounts",
          DisplayName: "Account",
        },
        { LogicalName: "bare", EntitySetName: "bares", DisplayName: null },
        {
          LogicalName: "contact",
          EntitySetName: "contacts",
          DisplayName: "Contact",
          Description: "Person with whom a business unit has a relationship.",
        },
      ],
      total: 3,
      truncated: false,
    });
  });
});

describe("get_entity_metadata", () => {
  // Choice rows are keyed by the cast that should return them, mirroring how
  // Dataverse answers: a cast that does not match yields an empty collection.
  function metadataClient(
    base: Array<Record<string, unknown>>,
    byCast: Record<string, Array<Record<string, unknown>>> = {},
  ) {
    return {
      get: vi.fn(async (url: string) => {
        const cast = url.match(/Microsoft\.Dynamics\.CRM\.(\w+)/)?.[1];
        if (!cast) return { value: base };
        return { value: byCast[cast] ?? [] };
      }),
    } as any;
  }

  // The base request fails with `err`; every cast answers an empty collection.
  function baseRequestFails(err: unknown) {
    return {
      get: vi.fn(async (url: string) => {
        if (url.includes("Microsoft.Dynamics.CRM.")) return { value: [] };
        throw err;
      }),
    } as any;
  }

  const STRING_ATTR = {
    LogicalName: "name",
    AttributeType: "String",
    IsCustomAttribute: false,
  };
  const PICKLIST_ATTR = {
    LogicalName: "contoso_origin",
    AttributeType: "Picklist",
    IsCustomAttribute: true,
  };

  it("issues the base request plus one cast request per concrete choice type", async () => {
    const server = createMockServer();
    const client = metadataClient([STRING_ATTR]);
    registerAllTools(server, { client, ...stdio() });

    await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    const urls: string[] = client.get.mock.calls.map((c: unknown[]) => c[0]);
    const baseUrl = urls.find(
      (u) => !u.includes("Microsoft.Dynamics.CRM."),
    ) as string;
    const castUrls = urls.filter((u) => u.includes("Microsoft.Dynamics.CRM."));

    expect(baseUrl).toContain(
      "/EntityDefinitions(LogicalName='opportunity')/Attributes?",
    );
    // The abstract EnumAttributeMetadata cast is rejected by Dataverse with a 500,
    // so each concrete choice type must be requested on its own.
    expect(castUrls.map((u) => u.match(/CRM\.(\w+)/)![1]).sort()).toEqual([
      "MultiSelectPicklistAttributeMetadata",
      "PicklistAttributeMetadata",
      "StateAttributeMetadata",
      "StatusAttributeMetadata",
    ]);
    expect(urls.some((u) => u.includes("EnumAttributeMetadata"))).toBe(false);

    const qs = new URLSearchParams(
      castUrls[0]!.slice(castUrls[0]!.indexOf("?") + 1),
    );
    expect(qs.get("$select")).toBe("LogicalName");
    expect(qs.get("$expand")).toBe(
      "OptionSet($select=Name,IsGlobal,MetadataId,Options)",
    );
  });

  it("attaches an option_set summary to a globally-bound choice column", async () => {
    const server = createMockServer();
    const client = metadataClient([PICKLIST_ATTR], {
      PicklistAttributeMetadata: [
        {
          LogicalName: "contoso_origin",
          OptionSet: {
            Name: "contoso_origin",
            IsGlobal: true,
            MetadataId: "8f2c0000-0000-0000-0000-00000000abcd",
            Options: [{ Value: 1 }, { Value: 2 }, { Value: 3 }],
          },
        },
      ],
    });
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].option_set).toEqual({
      name: "contoso_origin",
      is_global: true,
      metadata_id: "8f2c0000-0000-0000-0000-00000000abcd",
      option_count: 3,
    });
    // The base fields are preserved alongside the new summary
    expect(parsed[0].AttributeType).toBe("Picklist");
  });

  it("reports is_global=false for a column holding a local copy", async () => {
    const server = createMockServer();
    const client = metadataClient([PICKLIST_ATTR], {
      PicklistAttributeMetadata: [
        {
          LogicalName: "contoso_origin",
          OptionSet: {
            Name: "opportunity_contoso_origin",
            IsGlobal: false,
            MetadataId: "44444444-4444-4444-4444-444444444444",
            Options: [{ Value: 1 }],
          },
        },
      ],
    });
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    expect(JSON.parse(result.content[0].text)[0].option_set.is_global).toBe(
      false,
    );
  });

  it("does not return the option values themselves, only their count", async () => {
    const server = createMockServer();
    const client = metadataClient([PICKLIST_ATTR], {
      PicklistAttributeMetadata: [
        {
          LogicalName: "contoso_origin",
          OptionSet: {
            Name: "contoso_origin",
            IsGlobal: true,
            Options: [
              { Value: 1, Label: { UserLocalizedLabel: { Label: "Website" } } },
            ],
          },
        },
      ],
    });
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    const text = result.content[0].text;
    expect(text).not.toContain("Website");
    expect(JSON.parse(text)[0].option_set.option_count).toBe(1);
  });

  it("leaves non-choice attributes without an option_set field", async () => {
    const server = createMockServer();
    const client = metadataClient([STRING_ATTR, PICKLIST_ATTR], {
      PicklistAttributeMetadata: [
        {
          LogicalName: "contoso_origin",
          OptionSet: { Name: "contoso_origin", IsGlobal: true, Options: [] },
        },
      ],
    });
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed[0]).not.toHaveProperty("option_set");
    expect(parsed[1]).toHaveProperty("option_set");
  });

  it("covers Status and State columns via the same Enum cast", async () => {
    const server = createMockServer();
    const client = metadataClient(
      [
        { LogicalName: "statecode", AttributeType: "State" },
        { LogicalName: "statuscode", AttributeType: "Status" },
      ],
      {
        StateAttributeMetadata: [
          {
            LogicalName: "statecode",
            OptionSet: {
              Name: "opportunity_statecode",
              IsGlobal: false,
              Options: [{ Value: 0 }, { Value: 1 }],
            },
          },
        ],
        StatusAttributeMetadata: [
          {
            LogicalName: "statuscode",
            OptionSet: {
              Name: "opportunity_statuscode",
              IsGlobal: false,
              Options: [{ Value: 1 }],
            },
          },
        ],
      },
    );
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed[0].option_set.option_count).toBe(2);
    expect(parsed[1].option_set.option_count).toBe(1);
  });

  it("still returns the attribute list when a cast request fails, and says so", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn(async (url: string) => {
        if (url.includes("StateAttributeMetadata")) {
          throw new Error("Dataverse API error (503): service unavailable");
        }
        if (url.includes("PicklistAttributeMetadata")) {
          return {
            value: [
              {
                LogicalName: "contoso_origin",
                OptionSet: {
                  Name: "contoso_origin",
                  IsGlobal: true,
                  Options: [{ Value: 1 }],
                },
              },
            ],
          };
        }
        if (url.includes("Microsoft.Dynamics.CRM.")) return { value: [] };
        return { value: [STRING_ATTR, PICKLIST_ATTR] };
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    // The base list survives an enrichment failure, and stays in content[0]
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toHaveLength(2);
    expect(parsed[1].option_set.is_global).toBe(true);

    // ...but the partial coverage is stated, not left to be inferred
    expect(result.content).toHaveLength(2);
    expect(result.content[1].text).toContain("INCOMPLETE");
    expect(result.content[1].text).toContain("StateAttributeMetadata");
    expect(result.content[1].text).toContain("503");
  });

  it("reports a choice column that came back without an OptionSet", async () => {
    // Dropping it would leave the column with no option_set at all, which reads
    // as "not a choice column" — an answer, and the wrong one.
    const server = createMockServer();
    const client = metadataClient([PICKLIST_ATTR], {
      PicklistAttributeMetadata: [{ LogicalName: "contoso_origin" }],
    });
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed[0]).not.toHaveProperty("option_set");

    expect(result.content).toHaveLength(2);
    expect(result.content[1].text).toContain("INCOMPLETE");
    expect(result.content[1].text).toContain("returned no OptionSet");
    expect(result.content[1].text).toContain("contoso_origin");
  });

  it("emits no warning block when every cast succeeds", async () => {
    const server = createMockServer();
    const client = metadataClient([STRING_ATTR]);
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "opportunity" });

    expect(result.content).toHaveLength(1);
  });

  it("returns labels as strings, RequiredLevel and AttributeTypeName as their values, unindented", async () => {
    const server = createMockServer();
    const client = metadataClient([
      {
        "@odata.type": "#Microsoft.Dynamics.CRM.StringAttributeMetadata",
        LogicalName: "contoso_region",
        AttributeType: "String",
        AttributeTypeName: { Value: "StringType" },
        IsCustomAttribute: true,
        DisplayName: {
          LocalizedLabels: [
            { Label: "Region", LanguageCode: 1033, MetadataId: "m1" },
          ],
          UserLocalizedLabel: {
            Label: "Region",
            LanguageCode: 1033,
            MetadataId: "m1",
          },
        },
        Description: {
          LocalizedLabels: [{ Label: "Sales region", LanguageCode: 1033 }],
          UserLocalizedLabel: null,
        },
        RequiredLevel: {
          Value: "ApplicationRequired",
          CanBeChanged: true,
          ManagedPropertyLogicalName: "canmodifyrequirementlevelsettings",
        },
      },
      {
        LogicalName: "contoso_tags",
        AttributeType: "Virtual",
        AttributeTypeName: { Value: "MultiSelectPicklistType" },
        IsCustomAttribute: true,
        DisplayName: { LocalizedLabels: [], UserLocalizedLabel: null },
        Description: { LocalizedLabels: [], UserLocalizedLabel: null },
        RequiredLevel: { Value: "None", CanBeChanged: true },
      },
    ]);
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "contoso_widget" });

    const text = result.content[0].text;
    expect(text).not.toContain("\n");
    expect(JSON.parse(text)).toEqual([
      {
        LogicalName: "contoso_region",
        AttributeType: "String",
        AttributeTypeName: "StringType",
        DisplayName: "Region",
        RequiredLevel: "ApplicationRequired",
        IsCustomAttribute: true,
        Description: "Sales region",
      },
      {
        LogicalName: "contoso_tags",
        AttributeType: "Virtual",
        AttributeTypeName: "MultiSelectPicklistType",
        DisplayName: null,
        RequiredLevel: "None",
        IsCustomAttribute: true,
      },
    ]);
  });

  // Every request the call sends, the base one and the choice casts, carries
  // the same $filter, so a warning never names a column the result leaves out.
  function filtersSent(client: { get: { mock: { calls: unknown[][] } } }) {
    return client.get.mock.calls.map((c) => {
      const url = c[0] as string;
      return new URLSearchParams(url.slice(url.indexOf("?") + 1)).get(
        "$filter",
      );
    });
  }

  it.each([
    [{}, "AttributeOf eq null"],
    [{ include_derived: false, custom_only: false }, "AttributeOf eq null"],
    [{ include_derived: true }, null],
    [
      { custom_only: true },
      "AttributeOf eq null and IsCustomAttribute eq true",
    ],
    [{ include_derived: true, custom_only: true }, "IsCustomAttribute eq true"],
  ])("with %j filters every request by %j", async (flags, filter) => {
    const server = createMockServer();
    const client = metadataClient([STRING_ATTR]);
    registerAllTools(server, { client, ...stdio() });

    await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "contact", ...flags });

    const filters = filtersSent(client);
    expect(filters.length).toBeGreaterThan(1);
    expect(new Set(filters)).toEqual(new Set([filter]));
  });

  // The create_entity timeout hints tell the agent to look for this answer.
  it("names the table when the table does not exist", async () => {
    const server = createMockServer();
    // Only the base request fails, so the test pins that its 404 is the one
    // retold.
    const client = baseRequestFails(TABLE_NOT_FOUND);
    registerAllTools(server, { client, ...stdio() });

    const error = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "nosuchtable" })
      .catch((e: unknown) => e);

    expect(error.message).toBe("Entity not found: nosuchtable");
    // The base request and the four casts; no second look at the table.
    expect(client.get).toHaveBeenCalledTimes(5);
    // Retold for the agent, logged as the Dataverse error it was.
    expect(outcomeOf(error)).toEqual(DATAVERSE_404);
  });

  it("names the table when every request 404s, as Dataverse answers", async () => {
    const server = createMockServer();
    const client = { get: vi.fn().mockRejectedValue(TABLE_NOT_FOUND) } as any;
    registerAllTools(server, { client, ...stdio() });

    const error = await server.tools
      .get("get_entity_metadata")!
      .handler({ entity_logical_name: "nosuchtable" })
      .catch((e: unknown) => e);

    expect(error.message).toBe("Entity not found: nosuchtable");
    expect(outcomeOf(error)).toEqual(DATAVERSE_404);
  });

  it("passes on a base-request error that is not a 404 unchanged", async () => {
    // Degrading is only right for the enrichment — without the base list there is
    // nothing worth returning.
    const server = createMockServer();
    const unavailable = new DataverseApiError(
      503,
      { method: "GET", url: "https://org.crm.dynamics.com/stub" },
      "unavailable",
    );
    const client = baseRequestFails(unavailable);
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools
        .get("get_entity_metadata")!
        .handler({ entity_logical_name: "account" }),
    ).rejects.toBe(unavailable);
    expect(client.get).toHaveBeenCalledTimes(5);
  });

  it("passes on a base-request error that is not a DataverseApiError unchanged", async () => {
    // Only the class and status make a missing table, not a 404 in the text.
    const server = createMockServer();
    const failure = new Error("Dataverse API error (404): table not found");
    const client = baseRequestFails(failure);
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools
        .get("get_entity_metadata")!
        .handler({ entity_logical_name: "account" }),
    ).rejects.toBe(failure);
  });

  // Escaping the quote is not enough: fetch resolves the `..` and drops the
  // rest after `#`, so this name used to read /contacts.
  it.each(["/../contacts?$select=fullname&$top=5#", "o'brien"])(
    "refuses the name %j before any request",
    async (entity_logical_name) => {
      const server = createMockServer();
      const client = metadataClient([]);
      registerAllTools(server, { client, ...stdio() });

      await expect(
        server.tools
          .get("get_entity_metadata")!
          .handler({ entity_logical_name }),
      ).rejects.toThrow(/Invalid entity logical name/);
      expect(client.get).not.toHaveBeenCalled();
    },
  );
});

describe("get_picklist_options", () => {
  it("reads a column backed by a Local OptionSet and reports is_global=false", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [
          {
            LogicalName: "contoso_stage",
            OptionSet: {
              // A local set carries an auto-generated name derived from the column
              Name: "contoso_widget_contoso_stage",
              IsGlobal: false,
              MetadataId: "11111111-1111-1111-1111-111111111111",
              Options: [
                {
                  Value: 100000000,
                  Label: {
                    UserLocalizedLabel: { Label: "Active", LanguageCode: 1033 },
                    LocalizedLabels: [{ Label: "Active", LanguageCode: 1033 }],
                  },
                },
                {
                  Value: 100000001,
                  Label: {
                    LocalizedLabels: [
                      { Label: "Inactive", LanguageCode: 1033 },
                    ],
                  },
                },
              ],
            },
          },
        ],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("get_picklist_options")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_stage",
    });

    const urls: string[] = client.get.mock.calls.map((c: unknown[]) => c[0]);
    // Dataverse rejects a cast to the abstract EnumAttributeMetadata base (HTTP 500),
    // so the lookup fans out over every concrete choice type instead — otherwise
    // Status/State/MultiSelect columns would be unreachable.
    expect(urls.map((u) => u.match(/CRM\.(\w+)/)![1]).sort()).toEqual([
      "MultiSelectPicklistAttributeMetadata",
      "PicklistAttributeMetadata",
      "StateAttributeMetadata",
      "StatusAttributeMetadata",
    ]);
    for (const u of urls) {
      expect(u).toContain(
        "/EntityDefinitions(LogicalName='contoso_widget')/Attributes/",
      );
    }
    const url = urls[0]!;
    const qs = new URLSearchParams(url.slice(url.indexOf("?") + 1));
    expect(qs.get("$filter")).toBe("LogicalName eq 'contoso_stage'");
    expect(qs.get("$select")).toBe("LogicalName");
    expect(qs.get("$expand")).toBe(
      "OptionSet($select=Name,IsGlobal,MetadataId,Options)",
    );

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual({
      option_set: {
        name: "contoso_widget_contoso_stage",
        is_global: false,
        metadata_id: "11111111-1111-1111-1111-111111111111",
      },
      options: [
        { value: 100000000, label: "Active" },
        { value: 100000001, label: "Inactive" },
      ],
    });
  });

  it("reports is_global=true and the global set's identity when a column is bound to one", async () => {
    // The scenario issue #61 exists for: values alone are identical to a local copy,
    // only the OptionSet identity distinguishes a real binding.
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [
          {
            LogicalName: "contoso_origin",
            OptionSet: {
              Name: "contoso_origin",
              IsGlobal: true,
              MetadataId: "8f2c0000-0000-0000-0000-00000000abcd",
              Options: [
                {
                  Value: 909890000,
                  Label: {
                    UserLocalizedLabel: {
                      Label: "Website",
                      LanguageCode: 1033,
                    },
                  },
                },
              ],
            },
          },
        ],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("get_picklist_options")!.handler({
      entity_logical_name: "opportunity",
      attribute_logical_name: "contoso_origin",
    });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.option_set).toEqual({
      name: "contoso_origin",
      is_global: true,
      metadata_id: "8f2c0000-0000-0000-0000-00000000abcd",
    });
    expect(parsed.options).toEqual([{ value: 909890000, label: "Website" }]);
  });

  it("drills into a Status column, which only the Status cast returns", async () => {
    const server = createMockServer();
    // Mirrors Dataverse: a cast that does not match the column's type answers with
    // an empty collection rather than an error.
    const client = {
      get: vi.fn(async (url: string) =>
        url.includes("EnforceStateTransitions")
          ? { EnforceStateTransitions: false }
          : url.includes("StatusAttributeMetadata")
            ? {
                value: [
                  {
                    LogicalName: "statuscode",
                    OptionSet: {
                      Name: "opportunity_statuscode",
                      IsGlobal: false,
                      MetadataId: "22222222-2222-2222-2222-222222222222",
                      Options: [
                        {
                          Value: 1,
                          Label: {
                            UserLocalizedLabel: {
                              Label: "In Progress",
                              LanguageCode: 1033,
                            },
                          },
                          State: 0,
                          TransitionData: null,
                        },
                      ],
                    },
                  },
                ],
              }
            : { value: [] },
      ),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("get_picklist_options")!.handler({
      entity_logical_name: "opportunity",
      attribute_logical_name: "statuscode",
    });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.options).toEqual([
      { value: 1, label: "In Progress", state: 0, transitions: null },
    ]);
    expect(parsed.option_set.name).toBe("opportunity_statuscode");
  });

  it("reads a Global OptionSet via keyed access (single-object response)", async () => {
    const server = createMockServer();
    // Dataverse returns a single OptionSetMetadata object here, NOT wrapped in { value: [...] }
    const client = {
      get: vi.fn().mockResolvedValue({
        Name: "MyGlobalSet",
        IsGlobal: true,
        MetadataId: "33333333-3333-3333-3333-333333333333",
        Options: [
          {
            Value: 1,
            Label: {
              UserLocalizedLabel: { Label: "One", LanguageCode: 1033 },
            },
          },
        ],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("get_picklist_options")!.handler({
      option_set_name: "MyGlobalSet",
    });

    const url = client.get.mock.calls[0][0] as string;
    expect(url).toContain(
      "/GlobalOptionSetDefinitions(Name='MyGlobalSet')/Microsoft.Dynamics.CRM.OptionSetMetadata",
    );
    // $filter is NOT supported on this path — must use keyed access
    const qs = new URLSearchParams(url.slice(url.indexOf("?") + 1));
    expect(qs.get("$filter")).toBeNull();
    expect(qs.get("$select")).toBe("Name,IsGlobal,MetadataId,Options");

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual({
      option_set: {
        name: "MyGlobalSet",
        is_global: true,
        metadata_id: "33333333-3333-3333-3333-333333333333",
      },
      options: [{ value: 1, label: "One" }],
    });
  });

  it("throws when the choice attribute is not found", async () => {
    const server = createMockServer();
    const client = { get: vi.fn().mockResolvedValue({ value: [] }) } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("get_picklist_options")!.handler({
        entity_logical_name: "contoso_widget",
        attribute_logical_name: "missing_attr",
      }),
    ).rejects.toThrow(
      /Choice attribute not found: contoso_widget\.missing_attr/,
    );
  });

  it("throws rather than reporting is_global=false when OptionSet is missing", async () => {
    // A row matched a cast but carries no expanded OptionSet. Defaulting it would
    // answer "local set" with full confidence on data that never arrived.
    const server = createMockServer();
    const client = {
      get: vi.fn(async (url: string) =>
        url.includes("PicklistAttributeMetadata")
          ? { value: [{ LogicalName: "contoso_stage" }] }
          : { value: [] },
      ),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("get_picklist_options")!.handler({
        entity_logical_name: "contoso_widget",
        attribute_logical_name: "contoso_stage",
      }),
    ).rejects.toThrow(
      /OptionSet metadata missing for contoso_widget\.contoso_stage/,
    );
  });

  it("propagates a failing cast instead of reporting the column as not found", async () => {
    // Swallowing the error here would turn a transient failure into a confident
    // "not a choice column" — a wrong answer rather than a failure.
    const server = createMockServer();
    const client = {
      get: vi.fn(async (url: string) => {
        if (url.includes("StatusAttributeMetadata")) {
          throw new Error("Dataverse API error (503): service unavailable");
        }
        return { value: [] };
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("get_picklist_options")!.handler({
        entity_logical_name: "contoso_widget",
        attribute_logical_name: "contoso_stage",
      }),
    ).rejects.toThrow(/503/);
  });

  it("throws a helpful error when Global OptionSet returns 404", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockRejectedValue(notFound()),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("get_picklist_options")!.handler({
        option_set_name: "Missing",
      }),
    ).rejects.toThrow(/Global OptionSet not found: 'Missing'/);
  });

  // The old check matched /\b404\b/ anywhere in the message, so a server error
  // whose body happened to mention 404 read as "not found".
  it("does not read a non-404 error that mentions 404 as not found", async () => {
    const server = createMockServer();
    const failure = new DataverseApiError(
      500,
      { method: "GET", url: "https://org.crm.dynamics.com/api/data/v9.2/stub" },
      "upstream returned 404 while resolving the plugin",
    );
    const client = { get: vi.fn().mockRejectedValue(failure) } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("get_picklist_options")!.handler({
        option_set_name: "Missing",
      }),
    ).rejects.toBe(failure);
  });

  it("returns an empty options list when the Global OptionSet has no Options", async () => {
    const server = createMockServer();
    const client = {
      get: vi
        .fn()
        .mockResolvedValue({ Name: "Empty", IsGlobal: true, Options: [] }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("get_picklist_options")!.handler({
      option_set_name: "Empty",
    });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.options).toEqual([]);
    expect(parsed.option_set.is_global).toBe(true);
  });

  it("returns null label gracefully when no localized label exists", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [
          {
            LogicalName: "contoso_stage",
            OptionSet: {
              Name: "contoso_widget_contoso_stage",
              IsGlobal: false,
              Options: [{ Value: 42, Label: { LocalizedLabels: [] } }],
            },
          },
        ],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("get_picklist_options")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_stage",
    });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.options).toEqual([{ value: 42, label: null }]);
    // MetadataId absent in the payload must degrade to null, not undefined
    expect(parsed.option_set.metadata_id).toBeNull();
  });
});

describe("get_picklist_options on a Status column", () => {
  // One request per concrete choice cast (CHOICE_ATTRIBUTE_CASTS).
  const CAST_COUNT = 4;

  // The format Dataverse returns in TransitionData, as read in the dev org.
  const matrix = (...targets: number[]) =>
    `<allowedtransitions xmlns="http://schemas.microsoft.com/crm/2009/WebServices">${targets
      .map((t) => `<allowedtransition sourcestatusid="1" tostatusid="${t}" />`)
      .join("")}</allowedtransitions>`;

  const statusOption = (
    value: number,
    state: number,
    transitionData: string | null,
  ) => ({
    Value: value,
    Label: { UserLocalizedLabel: { Label: `Reason ${value}` } },
    State: state,
    TransitionData: transitionData,
  });

  // Only the Status cast returns the row; the table answers the second request.
  function statusClient(
    options: unknown[],
    table: unknown = { EnforceStateTransitions: true },
  ) {
    return {
      get: vi.fn(async (url: string) => {
        if (url.includes("EnforceStateTransitions")) {
          if (table instanceof Error) throw table;
          return table;
        }
        return url.includes("StatusAttributeMetadata")
          ? {
              value: [
                {
                  LogicalName: "statuscode",
                  OptionSet: {
                    Name: "contoso_ticket_statuscode",
                    IsGlobal: false,
                    MetadataId: "44444444-4444-4444-4444-444444444444",
                    Options: options,
                  },
                },
              ],
            }
          : { value: [] };
      }),
    } as any;
  }

  async function read(client: any) {
    const server = createMockServer();
    registerAllTools(server, { client, ...stdio() });
    const result = await server.tools.get("get_picklist_options")!.handler({
      entity_logical_name: "contoso_ticket",
      attribute_logical_name: "statuscode",
    });
    return JSON.parse(result.content[0].text);
  }

  it("returns state and transitions per option and the table's enforcement", async () => {
    const client = statusClient([
      // Transition 1 → 3 leads to a status reason of another state.
      statusOption(1, 0, matrix(2, 3)),
      statusOption(2, 0, matrix(1)),
      // Enforcement on and no transitions: no move from here.
      statusOption(3, 1, ""),
    ]);

    const parsed = await read(client);

    expect(parsed).toEqual({
      option_set: {
        name: "contoso_ticket_statuscode",
        is_global: false,
        metadata_id: "44444444-4444-4444-4444-444444444444",
      },
      enforce_state_transitions: true,
      options: [
        { value: 1, label: "Reason 1", state: 0, transitions: [2, 3] },
        { value: 2, label: "Reason 2", state: 0, transitions: [1] },
        { value: 3, label: "Reason 3", state: 1, transitions: [] },
      ],
    });
    const urls: string[] = client.get.mock.calls.map((c: unknown[]) => c[0]);
    const tableUrl = urls.find((u) => u.includes("EnforceStateTransitions"))!;
    expect(tableUrl.slice(0, tableUrl.indexOf("?"))).toBe(
      "/EntityDefinitions(LogicalName='contoso_ticket')",
    );
    expect(
      new URLSearchParams(tableUrl.slice(tableUrl.indexOf("?") + 1)).get(
        "$select",
      ),
    ).toBe("EnforceStateTransitions");
    expect(urls).toHaveLength(CAST_COUNT + 1);
  });

  it("reads a null TransitionData and an empty matrix as [] when enforcement is on", async () => {
    const parsed = await read(
      statusClient([
        statusOption(1, 0, null),
        statusOption(2, 0, '<allowedtransitions xmlns="x"/>'),
      ]),
    );
    expect(parsed.options.map((o: any) => o.transitions)).toEqual([[], []]);
  });

  it("returns null transitions when enforcement is off, and still lists a matrix the option holds", async () => {
    const parsed = await read(
      statusClient(
        [
          statusOption(1, 0, null),
          statusOption(2, 0, ""),
          statusOption(3, 1, matrix(1)),
        ],
        { EnforceStateTransitions: false },
      ),
    );
    expect(parsed.enforce_state_transitions).toBe(false);
    expect(parsed.options.map((o: any) => o.transitions)).toEqual([
      null,
      null,
      [1],
    ]);
  });

  it("reads single quotes and spaces around = in TransitionData", async () => {
    const parsed = await read(
      statusClient([
        statusOption(
          1,
          0,
          "<allowedtransitions xmlns='x'><allowedtransition sourcestatusid = '1' tostatusid = '2'/></allowedtransitions>",
        ),
      ]),
    );
    expect(parsed.options[0].transitions).toEqual([2]);
  });

  it("skips whitespace and comments between the transitions", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const parsed = await read(
      statusClient([
        statusOption(
          1,
          0,
          '<allowedtransitions xmlns="http://schemas.microsoft.com/crm/2009/WebServices">\n  <!-- note -->\n  <allowedtransition sourcestatusid="1" tostatusid="2" />\n  <allowedtransition sourcestatusid="1" tostatusid="3" />\n</allowedtransitions>',
        ),
      ]),
    );
    expect(parsed.options[0].transitions).toEqual([2, 3]);
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  it.each([
    [
      "an unclosed tag",
      '<allowedtransitions xmlns="x"><allowedtransition tostatusid="2">',
      /Status option 1: TransitionData is not valid XML/,
    ],
    [
      "text that is not XML",
      "not xml",
      /Status option 1: TransitionData is not valid XML/,
    ],
    [
      "another root element",
      '<transitions><allowedtransition tostatusid="2"/></transitions>',
      /root element 'transitions'/,
    ],
    [
      "a non-numeric tostatusid",
      '<allowedtransitions><allowedtransition tostatusid="two"/></allowedtransitions>',
      /without a numeric tostatusid: 'two'/,
    ],
    [
      "a missing tostatusid",
      '<allowedtransitions><allowedtransition sourcestatusid="1"/></allowedtransitions>',
      /without a numeric tostatusid/,
    ],
    [
      "a child element of another name",
      '<allowedtransitions><transition tostatusid="2"/></allowedtransitions>',
      /element 'transition' under allowedtransitions/,
    ],
    [
      "an allowedtransition nested below another element",
      '<allowedtransitions><x><allowedtransition tostatusid="2"/></x></allowedtransitions>',
      /element 'x' under allowedtransitions/,
    ],
    [
      "an unquoted attribute value, which xmldom only warns about",
      "<allowedtransitions><allowedtransition tostatusid=2 /></allowedtransitions>",
      /TransitionData is not valid XML/,
    ],
    [
      "text under the root",
      "<allowedtransitions>corrupt</allowedtransitions>",
      /text or other content under allowedtransitions/,
    ],
    [
      "a CDATA section under the root",
      "<allowedtransitions><![CDATA[2]]></allowedtransitions>",
      /text or other content under allowedtransitions/,
    ],
  ])(
    "fails on %s in TransitionData instead of returning []",
    async (_, data, error) => {
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      await expect(
        read(statusClient([statusOption(1, 0, data)])),
      ).rejects.toThrow(error);
      // xmldom prints parse errors through console.error unless told not to.
      expect(stderr).not.toHaveBeenCalled();
      stderr.mockRestore();
    },
  );

  // An explicit null follows the rule above; a property that did not arrive at
  // all would otherwise read as "no move from here" on an enforced table.
  it("fails when a Status option has no TransitionData property at all", async () => {
    const { TransitionData: _, ...option } = statusOption(1, 0, null);
    await expect(read(statusClient([option]))).rejects.toThrow(
      /Status option 1: TransitionData missing/,
    );
  });

  it("fails when a Status option has no numeric State", async () => {
    const { State: _, ...option } = statusOption(1, 0, null);
    await expect(read(statusClient([option]))).rejects.toThrow(
      /Status option 1: State missing/,
    );
  });

  it("fails when the EnforceStateTransitions request fails", async () => {
    const failure = new Error("Dataverse API error (503): service unavailable");
    await expect(
      read(statusClient([statusOption(1, 0, null)], failure)),
    ).rejects.toBe(failure);
  });

  it("fails rather than guessing when EnforceStateTransitions is not a boolean", async () => {
    await expect(
      read(statusClient([statusOption(1, 0, null)], { MetadataId: "x" })),
    ).rejects.toThrow(
      /EnforceStateTransitions missing for contoso_ticket — cannot tell/,
    );
  });

  it("leaves a non-Status choice column unchanged and sends no request for the table", async () => {
    const client = {
      get: vi.fn(async (url: string) =>
        url.includes("PicklistAttributeMetadata") &&
        !url.includes("MultiSelect")
          ? {
              value: [
                {
                  LogicalName: "contoso_priority",
                  OptionSet: {
                    Name: "contoso_ticket_contoso_priority",
                    IsGlobal: false,
                    MetadataId: "55555555-5555-5555-5555-555555555555",
                    // Even if an option carried them, only a Status column reads them.
                    Options: [statusOption(1, 0, matrix(2))],
                  },
                },
              ],
            }
          : { value: [] },
      ),
    } as any;

    const parsed = await read(client);

    expect(parsed).toEqual({
      option_set: {
        name: "contoso_ticket_contoso_priority",
        is_global: false,
        metadata_id: "55555555-5555-5555-5555-555555555555",
      },
      options: [{ value: 1, label: "Reason 1" }],
    });
    expect(client.get).toHaveBeenCalledTimes(CAST_COUNT);
    for (const [url] of client.get.mock.calls) {
      expect(url).not.toContain("EnforceStateTransitions");
    }
  });

  it("sends no request for the table when reading a Global OptionSet", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        Name: "contoso_set",
        IsGlobal: true,
        Options: [
          { Value: 1, Label: { UserLocalizedLabel: { Label: "One" } } },
        ],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("get_picklist_options")!.handler({
      option_set_name: "contoso_set",
    });

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(Object.keys(JSON.parse(result.content[0].text))).toEqual([
      "option_set",
      "options",
    ]);
  });
});

describe("list_entity_keys", () => {
  it("flattens the /Keys collection and prefers UserLocalizedLabel for display_name", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [
          {
            LogicalName: "contoso_contactproviderkey",
            SchemaName: "Contoso_ContactProviderKey",
            DisplayName: {
              UserLocalizedLabel: {
                Label: "Contact+Provider",
                LanguageCode: 1033,
              },
              LocalizedLabels: [
                { Label: "Contact+Provider (en)", LanguageCode: 1033 },
              ],
            },
            KeyAttributes: ["contoso_contactid", "contoso_provider"],
            EntityKeyIndexStatus: "Active",
            MetadataId: "11111111-1111-1111-1111-111111111111",
          },
        ],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("list_entity_keys")!.handler({
      entity_logical_name: "contoso_record",
    });

    expect(client.get).toHaveBeenCalledWith(
      "/EntityDefinitions(LogicalName='contoso_record')/Keys",
    );
    expect(JSON.parse(result.content[0].text)).toEqual([
      {
        logical_name: "contoso_contactproviderkey",
        schema_name: "Contoso_ContactProviderKey",
        // UserLocalizedLabel wins over LocalizedLabels[0] when both are present —
        // Dataverse returns UserLocalizedLabel for the caller's UI language, so
        // it's what users actually see.
        display_name: "Contact+Provider",
        key_attributes: ["contoso_contactid", "contoso_provider"],
        entity_key_index_status: "Active",
        metadata_id: "11111111-1111-1111-1111-111111111111",
      },
    ]);
  });

  it("falls back to LocalizedLabels[0] when UserLocalizedLabel is absent", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockResolvedValue({
        value: [
          {
            LogicalName: "contoso_k",
            DisplayName: {
              LocalizedLabels: [{ Label: "Fallback", LanguageCode: 1033 }],
            },
            KeyAttributes: ["a"],
          },
        ],
      }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("list_entity_keys")!.handler({
      entity_logical_name: "e",
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload[0].display_name).toBe("Fallback");
  });

  it("returns an empty array when no keys are defined", async () => {
    const server = createMockServer();
    const client = { get: vi.fn().mockResolvedValue({ value: [] }) } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("list_entity_keys")!.handler({
      entity_logical_name: "e",
    });
    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });

  it("maps 404 to a friendly 'Entity not found' error", async () => {
    const server = createMockServer();
    const client = {
      get: vi.fn().mockRejectedValue(notFound()),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("list_entity_keys")!.handler({
        entity_logical_name: "missing_table",
      }),
    ).rejects.toThrow(/Entity not found: missing_table/);
  });

  it("refuses a name that is not a logical name (path traversal)", async () => {
    const server = createMockServer();
    const client = { get: vi.fn().mockResolvedValue({ value: [] }) } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("list_entity_keys")!.handler({
        entity_logical_name: "/../accounts#",
      }),
    ).rejects.toThrow(/Invalid entity logical name/);
    expect(client.get).not.toHaveBeenCalled();
  });
});

describe("get_picklist_options names", () => {
  it.each([
    [{ option_set_name: "/../accounts#" }, /Invalid option set name/],
    [
      { entity_logical_name: "account", attribute_logical_name: "x/../../y" },
      /Invalid attribute logical name/,
    ],
    [
      { entity_logical_name: "/../a#", attribute_logical_name: "b" },
      /Invalid entity logical name/,
    ],
  ])("refuses %j before any request", async (params, error) => {
    const server = createMockServer();
    const client = { get: vi.fn() } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("get_picklist_options")!.handler(params),
    ).rejects.toThrow(error);
    expect(client.get).not.toHaveBeenCalled();
  });
});

describe("get_attribute_metadata", () => {
  // Trimmed from dev-org responses to a key-addressed column with no $select;
  // the full bodies carry about 60 properties. The derived type's limits sit
  // beside the base properties, not under them.
  const label = (text: string) => ({
    LocalizedLabels: [{ Label: text, LanguageCode: 1033, IsManaged: true }],
    UserLocalizedLabel: { Label: text, LanguageCode: 1033, IsManaged: true },
  });
  const context = (entity: string, type: string) =>
    `https://org.crm.dynamics.com/api/data/v9.2/$metadata#EntityDefinitions('${entity}')/Attributes/Microsoft.Dynamics.CRM.${type}/$entity`;

  const STRING_COLUMN = {
    "@odata.context": context("contact", "StringAttributeMetadata"),
    "@odata.type": "#Microsoft.Dynamics.CRM.StringAttributeMetadata",
    MetadataId: "11111111-1111-1111-1111-111111111111",
    AttributeType: "String",
    EntityLogicalName: "contact",
    IsCustomAttribute: false,
    LogicalName: "firstname",
    SchemaName: "FirstName",
    Format: "Text",
    ImeMode: "Active",
    MaxLength: 50,
    DatabaseLength: 100,
    AttributeTypeName: { Value: "StringType" },
    DisplayName: label("First Name"),
    RequiredLevel: {
      Value: "Recommended",
      CanBeChanged: true,
      ManagedPropertyLogicalName: "canmodifyrequirementlevelsettings",
    },
    FormatName: { Value: "Text" },
  };

  const MEMO_COLUMN = {
    "@odata.context": context("lead", "MemoAttributeMetadata"),
    "@odata.type": "#Microsoft.Dynamics.CRM.MemoAttributeMetadata",
    MetadataId: "22222222-2222-2222-2222-222222222222",
    AttributeType: "Memo",
    EntityLogicalName: "lead",
    LogicalName: "description",
    Format: "TextArea",
    ImeMode: "Auto",
    MaxLength: 2000,
    AttributeTypeName: { Value: "MemoType" },
    DisplayName: label("Description"),
    FormatName: { Value: "TextArea" },
  };

  const INTEGER_COLUMN = {
    "@odata.context": context("lead", "IntegerAttributeMetadata"),
    "@odata.type": "#Microsoft.Dynamics.CRM.IntegerAttributeMetadata",
    MetadataId: "33333333-3333-3333-3333-333333333333",
    AttributeType: "Integer",
    EntityLogicalName: "lead",
    LogicalName: "numberofemployees",
    Format: "None",
    MaxValue: 1000000,
    MinValue: 0,
    AttributeTypeName: { Value: "IntegerType" },
    DisplayName: label("No. of Employees"),
  };

  async function read(
    client: { get: ReturnType<typeof vi.fn> },
    entity_logical_name: string,
    attribute_logical_name: string,
  ) {
    const server = createMockServer();
    registerAllTools(server, { client: client as any, ...stdio() });
    return server.tools
      .get("get_attribute_metadata")!
      .handler({ entity_logical_name, attribute_logical_name });
  }

  it("reads a String column by its key with no $select and returns it whole", async () => {
    const client = { get: vi.fn().mockResolvedValue(STRING_COLUMN) };

    const result = await read(client, "contact", "firstname");

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith(
      "/EntityDefinitions(LogicalName='contact')/Attributes(LogicalName='firstname')",
    );
    expect(result.content).toHaveLength(1);
    const column = JSON.parse(result.content[0].text);
    expect(column).toEqual(STRING_COLUMN);
    // The limit a write is checked against is MaxLength, not DatabaseLength.
    expect(column.MaxLength).toBe(50);
    expect(column.DatabaseLength).toBe(100);
  });

  it("returns MaxLength of a Memo column", async () => {
    const client = { get: vi.fn().mockResolvedValue(MEMO_COLUMN) };

    const result = await read(client, "lead", "description");

    const column = JSON.parse(result.content[0].text);
    expect(column).toEqual(MEMO_COLUMN);
    expect(column.MaxLength).toBe(2000);
  });

  it("returns MinValue and MaxValue of a numeric column", async () => {
    const client = { get: vi.fn().mockResolvedValue(INTEGER_COLUMN) };

    const result = await read(client, "lead", "numberofemployees");

    const column = JSON.parse(result.content[0].text);
    expect(column).toEqual(INTEGER_COLUMN);
    expect([column.MinValue, column.MaxValue]).toEqual([0, 1000000]);
  });

  // Dataverse answers a missing table and a missing column with the same 404
  // and code, and only the message differs; the table is looked up to say
  // which is missing.
  const COLUMN_NOT_FOUND = notFoundBody(
    "Navigation property Attributes With Id = LogicalName='nosuchcolumn' does not exist on Metadata Entity with ID = LogicalName='lead'",
  );
  const TABLE_CHECK_NOT_FOUND = notFoundBody(
    "EntityMetadata With Id = LogicalName='nosuchtable' does not exist.",
  );

  it("names the column when the table exists and the column does not", async () => {
    const client = {
      get: vi
        .fn()
        .mockRejectedValueOnce(COLUMN_NOT_FOUND)
        .mockResolvedValueOnce({ LogicalName: "lead" }),
    };

    const error = await read(client, "lead", "nosuchcolumn").catch((e) => e);
    expect(error.message).toBe("Attribute not found: lead.nosuchcolumn");
    expect(client.get).toHaveBeenLastCalledWith(
      "/EntityDefinitions(LogicalName='lead')?$select=LogicalName",
    );
    // Retold for the agent, logged as the Dataverse error it was.
    expect(outcomeOf(error)).toEqual(DATAVERSE_404);
  });

  it("names the table when the table does not exist", async () => {
    const client = {
      get: vi
        .fn()
        .mockRejectedValueOnce(TABLE_NOT_FOUND)
        .mockRejectedValueOnce(TABLE_CHECK_NOT_FOUND),
    };

    const error = await read(client, "nosuchtable", "firstname").catch(
      (e) => e,
    );
    expect(error.message).toBe("Entity not found: nosuchtable");
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(outcomeOf(error)).toEqual(DATAVERSE_404);
  });

  it("names the column when the table lookup fails for another reason", async () => {
    // Only a 404 proves the table missing; an unknown answer keeps the
    // column as the one not found.
    const client = {
      get: vi
        .fn()
        .mockRejectedValueOnce(COLUMN_NOT_FOUND)
        .mockRejectedValueOnce(
          new DataverseApiError(
            503,
            { method: "GET", url: "https://org.crm.dynamics.com/stub" },
            "unavailable",
          ),
        ),
    };

    await expect(read(client, "lead", "nosuchcolumn")).rejects.toThrow(
      "Attribute not found: lead.nosuchcolumn",
    );
  });

  it("passes on an error that is not a 404 without a second request", async () => {
    const denied = new DataverseApiError(
      403,
      { method: "GET", url: "https://org.crm.dynamics.com/stub" },
      "denied",
    );
    const client = { get: vi.fn().mockRejectedValue(denied) };

    await expect(read(client, "lead", "description")).rejects.toBe(denied);
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["/../contacts?$top=5#", "firstname", /Invalid entity logical name/],
    ["contact", "x')/../../y", /Invalid attribute logical name/],
    ["o'brien", "firstname", /Invalid entity logical name/],
  ])("refuses %j.%j before any request", async (entity, attribute, error) => {
    const client = { get: vi.fn() };

    await expect(read(client, entity, attribute)).rejects.toThrow(error);
    expect(client.get).not.toHaveBeenCalled();
  });
});
