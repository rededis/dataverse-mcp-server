// aggregate_records (#212): counts, sums and groups computed by Dataverse
// through FetchXML that the server builds from structured arguments, so the
// agent never writes FetchXML and the one table the query touches is the
// entity set the call names.

import { z } from "zod";
import { DataverseApiError, ExplainedDataverseError } from "../errors.js";
import {
  DATE_GROUPINGS,
  type DateGrouping,
  FETCH_AGGREGATES,
  FETCH_OPERATORS,
  type FetchAttribute,
  type FetchCondition,
  FORMATTED_VALUE,
  OPERATOR_ARITY,
  runFetchXml,
} from "./shared/fetchxml.js";
import { escapeODataString } from "./shared/odata.js";
import {
  assertEntitySetName,
  assertLogicalName,
  EntitySetCatalog,
  unknownEntitySet,
} from "./shared/paths.js";
import type { ToolDeps, ToolRegistrar } from "./types.js";

// AggregateQueryRecordLimit: more than 50,000 rows match.
const AGGREGATE_LIMIT = "0x8004e023";
// The type error Dataverse gives for countcolumn over a Money column.
const MONEY_TYPE_MISMATCH = "0x80060888";

/** The groupings a date grouping needs on the same column to be a period. */
const PERIOD_NEEDS: Record<DateGrouping, DateGrouping[]> = {
  year: [],
  quarter: ["year"],
  month: ["year"],
  week: ["year"],
  day: ["year", "month"],
};

/** Column types whose group gets `<as>_label`: lookups and choices. */
const LABELED_TYPES = new Set([
  "Lookup",
  "Customer",
  "Owner",
  "Picklist",
  "State",
  "Status",
  "Boolean",
]);

const SCALAR = z.union([z.string(), z.number(), z.boolean()]);
type Scalar = z.infer<typeof SCALAR>;

const AGGREGATE_RECORDS_INPUT = z
  .object({
    entity_set: z
      .string()
      .describe("Entity set name (plural, e.g. 'accounts', 'contacts')"),
    filter: z
      .array(
        z.object({
          column: z.string().describe("The column's logical name"),
          op: z
            .enum(FETCH_OPERATORS)
            .describe(
              "eq, ne, lt, le, gt, ge take one value; in takes a list; null and not-null take none",
            ),
          value: z
            .union([SCALAR, z.array(SCALAR)])
            .optional()
            .describe(
              "The value to compare with: a number, a string (a date as ISO 8601, a choice as its number, a lookup as the record's GUID) or a boolean; a list for in",
            ),
        }),
      )
      .optional()
      .describe("Conditions on the rows counted, combined with 'and'"),
    group_by: z
      .array(
        z.object({
          column: z.string().describe("The column's logical name"),
          date: z
            .enum(DATE_GROUPINGS)
            .optional()
            .describe(
              "For a date column: group by this part of the date. month, quarter and week are refused unless the same column is also grouped by year, and day unless by year and month: otherwise the same month of different years would fall into one group. The parts are in the time zone of the user the call runs as.",
            ),
          as: z
            .string()
            .optional()
            .describe(
              "The group's name in the result rows; defaults to the column, or <column>_<date> with date. Without date, <as>_label is reserved for the group's label, whatever the column's type.",
            ),
        }),
      )
      .optional()
      .describe("Columns to group by; without it the result is one row"),
    aggregates: z
      .array(
        z.object({
          fn: z
            .enum(FETCH_AGGREGATES)
            .describe(
              "count: the rows, no column. countcolumn: the rows where column is not null; not on a Money column. sum, avg, min, max: over column's non-null values",
            ),
          column: z
            .string()
            .optional()
            .describe("The column's logical name; not with count"),
          as: z.string().describe("The aggregate's name in the result rows"),
        }),
      )
      .min(1)
      .describe("What to compute for each group"),
    order: z
      .array(
        z.object({
          by: z.string().describe("A group's or an aggregate's as"),
          descending: z.boolean().optional(),
        }),
      )
      .optional()
      .describe("The order of the result rows"),
  })
  .superRefine((args, ctx) => {
    const groups = args.group_by ?? [];
    // Exact, as Dataverse compares names.
    const aliases = new Set<string>();
    const alias = (path: (string | number)[], name: string) => {
      if (aliases.has(name)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `The name '${name}' is used twice; give each group and aggregate its own as.`,
        });
      }
      aliases.add(name);
    };
    groups.forEach((g, i) => {
      alias(["group_by", i, "as"], groupAlias(g));
      if (g.date === undefined) return;
      const date = g.date;
      const missing = PERIOD_NEEDS[date].filter(
        (need) => !groups.some((o) => o.column === g.column && o.date === need),
      );
      if (missing.length > 0) {
        const add = missing
          .map((need) => `{ "column": "${g.column}", "date": "${need}" }`)
          .join(" and ");
        ctx.addIssue({
          code: "custom",
          path: ["group_by", i, "date"],
          message: `Grouping '${g.column}' by ${date} without ${missing.join(" and ")} puts the same ${date} of different periods into one group: ${date} is a part of the date, not a period. Add ${add} to group_by.`,
        });
      }
    });
    args.aggregates.forEach((a, i) => {
      alias(["aggregates", i, "as"], a.as);
      if (a.fn === "count" && a.column !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["aggregates", i, "column"],
          message:
            "count counts rows and takes no column; to count the rows where a column has a value, use countcolumn.",
        });
      }
      if (a.fn !== "count" && a.column === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["aggregates", i, "column"],
          message: `${a.fn} needs a column.`,
        });
      }
    });
    // A plain group may get <as>_label, which must not take another's name.
    groups.forEach((g, i) => {
      if (g.date !== undefined) return;
      const label = `${groupAlias(g)}_label`;
      if (aliases.has(label)) {
        ctx.addIssue({
          code: "custom",
          path: ["group_by", i, "as"],
          message: `The name '${label}' is reserved for the label of the group '${groupAlias(g)}'; rename the one that uses it.`,
        });
      }
    });
    (args.filter ?? []).forEach((f, i) => {
      const arity = OPERATOR_ARITY[f.op];
      const fits = {
        none: f.value === undefined,
        list: Array.isArray(f.value) && f.value.length > 0,
        one: f.value !== undefined && !Array.isArray(f.value),
      }[arity];
      if (!fits) {
        ctx.addIssue({
          code: "custom",
          path: ["filter", i, "value"],
          message: {
            none: `${f.op} takes no value.`,
            list: `${f.op} takes a non-empty list of values.`,
            one: `${f.op} takes one value, not a list.`,
          }[arity],
        });
      }
    });
    (args.order ?? []).forEach((o, i) => {
      if (!aliases.has(o.by)) {
        ctx.addIssue({
          code: "custom",
          path: ["order", i, "by"],
          message: `order by '${o.by}': name a group's or an aggregate's as.`,
        });
      }
    });
  });

type Args = z.infer<typeof AGGREGATE_RECORDS_INPUT>;
type Group = NonNullable<Args["group_by"]>[number];

function groupAlias(g: Group): string {
  return g.as ?? (g.date === undefined ? g.column : `${g.column}_${g.date}`);
}

interface TableDefinition {
  EntitySetName?: string;
  LogicalName?: string;
  PrimaryIdAttribute?: string;
  Attributes?: { LogicalName?: string; AttributeType?: string }[];
}

/**
 * The `$expand` that brings the types of the plain group columns in the
 * table's own metadata request: only those can get a label.
 */
function attributeTypesExpand(columns: string[]): string | undefined {
  if (columns.length === 0) return undefined;
  const filter = columns
    .map((c) => `LogicalName eq '${escapeODataString(c)}'`)
    .join(" or ");
  return `Attributes($select=LogicalName,AttributeType;$filter=${encodeURIComponent(filter)})`;
}

const DECIMAL = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 100,
});

function fetchValue(value: Scalar): string {
  if (typeof value === "boolean") return value ? "1" : "0";
  // String() writes 1e+21 and 1e-7, which Dataverse cannot convert.
  if (typeof value === "number") return DECIMAL.format(value);
  return value;
}

function conditionOf(f: NonNullable<Args["filter"]>[number]): FetchCondition {
  const attribute = f.column;
  // The input schema has checked the values each operator takes.
  switch (f.op) {
    case "null":
    case "not-null":
      return { attribute, operator: f.op };
    case "in":
      return {
        attribute,
        operator: "in",
        values: (f.value as Scalar[]).map(fetchValue),
      };
    default:
      return {
        attribute,
        operator: f.op,
        value: fetchValue(f.value as Scalar),
      };
  }
}

/** A failed aggregate query in the agent's terms, or the error as it was. */
function toAgentError(err: unknown, args: Args): unknown {
  if (!(err instanceof DataverseApiError)) return err;
  const code = err.code?.toLowerCase();
  if (code === AGGREGATE_LIMIT) {
    return new ExplainedDataverseError(
      err,
      "Dataverse computes totals over at most 50,000 rows, and more rows match this query (AggregateQueryRecordLimit). Narrow the filter, for example to a date range; counts and sums of several narrower calls add up.",
    );
  }
  if (
    code === MONEY_TYPE_MISMATCH &&
    args.aggregates.some((a) => a.fn === "countcolumn")
  ) {
    return new ExplainedDataverseError(
      err,
      `If a countcolumn is over a Money column: countcolumn does not work on a Money column; to count the rows where it has a value, use count with a not-null filter on that column. Dataverse said: ${err.detail ?? "(no message)"}`,
    );
  }
  return err;
}

export function registerAggregateRecordsTool(
  server: ToolRegistrar,
  deps: ToolDeps,
): void {
  const { client, entitySets } = deps;
  server.registerTool(
    "aggregate_records",
    {
      description:
        "Count, sum, average, or take the minimum or maximum of records of one table (entity set), optionally grouped by columns and by parts of a date, computed by Dataverse; only reads. Use it instead of reading records with query_records to count or add them up. Returns { rows: [...] }: one row per group, holding every group's and aggregate's as, ordered by order. A value that is missing is null: a group of rows where the column is empty, or an aggregate over no non-null values (count gives 0). A group by a lookup, a choice or a yes/no column also has <as>_label, the record's name or the choice's label (null for the empty group). A date grouping gives a part of the date as a number, not a period: month is 1 to 12, week the week of the year, quarter the quarter of the fiscal year, day the day of the month; so month, quarter and week are refused unless the same column is also grouped by year, and day unless by year and month. Weeks are counted from 1 January, so the week around the new year is split into two groups, the last week of one year and week 1 of the next; for whole weeks, filter by dates. year is the calendar year: with a fiscal year that does not start on a calendar quarter, one year and quarter group can hold the ends of two fiscal quarters, so group by year and month instead. The parts are in the time zone of the user the call runs as, the one that user sees in Dynamics. Only rows that user may read are counted. Dataverse computes totals over at most 50,000 rows: a query that matches more is an error, to be narrowed by the filter, for example to a date range. One page of groups comes back, 5000 (500 on an elastic table): a query with more groups is an error, to be narrowed by the filter or by coarser groups. A Money column is summed as stored, in each record's currency: over records in several currencies, aggregate its <column>_base instead, in the base currency, or group by transactioncurrencyid. countcolumn does not work on a Money column; use count with a not-null filter on it. An unknown entity set or column is an error.",
      inputSchema: AGGREGATE_RECORDS_INPUT,
    },
    async (args) => {
      const { entity_set } = args;
      const groups = args.group_by ?? [];
      // Every name is checked before any request: the plain group columns
      // also go into the metadata request below.
      assertEntitySetName(entity_set);
      for (const f of args.filter ?? []) assertLogicalName(f.column, "column");
      for (const g of groups) {
        assertLogicalName(g.column, "column");
        assertLogicalName(groupAlias(g), "group name (as)");
      }
      for (const a of args.aggregates) {
        if (a.column !== undefined) assertLogicalName(a.column, "column");
        assertLogicalName(a.as, "aggregate name (as)");
      }

      const plainColumns = [
        ...new Set(
          groups.filter((g) => g.date === undefined).map((g) => g.column),
        ),
      ];
      // On the server, the catalog's lookup of the table is also its
      // existence check: one metadata request, whether the name is known.
      const table = await (
        entitySets ?? new EntitySetCatalog(client)
      ).lookUp<TableDefinition>(
        entity_set,
        "EntitySetName,LogicalName,PrimaryIdAttribute",
        attributeTypesExpand(plainColumns),
      );
      if (!table?.LogicalName || !table.PrimaryIdAttribute) {
        throw unknownEntitySet(entity_set);
      }
      const typeOf = new Map(
        (table.Attributes ?? []).map((a) => [a.LogicalName, a.AttributeType]),
      );

      const attributes: FetchAttribute[] = [
        ...groups.map((g) => ({
          name: g.column,
          alias: groupAlias(g),
          groupby: true,
          ...(g.date !== undefined && { dategrouping: g.date }),
        })),
        ...args.aggregates.map((a) => ({
          // FetchXML's count needs a column; any column counts every row.
          name: a.column ?? (table.PrimaryIdAttribute as string),
          alias: a.as,
          aggregate: a.fn,
        })),
      ];
      // Each group's name, and whether it gets <as>_label: once, not per row.
      const groupNames = groups.map((g) => ({
        name: groupAlias(g),
        labeled:
          g.date === undefined && LABELED_TYPES.has(typeOf.get(g.column) ?? ""),
      }));

      let rows: Record<string, unknown>[];
      let moreRecords: boolean | undefined;
      try {
        ({ rows, moreRecords } = await runFetchXml<Record<string, unknown>>(
          client,
          entity_set,
          {
            entity: table.LogicalName,
            aggregate: true,
            attributes,
            conditions: (args.filter ?? []).map(conditionOf),
            order: (args.order ?? []).map((o) => ({
              alias: o.by,
              descending: o.descending === true,
            })),
            formattedValues: groupNames.some((g) => g.labeled),
            // Aggregate results are paged too: 5000 groups, 500 on an
            // elastic table.
            moreRecords: true,
          },
        ));
      } catch (err) {
        throw toAgentError(err, args);
      }

      // The groups past one page would be lost without a word.
      if (moreRecords) {
        throw new Error(
          `The query has more groups than one page holds (${rows.length}), and only one page is read: some groups would be missing. Narrow the filter, or group by fewer or coarser columns (year and month instead of day).`,
        );
      }

      // Dataverse leaves out an alias without a value; every row gets all.
      const shaped = rows.map((row) => {
        const out: Record<string, unknown> = {};
        for (const { name, labeled } of groupNames) {
          out[name] = row[name] ?? null;
          if (labeled) {
            out[`${name}_label`] = row[`${name}@${FORMATTED_VALUE}`] ?? null;
          }
        }
        for (const a of args.aggregates) out[a.as] = row[a.as] ?? null;
        return out;
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ rows: shaped }, null, 2),
          },
        ],
      };
    },
  );
}
