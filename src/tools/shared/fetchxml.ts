// FetchXML that the server writes itself, each query for a purpose it knows
// (#200). Agents never send FetchXML: on the server every table a query
// touches, the joined ones included, would then have to be checked against
// the role. Here the code that builds a query fixes its tables.

import type { DataverseClient } from "../../client.js";
import { assertEntitySetName, assertLogicalName } from "./paths.js";

export const FETCH_OPERATORS = [
  "eq",
  "ne",
  "in",
  "lt",
  "le",
  "gt",
  "ge",
  "null",
  "not-null",
] as const;
type FetchOperator = (typeof FETCH_OPERATORS)[number];

/** How many values each operator takes: none, one, or a list. */
export const OPERATOR_ARITY: Readonly<
  Record<FetchOperator, "none" | "one" | "list">
> = {
  eq: "one",
  ne: "one",
  in: "list",
  lt: "one",
  le: "one",
  gt: "one",
  ge: "one",
  null: "none",
  "not-null": "none",
};

/** `<condition attribute=… operator=… …/>`; the operator is `eq` when not set. */
export type FetchCondition =
  | {
      attribute: string;
      operator?: Exclude<FetchOperator, "in" | "null" | "not-null">;
      value: string;
    }
  | { attribute: string; operator: "in"; values: string[] }
  | { attribute: string; operator: "null" | "not-null" };

export const FETCH_AGGREGATES = [
  "count",
  "countcolumn",
  "sum",
  "avg",
  "min",
  "max",
] as const;
type FetchAggregate = (typeof FETCH_AGGREGATES)[number];

export const DATE_GROUPINGS = [
  "year",
  "quarter",
  "month",
  "week",
  "day",
] as const;
export type DateGrouping = (typeof DATE_GROUPINGS)[number];

/** A column of an aggregate query: an aggregate of it, or a group by it. */
export interface FetchAttribute {
  name: string;
  alias: string;
  aggregate?: FetchAggregate;
  groupby?: boolean;
  /**
   * Only with `groupby`: a part of the date, not a period (`month` is 1–12).
   * `usertimezone` is left at its default, the time zone of the user the
   * request goes as.
   */
  dategrouping?: DateGrouping;
}

/** An inner join (`link-entity`) to another table, filtered on its own columns. */
export interface FetchLink {
  /** The joined table's logical name. */
  entity: string;
  /** Its column that holds the value of `to`. */
  from: string;
  /** The column of the outer table. */
  to: string;
  conditions: FetchCondition[];
}

/** An aggregate query orders by an alias, any other by a column. */
type FetchOrder =
  | { attribute: string; descending: boolean }
  | { alias: string; descending: boolean };

export interface FetchQuery {
  /** The logical name of the table queried. */
  entity: string;
  /**
   * Listed by name: `<all-attributes/>` fails on some virtual tables. An
   * aggregate query lists its aggregates and groups instead.
   */
  attributes: (string | FetchAttribute)[];
  /** `aggregate="true"`: one row per group, holding the aliases. */
  aggregate?: boolean;
  /** Combined with "and". */
  conditions?: FetchCondition[];
  links?: FetchLink[];
  order?: FetchOrder[];
  /** Rows on the one page read. */
  count?: number;
  /** Ask Dataverse for the number of matching rows, counted up to 5000. */
  totalCount?: boolean;
  /** Ask for each value's formatted value: a lookup's name, a choice's label. */
  formattedValues?: boolean;
  /** Ask whether another page follows the one read (`morerecords`). */
  moreRecords?: boolean;
}

export interface FetchResult<T> {
  rows: T[];
  /** With `totalCount`: the number of matching rows, at most 5000. */
  totalCount?: number;
  /** With `totalCount`: more rows match than were counted. */
  totalCountExceeded?: boolean;
  /** With `moreRecords`: another page follows the one read. */
  moreRecords?: boolean;
}

// Dataverse sends the count only when the request asks for these
// annotations; without the header the response has the rows alone.
const TOTAL_COUNT = "Microsoft.Dynamics.CRM.totalrecordcount";
const TOTAL_COUNT_EXCEEDED =
  "Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded";
/**
 * Sent only when asked for. Without `count`, Dataverse set it on a page cut
 * short (5000 rows, or the Prefer page size) and left it out on a page that
 * held the whole result (#212).
 */
const MORE_RECORDS = "Microsoft.Dynamics.CRM.morerecords";
/** The annotation `<field>@…` that holds a value as Dataverse shows it. */
export const FORMATTED_VALUE = "OData.Community.Display.V1.FormattedValue";

/** The Prefer header that asks for the annotations the query needs. */
function preferOf(query: FetchQuery): string | undefined {
  const annotations = [
    ...(query.totalCount ? [TOTAL_COUNT, TOTAL_COUNT_EXCEEDED] : []),
    ...(query.formattedValues ? [FORMATTED_VALUE] : []),
    ...(query.moreRecords ? [MORE_RECORDS] : []),
  ];
  return annotations.length === 0
    ? undefined
    : `odata.include-annotations="${annotations.join(",")}"`;
}

/** A table or column name, or an alias, checked before it goes into the XML. */
function logicalName(value: string): string {
  assertLogicalName(value, "FetchXML name");
  return value;
}

/** A keyword from a fixed list, checked before it goes into the XML. */
function oneOf<T extends string>(
  value: string,
  allowed: readonly T[],
  what: string,
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`Unsupported FetchXML ${what}: '${value}'`);
  }
  return value as T;
}

function escapeAttribute(value: string): string {
  return (
    value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
      // A literal tab or line break in an attribute is read back as a space.
      .replace(/\t/g, "&#x9;")
      .replace(/\n/g, "&#xA;")
      .replace(/\r/g, "&#xD;")
  );
}

function conditionXml(c: FetchCondition): string {
  const operator = oneOf(c.operator ?? "eq", FETCH_OPERATORS, "operator");
  const head = `<condition attribute="${logicalName(c.attribute)}" operator="${operator}"`;
  if ("values" in c) {
    // An empty list is no condition Dataverse accepts.
    if (c.values.length === 0) {
      throw new Error("A FetchXML 'in' condition needs at least one value");
    }
    const values = c.values
      .map((v) => `<value>${escapeAttribute(v)}</value>`)
      .join("");
    return `${head}>${values}</condition>`;
  }
  if ("value" in c) return `${head} value="${escapeAttribute(c.value)}"/>`;
  return `${head}/>`;
}

function filterXml(conditions: FetchCondition[] | undefined): string {
  if (!conditions || conditions.length === 0) return "";
  return `<filter type="and">${conditions.map(conditionXml).join("")}</filter>`;
}

function attributeXml(a: string | FetchAttribute): string {
  if (typeof a === "string") return `<attribute name="${logicalName(a)}"/>`;
  const parts = [
    `name="${logicalName(a.name)}"`,
    a.groupby && `groupby="true"`,
    a.dategrouping !== undefined &&
      `dategrouping="${oneOf(a.dategrouping, DATE_GROUPINGS, "date grouping")}"`,
    a.aggregate !== undefined &&
      `aggregate="${oneOf(a.aggregate, FETCH_AGGREGATES, "aggregate")}"`,
    `alias="${logicalName(a.alias)}"`,
  ].filter(Boolean);
  return `<attribute ${parts.join(" ")}/>`;
}

function orderXml(o: FetchOrder): string {
  const by =
    "alias" in o
      ? `alias="${logicalName(o.alias)}"`
      : `attribute="${logicalName(o.attribute)}"`;
  return `<order ${by} descending="${o.descending === true}"/>`;
}

/** The query as FetchXML. Names are checked; values are escaped. */
function toFetchXml(query: FetchQuery): string {
  const fetch = [
    query.aggregate && `aggregate="true"`,
    query.count !== undefined && `count="${Math.trunc(query.count)}"`,
    query.totalCount && `returntotalrecordcount="true"`,
  ].filter(Boolean);
  const attributes = query.attributes.map(attributeXml).join("");
  const order = (query.order ?? []).map(orderXml).join("");
  const links = (query.links ?? [])
    .map(
      (l) =>
        `<link-entity name="${logicalName(l.entity)}" from="${logicalName(l.from)}" to="${logicalName(l.to)}" link-type="inner">${filterXml(l.conditions)}</link-entity>`,
    )
    .join("");
  return `<fetch${fetch.map((a) => ` ${a}`).join("")}><entity name="${logicalName(query.entity)}">${attributes}${order}${filterXml(query.conditions)}${links}</entity></fetch>`;
}

/**
 * Sends the query as `GET /<entitySet>?fetchXml=…` and reads the one page
 * that comes back. There is no paging. With `count` set, `morerecords` is
 * true on any full page, the last one included, so it cannot say whether
 * another exists; without it, `moreRecords` asks Dataverse just that.
 */
export async function runFetchXml<T>(
  client: DataverseClient,
  entitySet: string,
  query: FetchQuery,
): Promise<FetchResult<T>> {
  assertEntitySetName(entitySet);
  const path = `/${entitySet}?fetchXml=${encodeURIComponent(toFetchXml(query))}`;
  const prefer = preferOf(query);
  const page = (await client.request(
    path,
    prefer === undefined ? {} : { headers: { Prefer: prefer } },
  )) as Record<string, unknown> & { value?: T[] };
  const total = page[`@${TOTAL_COUNT}`];
  const exceeded = page[`@${TOTAL_COUNT_EXCEEDED}`];
  const more = page[`@${MORE_RECORDS}`];
  return {
    rows: page.value ?? [],
    ...(typeof total === "number" && total >= 0 && { totalCount: total }),
    ...(exceeded === true && { totalCountExceeded: true }),
    ...(query.moreRecords && { moreRecords: more === true }),
  };
}
