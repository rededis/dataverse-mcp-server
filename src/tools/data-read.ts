import { z } from "zod";
import { STDIO_PAGE_SIZE } from "../config.js";
import { DataverseError } from "../errors.js";
import type { Listing } from "../http.js";
import { registerAggregateRecordsTool } from "./data-aggregate.js";
import { encodeCursor, newChain, readCursor } from "./shared/cursor.js";
import { buildODataQuery } from "./shared/odata.js";
import { assertEntitySetName, assertRecordId } from "./shared/paths.js";
import type { ToolDeps, ToolRegistrar } from "./types.js";

// What a cursor already holds: a call with one names none of them.
const QUERY_OPTIONS = [
  "select",
  "filter",
  "orderby",
  "expand",
  "top",
  "page_size",
] as const;

// The server builds its tools per HTTP request; the schema depends only on
// the maximum, which is one per process, so it is built once.
const queryRecordsInputs = new Map<
  number,
  ReturnType<typeof buildQueryRecordsInput>
>();

function queryRecordsInput(maxPageSize: number) {
  let schema = queryRecordsInputs.get(maxPageSize);
  if (!schema) {
    schema = buildQueryRecordsInput(maxPageSize);
    queryRecordsInputs.set(maxPageSize, schema);
  }
  return schema;
}

function buildQueryRecordsInput(maxPageSize: number) {
  const size = (what: string) =>
    z
      .number()
      .int()
      .min(1)
      .max(maxPageSize)
      .optional()
      .describe(`${what} Whole number from 1 to ${maxPageSize}.`);
  return z
    .object({
      entity_set: z
        .string()
        .describe("Entity set name (plural, e.g. 'accounts', 'contacts')"),
      select: z
        .string()
        .optional()
        .describe("Comma-separated list of columns to return ($select)"),
      filter: z
        .string()
        .optional()
        .describe("OData filter expression ($filter)"),
      top: size(
        'Maximum number of records of the whole result ($top), with no continuation: when exactly top records come back, more is "unknown". Not with page_size.',
      ),
      page_size: size(
        "Records per page (Prefer: odata.maxpagesize); the rest come through cursor. Not with top.",
      ),
      orderby: z.string().optional().describe("Order by expression ($orderby)"),
      expand: z
        .string()
        .optional()
        .describe("Related entities to expand ($expand)"),
      cursor: z
        .string()
        .optional()
        .describe(
          "The cursor a previous call returned, to read the next page of that query. Pass it with the same entity_set and none of select, filter, orderby, expand, top or page_size: the query is in the cursor.",
        ),
    })
    .superRefine((args, ctx) => {
      if (args.top !== undefined && args.page_size !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["page_size"],
          message:
            "top and page_size cannot be used together: Dataverse ignores $top when a page size is set. Use top for a capped result, page_size for pages read through cursor.",
        });
      }
      if (args.cursor !== undefined) {
        const named = QUERY_OPTIONS.filter((key) => args[key] !== undefined);
        const [first] = named;
        if (first !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: [first],
            message: `cursor cannot be used with ${named.join(", ")}: the query is already in the cursor. Pass only entity_set and cursor.`,
          });
        }
      }
    });
}

const GET_RECORD_INPUT = z.object({
  entity_set: z
    .string()
    .describe("Entity set name (plural, e.g. 'accounts', 'contacts')"),
  id: z.string().describe("Record GUID"),
  select: z
    .string()
    .optional()
    .describe("Comma-separated list of columns to return ($select)"),
  expand: z
    .string()
    .optional()
    .describe("Related entities to expand ($expand)"),
});

interface Page {
  value: unknown[];
  "@odata.nextLink"?: unknown;
}

export function registerDataReadTools(
  server: ToolRegistrar,
  deps: ToolDeps,
): void {
  const { client, entitySets } = deps;
  const pageSize = deps.pageSize ?? STDIO_PAGE_SIZE;
  // Both entry points pass a key; only a test that never pages leaves it out.
  const cursorKey = (): string => {
    if (!deps.cursorKey) {
      throw new Error("query_records was registered without a cursor key");
    }
    return deps.cursorKey;
  };
  server.registerTool(
    "query_records",
    {
      description: `Read records from a table (entity set) with optional OData select, filter, orderby and expand, and either page_size or top; returns a JSON object {records, more, cursor}. Records come one page at a time, page_size rows or ${pageSize.default} when neither page_size nor top is given: while more is true, call query_records again with the same entity_set and only the returned cursor to get the next page; the last page has more false and no cursor. For stable pages, end orderby with a unique column such as the table's id. top caps the whole result and cannot be continued: when exactly top records come back more is "unknown", so do not count or sum over such a result; to count, sum or group records, use aggregate_records, which Dataverse computes without reading them. With one level of expand, an expanded collection is not paged and brings up to 5000 related rows per record; bound it with $top inside expand. With an expand nested in another, only $select and $filter are allowed inside expand, and without top every expanded collection is cut to the page size; its rest cannot be read through cursor. An unknown entity set, a bad OData expression, a bad cursor or a filter with too many conditions across relationships is an error; for a long list of ids use Microsoft.Dynamics.CRM.In(...) instead of an or chain. To read one record by its id, use get_record.`,
      inputSchema: queryRecordsInput(pageSize.max),
    },
    async ({
      entity_set,
      select,
      filter,
      top,
      page_size,
      orderby,
      expand,
      cursor,
    }) => {
      assertEntitySetName(entity_set);
      let path: string;
      let listing: Listing;
      if (cursor !== undefined) {
        // Refused before any request, the entity-set lookup included.
        const next = readCursor(cursor, entity_set, pageSize.max, cursorKey());
        await entitySets?.assertExists(entity_set);
        ({ path, ...listing } = next);
      } else {
        await entitySets?.assertExists(entity_set);
        path = `/${entity_set}${buildODataQuery({
          $select: select,
          $filter: filter,
          $top: top,
          $orderby: orderby,
          $expand: expand,
        })}`;
        listing = {
          // Dataverse ignores $top when a page size is set.
          ...(top === undefined && {
            pageSize: page_size ?? pageSize.default,
          }),
          chain: newChain(),
          page: 1,
        };
      }

      const result = (await client.get(path, {
        ...(listing.pageSize !== undefined && {
          // Microsoft: every page of a listing asks for the same size.
          headers: { Prefer: `odata.maxpagesize=${listing.pageSize}` },
        }),
        listing,
      })) as Page;
      const records = result.value;
      const nextLink = result["@odata.nextLink"];

      let response: { records: unknown[]; more: boolean | "unknown" };
      let nextCursor: string | undefined;
      if (top !== undefined) {
        // With $top alone Dataverse gives no next link, so a full result may
        // or may not have more rows. A next link anyway (an elastic table's
        // smaller page) cannot be continued within top either.
        response = {
          records,
          more:
            records.length < top && typeof nextLink !== "string"
              ? false
              : "unknown",
        };
      } else if (typeof nextLink === "string") {
        const nextPath = client.pathOf(nextLink);
        if (nextPath === undefined) {
          throw new DataverseError(
            "Dataverse returned a next page link outside the configured environment; no cursor was issued.",
          );
        }
        nextCursor = encodeCursor(
          {
            path: nextPath,
            // Set whenever top is not: a call with top gets no cursor.
            pageSize: listing.pageSize as number,
            chain: listing.chain,
            page: listing.page + 1,
          },
          cursorKey(),
        );
        response = { records, more: true };
      } else {
        response = { records, more: false };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              nextCursor ? { ...response, cursor: nextCursor } : response,
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_record",
    {
      description:
        "Read one record by its GUID from a table (entity set), optionally only the select columns and the expand relations; returns the record as JSON. An id that is not a GUID is refused before the request; a record that does not exist is a 404 error from Dataverse. To find records by their values rather than by id, use query_records.",
      inputSchema: GET_RECORD_INPUT,
    },
    async ({ entity_set, id, select, expand }) => {
      assertEntitySetName(entity_set);
      assertRecordId(id);
      await entitySets?.assertExists(entity_set);
      const query = buildODataQuery({ $select: select, $expand: expand });
      const result = await client.get(`/${entity_set}(${id})${query}`);
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
      };
    },
  );

  registerAggregateRecordsTool(server, deps);
}
