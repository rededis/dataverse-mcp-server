import { describe, expect, it, vi } from "vitest";
import type { ZodType } from "zod";
import type { DataverseClient } from "../src/client.js";
import {
  DataverseApiError,
  ExplainedDataverseError,
  RefusedError,
} from "../src/errors.js";
import { registerDataReadTools } from "../src/tools/data-read.js";
import { createMockServer, fetchXmlOf } from "./helpers.js";

// aggregate_records (#212). Tables, columns and values are invented.

const FORMATTED = "OData.Community.Display.V1.FormattedValue";
const MORE_RECORDS = "Microsoft.Dynamics.CRM.morerecords";

interface Attribute {
  LogicalName: string;
  AttributeType: string;
}

/**
 * A client whose metadata has one table, `invoices` (logical name invoice,
 * primary id invoiceid), with the given column types, and whose FetchXML
 * query answers `rows` or throws `error`.
 */
function fakeClient(
  opts: {
    rows?: unknown[];
    error?: unknown;
    attributes?: Attribute[];
    moreRecords?: boolean;
  } = {},
) {
  return {
    get: vi.fn(async (path: string) => {
      const set = /EntitySetName eq '(\w+)'/.exec(decodeURIComponent(path));
      if (set?.[1] !== "invoices") return { value: [] };
      return {
        value: [
          {
            EntitySetName: "invoices",
            LogicalName: "invoice",
            PrimaryIdAttribute: "invoiceid",
            ...(path.includes("$expand=") && {
              Attributes: opts.attributes ?? [],
            }),
          },
        ],
      };
    }),
    request: vi.fn(async (_path: string, _options?: unknown) => {
      if (opts.error) throw opts.error;
      return {
        value: opts.rows ?? [],
        ...(opts.moreRecords && { [`@${MORE_RECORDS}`]: true }),
      };
    }),
  };
}

function tool() {
  const server = createMockServer();
  return {
    register(client: ReturnType<typeof fakeClient>) {
      registerDataReadTools(server, {
        client: client as unknown as DataverseClient,
      });
      return server.tools.get("aggregate_records")!;
    },
  };
}

async function run(
  client: ReturnType<typeof fakeClient>,
  args: Record<string, unknown>,
) {
  const result = await tool()
    .register(client)
    .handler({ entity_set: "invoices", ...args });
  return JSON.parse(result.content[0].text) as {
    rows: Record<string, unknown>[];
  };
}

/** The FetchXML of the one query the call sent. */
function sentXml(client: ReturnType<typeof fakeClient>): string {
  expect(client.request).toHaveBeenCalledTimes(1);
  return fetchXmlOf(client.request.mock.calls[0]![0]);
}

function parse(args: Record<string, unknown>) {
  const schema = tool().register(fakeClient()).inputSchema as ZodType;
  return schema.safeParse({ entity_set: "invoices", ...args });
}

/** The messages of a refused argument set. */
function refusal(args: Record<string, unknown>): string {
  const result = parse(args);
  expect(result.success).toBe(false);
  return result.error!.issues.map((i) => i.message).join("\n");
}

const COUNT = { fn: "count", as: "n" };

describe("aggregate_records", () => {
  it("counts with the table's primary id column, after one metadata request", async () => {
    const client = fakeClient({ rows: [{ n: 4 }] });
    expect(await run(client, { aggregates: [COUNT] })).toEqual({
      rows: [{ n: 4 }],
    });
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(sentXml(client)).toBe(
      '<fetch aggregate="true"><entity name="invoice">' +
        '<attribute name="invoiceid" aggregate="count" alias="n"/>' +
        "</entity></fetch>",
    );
    expect(client.request.mock.calls[0]![0]).toMatch(/^\/invoices\?fetchXml=/);
  });

  it.each(["countcolumn", "sum", "avg", "min", "max"])(
    "sends %s over the column named",
    async (fn) => {
      const client = fakeClient({ rows: [{ v: 1 }] });
      await run(client, {
        aggregates: [{ fn, column: "totalamount", as: "v" }],
      });
      expect(sentXml(client)).toContain(
        `<attribute name="totalamount" aggregate="${fn}" alias="v"/>`,
      );
    },
  );

  it("refuses count with a column, and the other functions without one", () => {
    expect(
      refusal({ aggregates: [{ fn: "count", column: "x", as: "n" }] }),
    ).toContain("count counts rows and takes no column");
    expect(refusal({ aggregates: [{ fn: "sum", as: "s" }] })).toContain(
      "sum needs a column",
    );
    expect(refusal({ aggregates: [] })).toBeTruthy();
  });

  it("groups by parts of a date, named <column>_<date> by default", async () => {
    const client = fakeClient({
      rows: [{ duedate_year: 2026, duedate_month: 3, n: 2 }],
    });
    const result = await run(client, {
      group_by: [
        { column: "duedate", date: "year" },
        { column: "duedate", date: "month" },
      ],
      aggregates: [COUNT],
    });
    expect(result.rows).toEqual([
      { duedate_year: 2026, duedate_month: 3, n: 2 },
    ]);
    expect(sentXml(client)).toContain(
      '<attribute name="duedate" groupby="true" dategrouping="year" alias="duedate_year"/>' +
        '<attribute name="duedate" groupby="true" dategrouping="month" alias="duedate_month"/>',
    );
    // A date grouping gets no label: no column types are asked for.
    expect(client.get.mock.calls[0]![0]).not.toContain("$expand");
  });

  describe("date groupings that merge periods", () => {
    it.each([
      [["year"]],
      [["year", "quarter"]],
      [["year", "month"]],
      [["year", "week"]],
      [["year", "month", "day"]],
    ])("accepts %j", (dates) => {
      expect(
        parse({
          group_by: dates.map((date) => ({ column: "duedate", date })),
          aggregates: [COUNT],
        }).success,
      ).toBe(true);
    });

    it.each([
      ["month", [], "year"],
      ["quarter", [], "year"],
      ["week", [], "year"],
      ["day", [], "year and month"],
      ["day", ["year"], "month"],
      ["day", ["month"], "year"],
    ])("refuses %s with %j, naming %s", (date, others, missing) => {
      const message = refusal({
        group_by: [
          ...others.map((d) => ({ column: "duedate", date: d })),
          { column: "duedate", date },
        ],
        aggregates: [COUNT],
      });
      expect(message).toContain(
        `Grouping 'duedate' by ${date} without ${missing}`,
      );
      for (const need of missing.split(" and ")) {
        expect(message).toContain(`{ "column": "duedate", "date": "${need}" }`);
      }
    });

    it("needs the year of the same column", () => {
      expect(
        refusal({
          group_by: [
            { column: "createdon", date: "year" },
            { column: "duedate", date: "month" },
          ],
          aggregates: [COUNT],
        }),
      ).toContain("Grouping 'duedate' by month without year");
    });

    // The SDK validates the arguments before the handler runs.
    it("is refused by the input schema, before any request", () => {
      expect(
        parse({
          group_by: [{ column: "duedate", date: "month" }],
          aggregates: [COUNT],
        }).success,
      ).toBe(false);
    });
  });

  describe("filter", () => {
    const conditionSent = async (filter: Record<string, unknown>) => {
      const client = fakeClient();
      await run(client, { filter: [filter], aggregates: [COUNT] });
      return sentXml(client).replace(
        /^.*<filter type="and">|<\/filter>.*$/g,
        "",
      );
    };

    it.each(["eq", "ne", "lt", "le", "gt", "ge"])(
      "sends %s with its value",
      async (op) => {
        expect(
          await conditionSent({ column: "totalamount", op, value: 100 }),
        ).toBe(
          `<condition attribute="totalamount" operator="${op}" value="100"/>`,
        );
      },
    );

    it("sends in with each value, a boolean as 1 or 0, and escapes strings", async () => {
      expect(
        await conditionSent({
          column: "statuscode",
          op: "in",
          value: [1, true, false, 'a"b'],
        }),
      ).toBe(
        '<condition attribute="statuscode" operator="in"><value>1</value><value>1</value><value>0</value><value>a&quot;b</value></condition>',
      );
    });

    // Recorded: Dataverse refuses 1e+21 and 1e-7 with a FormatException.
    it.each([
      [1e21, "1000000000000000000000"],
      [1e-7, "0.0000001"],
      [-12.5, "-12.5"],
    ])("sends the number %d in plain decimal notation", async (value, sent) => {
      expect(
        await conditionSent({ column: "totalamount", op: "gt", value }),
      ).toBe(
        `<condition attribute="totalamount" operator="gt" value="${sent}"/>`,
      );
    });

    it.each(["null", "not-null"])("sends %s with no value", async (op) => {
      expect(await conditionSent({ column: "paidon", op })).toBe(
        `<condition attribute="paidon" operator="${op}"/>`,
      );
    });

    it("combines the conditions with and", async () => {
      const client = fakeClient();
      await run(client, {
        filter: [
          { column: "duedate", op: "ge", value: "2026-01-01" },
          { column: "paidon", op: "null" },
        ],
        aggregates: [COUNT],
      });
      expect(sentXml(client)).toContain(
        '<filter type="and"><condition attribute="duedate" operator="ge" value="2026-01-01"/><condition attribute="paidon" operator="null"/></filter>',
      );
    });

    it.each([
      [{ op: "null", value: 1 }, "null takes no value"],
      [{ op: "in", value: 1 }, "in takes a non-empty list"],
      [{ op: "in", value: [] }, "in takes a non-empty list"],
      [{ op: "eq" }, "eq takes one value"],
      [{ op: "gt", value: [1, 2] }, "gt takes one value"],
    ])("refuses %j", (f, message) => {
      expect(
        refusal({ filter: [{ column: "x", ...f }], aggregates: [COUNT] }),
      ).toContain(message);
    });
  });

  describe("order", () => {
    it("orders by a group's or an aggregate's alias", async () => {
      const client = fakeClient();
      await run(client, {
        group_by: [{ column: "statuscode", as: "status" }],
        aggregates: [{ fn: "sum", column: "totalamount", as: "due" }],
        order: [{ by: "due", descending: true }, { by: "status" }],
      });
      expect(sentXml(client)).toContain(
        '<order alias="due" descending="true"/><order alias="status" descending="false"/>',
      );
    });

    it("refuses a name that is no alias", () => {
      expect(
        refusal({ aggregates: [COUNT], order: [{ by: "totalamount" }] }),
      ).toContain("order by 'totalamount'");
    });
  });

  describe("names", () => {
    it("refuses an alias used twice", () => {
      expect(
        refusal({
          group_by: [{ column: "statuscode", as: "n" }],
          aggregates: [COUNT],
        }),
      ).toContain("The name 'n' is used twice");
    });

    // Dataverse compares names exactly; so does the tool.
    it("tells names apart by case, in aliases and in order", () => {
      expect(
        parse({
          group_by: [{ column: "statuscode", as: "N" }],
          aggregates: [COUNT],
          order: [{ by: "N" }, { by: "n" }],
        }).success,
      ).toBe(true);
      expect(refusal({ aggregates: [COUNT], order: [{ by: "N" }] })).toContain(
        "order by 'N'",
      );
    });

    it("refuses an alias that a group's label would take", () => {
      expect(
        refusal({
          group_by: [{ column: "customerid" }],
          aggregates: [{ fn: "count", as: "customerid_label" }],
        }),
      ).toContain("'customerid_label' is reserved");
    });

    it.each([
      [{ filter: [{ column: "a b", op: "null" }], aggregates: [COUNT] }],
      [{ group_by: [{ column: "x')/../" }], aggregates: [COUNT] }],
      [{ group_by: [{ column: "x", as: "a-b" }], aggregates: [COUNT] }],
      [{ aggregates: [{ fn: "sum", column: "a<b", as: "s" }] }],
      [{ aggregates: [{ fn: "count", as: "n n" }] }],
    ])(
      "refuses a name that is not a logical name, before any request: %j",
      async (args) => {
        const client = fakeClient();
        await expect(
          tool()
            .register(client)
            .handler({ entity_set: "invoices", ...args }),
        ).rejects.toThrow(RefusedError);
        expect(client.get).not.toHaveBeenCalled();
        expect(client.request).not.toHaveBeenCalled();
      },
    );

    it("refuses an unknown entity set, and sends no query", async () => {
      const client = fakeClient();
      await expect(
        tool()
          .register(client)
          .handler({ entity_set: "WhoAmI", aggregates: [COUNT] }),
      ).rejects.toThrow("Unknown entity set: 'WhoAmI'");
      expect(client.request).not.toHaveBeenCalled();
    });
  });

  describe("result rows", () => {
    const LOOKUP = { LogicalName: "customerid", AttributeType: "Customer" };
    const CHOICE = { LogicalName: "statuscode", AttributeType: "Status" };
    const NUMBER = { LogicalName: "lines", AttributeType: "Integer" };

    // Recorded: an aggregate result is paged, 5000 groups a page (500 on an
    // elastic table), and morerecords, when asked for, says a page follows.
    it.each([5000, 500])(
      "are refused when another page follows, here after %i groups",
      async (size) => {
        const client = fakeClient({
          rows: Array.from({ length: size }, (_, i) => ({ g: i, n: 1 })),
          moreRecords: true,
        });
        await expect(
          tool()
            .register(client)
            .handler({
              entity_set: "invoices",
              group_by: [{ column: "lines", as: "g" }],
              aggregates: [COUNT],
            }),
        ).rejects.toThrow(
          `The query has more groups than one page holds (${size}), and only one page is read`,
        );
      },
    );

    it("come back whole when no page follows, a full one included", async () => {
      const client = fakeClient({
        rows: Array.from({ length: 5000 }, (_, i) => ({ g: i, n: 1 })),
      });
      const result = await run(client, {
        group_by: [{ column: "lines", as: "g" }],
        aggregates: [COUNT],
      });
      expect(result.rows).toHaveLength(5000);
    });

    it("hold every alias, null where Dataverse left one out", async () => {
      const client = fakeClient({
        rows: [{ status: 1, n: 3, due: 10.5 }, { n: 2 }, {}],
      });
      const result = await run(client, {
        group_by: [{ column: "lines", as: "status" }],
        aggregates: [COUNT, { fn: "sum", column: "totalamount", as: "due" }],
      });
      expect(result.rows).toEqual([
        { status: 1, n: 3, due: 10.5 },
        { status: null, n: 2, due: null },
        { status: null, n: null, due: null },
      ]);
    });

    it("give a lookup or choice group <as>_label, null for the empty group, and drop other annotations", async () => {
      const client = fakeClient({
        attributes: [LOOKUP, CHOICE, NUMBER],
        rows: [
          {
            c: "aaaaaaaa-0000-0000-0000-000000000001",
            [`c@${FORMATTED}`]: "Invented Ltd",
            "c@Microsoft.Dynamics.CRM.lookuplogicalname": "account",
            "c@OData.Community.Display.V1.AttributeName": "customerid",
            statuscode: 2,
            [`statuscode@${FORMATTED}`]: "Paid",
            lines: 3,
            [`lines@${FORMATTED}`]: "3",
            n: 5,
            [`n@${FORMATTED}`]: "5",
          },
          // The group of rows with no customer: Dataverse sends no alias.
          {
            statuscode: 1,
            [`statuscode@${FORMATTED}`]: "Open",
            lines: 1,
            n: 1,
          },
        ],
      });
      const result = await run(client, {
        group_by: [
          { column: "customerid", as: "c" },
          { column: "statuscode" },
          { column: "lines" },
        ],
        aggregates: [COUNT],
      });
      expect(result.rows).toEqual([
        {
          c: "aaaaaaaa-0000-0000-0000-000000000001",
          c_label: "Invented Ltd",
          statuscode: 2,
          statuscode_label: "Paid",
          lines: 3,
          n: 5,
        },
        {
          c: null,
          c_label: null,
          statuscode: 1,
          statuscode_label: "Open",
          lines: 1,
          n: 1,
        },
      ]);
      // The types come in the table's own metadata request.
      expect(client.get).toHaveBeenCalledTimes(1);
      const metadata = decodeURIComponent(client.get.mock.calls[0]![0]);
      expect(metadata).toContain(
        "$expand=Attributes($select=LogicalName,AttributeType;$filter=LogicalName eq 'customerid' or LogicalName eq 'statuscode' or LogicalName eq 'lines')",
      );
      expect(client.request.mock.calls[0]![1]).toEqual({
        headers: {
          Prefer: `odata.include-annotations="${FORMATTED},${MORE_RECORDS}"`,
        },
      });
    });

    it("ask for no formatted values when no group gets a label", async () => {
      const client = fakeClient({ attributes: [NUMBER] });
      await run(client, {
        group_by: [{ column: "lines" }],
        aggregates: [COUNT],
      });
      expect(client.request.mock.calls[0]![1]).toEqual({
        headers: { Prefer: `odata.include-annotations="${MORE_RECORDS}"` },
      });
    });
  });

  describe("errors", () => {
    const apiError = (code: string, message = "Dataverse text") =>
      new DataverseApiError(
        400,
        { method: "GET", url: "https://org.example/api/data/v9.2/invoices" },
        JSON.stringify({ error: { code, message } }),
      );

    it("tells the agent to narrow the filter past the 50,000-row limit", async () => {
      const original = apiError(
        "0x8004E023",
        "AggregateQueryRecordLimit exceeded. Cannot perform this operation.",
      );
      const client = fakeClient({ error: original });
      const err = await tool()
        .register(client)
        .handler({ entity_set: "invoices", aggregates: [COUNT] })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExplainedDataverseError);
      expect((err as Error).message).toContain("more rows match");
      expect((err as Error).message).toContain("Narrow the filter");
      expect((err as ExplainedDataverseError).code).toBe("0x8004E023");
      expect((err as Error).cause).toBe(original);
    });

    it("explains countcolumn over a Money column, with Dataverse's own words", async () => {
      const client = fakeClient({
        error: apiError("0x80060888", "Invented type mismatch text"),
      });
      const err = await tool()
        .register(client)
        .handler({
          entity_set: "invoices",
          aggregates: [{ fn: "countcolumn", column: "totalamount", as: "c" }],
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExplainedDataverseError);
      expect((err as Error).message).toMatch(
        /^If a countcolumn is over a Money column: countcolumn does not work on a Money column; to count the rows where it has a value, use count with a not-null filter on that column\./,
      );
      expect((err as Error).message).toContain(
        "Dataverse said: Invented type mismatch text",
      );
    });

    it.each([
      ["the type error without countcolumn", "0x80060888"],
      ["any other error", "0x80040217"],
    ])("passes on %s as it is", async (_what, code) => {
      const original = apiError(code);
      const client = fakeClient({ error: original });
      await expect(
        tool()
          .register(client)
          .handler({
            entity_set: "invoices",
            aggregates: [{ fn: "sum", column: "totalamount", as: "s" }],
          }),
      ).rejects.toBe(original);
    });
  });
});
