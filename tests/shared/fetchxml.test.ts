import { describe, expect, it, vi } from "vitest";
import type { DataverseClient } from "../../src/client.js";
import {
  type FetchCondition,
  type FetchQuery,
  runFetchXml,
} from "../../src/tools/shared/fetchxml.js";
import { fetchXmlOf } from "../helpers.js";

/** The FetchXML that runFetchXml sends for a query. */
async function toFetchXml(query: FetchQuery): Promise<string> {
  const client = { request: vi.fn(async (_path: string) => ({ value: [] })) };
  await runFetchXml(client as unknown as DataverseClient, "accounts", query);
  return fetchXmlOf(client.request.mock.calls[0]![0]);
}

describe("the FetchXML of a query", () => {
  it("has the attributes, order, filter and join of the query", async () => {
    expect(
      await toFetchXml({
        entity: "sharepointdocument",
        attributes: ["fullname", "modified"],
        conditions: [{ attribute: "isrecursivefetch", value: "1" }],
        links: [
          {
            entity: "lead",
            from: "leadid",
            to: "regardingobjectid",
            conditions: [{ attribute: "leadid", value: "x" }],
          },
        ],
        order: [{ attribute: "modified", descending: true }],
        count: 100,
        totalCount: true,
      }),
    ).toBe(
      '<fetch count="100" returntotalrecordcount="true">' +
        '<entity name="sharepointdocument">' +
        '<attribute name="fullname"/><attribute name="modified"/>' +
        '<order attribute="modified" descending="true"/>' +
        '<filter type="and"><condition attribute="isrecursivefetch" operator="eq" value="1"/></filter>' +
        '<link-entity name="lead" from="leadid" to="regardingobjectid" link-type="inner">' +
        '<filter type="and"><condition attribute="leadid" operator="eq" value="x"/></filter>' +
        "</link-entity></entity></fetch>",
    );
  });

  it("leaves out what the query does not set", async () => {
    expect(await toFetchXml({ entity: "account", attributes: ["name"] })).toBe(
      '<fetch><entity name="account"><attribute name="name"/></entity></fetch>',
    );
  });

  // A value that closed the attribute would add conditions of its own.
  // XML reads a literal tab or line break in an attribute as a space.
  it("keeps tabs and line breaks of a value as character references", async () => {
    const xml = await toFetchXml({
      entity: "account",
      attributes: ["name"],
      conditions: [{ attribute: "name", value: "a\tb\nc\rd" }],
    });
    expect(xml).toContain('value="a&#x9;b&#xA;c&#xD;d"');
  });

  it("escapes condition values", async () => {
    const xml = await toFetchXml({
      entity: "account",
      attributes: ["name"],
      conditions: [
        {
          attribute: "name",
          value: `a"/><condition attribute="x" operator="eq" value='&<>`,
        },
      ],
    });
    expect(xml).toContain(
      'value="a&quot;/&gt;&lt;condition attribute=&quot;x&quot; operator=&quot;eq&quot; value=&apos;&amp;&lt;&gt;"',
    );
    expect(xml.match(/<condition /g)).toHaveLength(1);
  });

  it.each([
    ["entity", { entity: "lead x", attributes: ["a"] }],
    ["attribute", { entity: "lead", attributes: ['a"/>'] }],
    [
      "order attribute",
      {
        entity: "lead",
        attributes: ["a"],
        order: [{ attribute: "a b", descending: false }],
      },
    ],
    [
      "joined table",
      {
        entity: "lead",
        attributes: ["a"],
        links: [{ entity: "<x>", from: "a", to: "b", conditions: [] }],
      },
    ],
    [
      "alias",
      {
        entity: "lead",
        attributes: [{ name: "a", alias: 'n"/>', aggregate: "sum" }],
        aggregate: true,
      },
    ],
    [
      "order alias",
      {
        entity: "lead",
        attributes: [{ name: "a", alias: "n", aggregate: "sum" }],
        aggregate: true,
        order: [{ alias: "n x", descending: false }],
      },
    ],
  ])("refuses a %s that is not a logical name", async (_what, query) => {
    await expect(toFetchXml(query as FetchQuery)).rejects.toThrow(
      /Invalid FetchXML name/,
    );
  });
});

describe("the FetchXML of an aggregate query", () => {
  it("has the aggregates, groups with date grouping, and order by alias", async () => {
    expect(
      await toFetchXml({
        entity: "invoice",
        aggregate: true,
        attributes: [
          { name: "duedate", alias: "y", groupby: true, dategrouping: "year" },
          { name: "duedate", alias: "m", groupby: true, dategrouping: "month" },
          { name: "statuscode", alias: "status", groupby: true },
          { name: "invoiceid", alias: "n", aggregate: "count" },
          { name: "totalamount", alias: "due", aggregate: "sum" },
        ],
        order: [
          { alias: "y", descending: false },
          { alias: "due", descending: true },
        ],
      }),
    ).toBe(
      '<fetch aggregate="true"><entity name="invoice">' +
        '<attribute name="duedate" groupby="true" dategrouping="year" alias="y"/>' +
        '<attribute name="duedate" groupby="true" dategrouping="month" alias="m"/>' +
        '<attribute name="statuscode" groupby="true" alias="status"/>' +
        '<attribute name="invoiceid" aggregate="count" alias="n"/>' +
        '<attribute name="totalamount" aggregate="sum" alias="due"/>' +
        '<order alias="y" descending="false"/>' +
        '<order alias="due" descending="true"/>' +
        "</entity></fetch>",
    );
  });

  it.each(["count", "countcolumn", "sum", "avg", "min", "max"] as const)(
    "writes the %s aggregate",
    async (fn) => {
      expect(
        await toFetchXml({
          entity: "invoice",
          aggregate: true,
          attributes: [{ name: "totalamount", alias: "v", aggregate: fn }],
        }),
      ).toContain(
        `<attribute name="totalamount" aggregate="${fn}" alias="v"/>`,
      );
    },
  );

  it.each(["year", "quarter", "month", "week", "day"] as const)(
    "writes the %s date grouping",
    async (date) => {
      expect(
        await toFetchXml({
          entity: "invoice",
          aggregate: true,
          attributes: [
            { name: "duedate", alias: "d", groupby: true, dategrouping: date },
          ],
        }),
      ).toContain(
        `<attribute name="duedate" groupby="true" dategrouping="${date}" alias="d"/>`,
      );
    },
  );

  it("refuses an aggregate, a date grouping or an operator it does not know", async () => {
    const base = { entity: "invoice", aggregate: true };
    await expect(
      toFetchXml({
        ...base,
        attributes: [
          { name: "a", alias: "v", aggregate: "median" as unknown as "sum" },
        ],
      }),
    ).rejects.toThrow(/Unsupported FetchXML aggregate/);
    await expect(
      toFetchXml({
        ...base,
        attributes: [
          {
            name: "a",
            alias: "v",
            groupby: true,
            dategrouping: "fiscal-year" as unknown as "year",
          },
        ],
      }),
    ).rejects.toThrow(/Unsupported FetchXML date grouping/);
    await expect(
      toFetchXml({
        entity: "invoice",
        attributes: ["a"],
        conditions: [
          { attribute: "a", operator: "like" as unknown as "eq", value: "x" },
        ],
      }),
    ).rejects.toThrow(/Unsupported FetchXML operator/);
  });
});

describe("the conditions of a query", () => {
  const conditionOf = async (condition: FetchCondition) =>
    (
      await toFetchXml({
        entity: "invoice",
        attributes: ["name"],
        conditions: [condition],
      })
    ).replace(/^.*<filter type="and">|<\/filter>.*$/g, "");

  it.each(["eq", "ne", "lt", "le", "gt", "ge"] as const)(
    "writes %s with its value",
    async (operator) => {
      expect(
        await conditionOf({ attribute: "totalamount", operator, value: "10" }),
      ).toBe(
        `<condition attribute="totalamount" operator="${operator}" value="10"/>`,
      );
    },
  );

  it("writes in with a value element each, escaped", async () => {
    expect(
      await conditionOf({
        attribute: "statuscode",
        operator: "in",
        values: ["1", "<2>"],
      }),
    ).toBe(
      '<condition attribute="statuscode" operator="in"><value>1</value><value>&lt;2&gt;</value></condition>',
    );
  });

  it("refuses in with no values", async () => {
    await expect(
      conditionOf({ attribute: "statuscode", operator: "in", values: [] }),
    ).rejects.toThrow(/at least one value/);
  });

  it.each(["null", "not-null"] as const)(
    "writes %s with no value",
    async (operator) => {
      expect(await conditionOf({ attribute: "paidon", operator })).toBe(
        `<condition attribute="paidon" operator="${operator}"/>`,
      );
    },
  );
});

describe("runFetchXml with moreRecords", () => {
  it("asks for morerecords and reads it, false when Dataverse leaves it out", async () => {
    const more = {
      request: vi.fn(async () => ({
        "@Microsoft.Dynamics.CRM.morerecords": true,
        value: [],
      })),
    };
    const none = { request: vi.fn(async () => ({ value: [] })) };
    const query = {
      entity: "account",
      attributes: ["name"],
      moreRecords: true,
    };
    expect(
      await runFetchXml(more as unknown as DataverseClient, "accounts", query),
    ).toEqual({ rows: [], moreRecords: true });
    expect(
      await runFetchXml(none as unknown as DataverseClient, "accounts", query),
    ).toEqual({ rows: [], moreRecords: false });
    expect(more.request.mock.calls[0]).toEqual([
      expect.any(String),
      {
        headers: {
          Prefer:
            'odata.include-annotations="Microsoft.Dynamics.CRM.morerecords"',
        },
      },
    ]);
  });

  it("leaves it out when not asked", async () => {
    const c = {
      request: vi.fn(async () => ({
        "@Microsoft.Dynamics.CRM.morerecords": true,
        value: [],
      })),
    };
    expect(
      await runFetchXml(c as unknown as DataverseClient, "accounts", {
        entity: "account",
        attributes: ["name"],
      }),
    ).toEqual({ rows: [] });
  });
});

describe("runFetchXml with formatted values", () => {
  it("asks for formatted values when the query wants them", async () => {
    const c = { request: vi.fn(async () => ({ value: [] })) };
    await runFetchXml(c as unknown as DataverseClient, "accounts", {
      entity: "account",
      attributes: ["name"],
      formattedValues: true,
    });
    expect(c.request.mock.calls[0]).toEqual([
      expect.any(String),
      {
        headers: {
          Prefer:
            'odata.include-annotations="OData.Community.Display.V1.FormattedValue"',
        },
      },
    ]);
  });
});

describe("runFetchXml", () => {
  function client(page: unknown) {
    return { request: vi.fn(async () => page) };
  }

  it("sends the query encoded in the fetchXml parameter and reads the rows", async () => {
    const c = client({ value: [{ name: "Contoso" }] });
    const result = await runFetchXml(
      c as unknown as DataverseClient,
      "accounts",
      { entity: "account", attributes: ["name"] },
    );
    expect(result).toEqual({ rows: [{ name: "Contoso" }] });
    const [path, options] = c.request.mock.calls[0] as unknown as [
      string,
      unknown,
    ];
    expect(path).toBe(
      `/accounts?fetchXml=${encodeURIComponent('<fetch><entity name="account"><attribute name="name"/></entity></fetch>')}`,
    );
    expect(options).toEqual({});
  });

  // Recorded: without the Prefer header, the response carries no count.
  it("asks for the total count annotations and reads them", async () => {
    const c = client({
      "@odata.count": 5,
      "@Microsoft.Dynamics.CRM.totalrecordcount": 22,
      "@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded": false,
      value: [],
    });
    const result = await runFetchXml(
      c as unknown as DataverseClient,
      "accounts",
      { entity: "account", attributes: ["name"], count: 5, totalCount: true },
    );
    expect(result).toEqual({ rows: [], totalCount: 22 });
    expect(c.request.mock.calls[0]).toEqual([
      expect.any(String),
      {
        headers: {
          Prefer:
            'odata.include-annotations="Microsoft.Dynamics.CRM.totalrecordcount,Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded"',
        },
      },
    ]);
  });

  it("says when more rows match than Dataverse counts", async () => {
    const c = client({
      "@Microsoft.Dynamics.CRM.totalrecordcount": 5000,
      "@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded": true,
      value: [],
    });
    expect(
      await runFetchXml(c as unknown as DataverseClient, "accounts", {
        entity: "account",
        attributes: ["name"],
        totalCount: true,
      }),
    ).toEqual({ rows: [], totalCount: 5000, totalCountExceeded: true });
  });

  // The entity set goes into the path, so it is checked like a tool's.
  it("refuses an entity set that is not a plain name, before any request", async () => {
    const c = client({ value: [] });
    await expect(
      runFetchXml(c as unknown as DataverseClient, "accounts/../WhoAmI", {
        entity: "account",
        attributes: ["name"],
      }),
    ).rejects.toThrow(/Invalid entity set name/);
    expect(c.request).not.toHaveBeenCalled();
  });

  // Dataverse answers -1 when the count was not computed.
  it("ignores a count of -1", async () => {
    const c = client({
      "@Microsoft.Dynamics.CRM.totalrecordcount": -1,
      value: [],
    });
    expect(
      await runFetchXml(c as unknown as DataverseClient, "accounts", {
        entity: "account",
        attributes: ["name"],
        totalCount: true,
      }),
    ).toEqual({ rows: [] });
  });
});
