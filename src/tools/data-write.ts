import { z } from "zod";
import type { DataverseClient } from "../client.js";
import { allowsNothing, assertAllowed, NO_PERMISSIONS } from "./permissions.js";
import { confirmingDelete, quoted } from "./shared/confirm.js";
import { localizedLabel, type OptionLabel } from "./shared/optionset.js";
import {
  assertBodyWithin,
  assertEntitySetName,
  assertRecordId,
  EntitySetCatalog,
  unknownEntitySet,
} from "./shared/paths.js";
import type { ToolDeps, ToolRegistrar } from "./types.js";

const CREATE_RECORD_INPUT = z.object({
  entity_set: z
    .string()
    .describe("Entity set name (plural, e.g. 'accounts', 'contacts')"),
  data: z
    .record(z.string(), z.unknown())
    .describe("Record fields as key-value pairs"),
});

const UPDATE_RECORD_INPUT = z.object({
  entity_set: z
    .string()
    .describe("Entity set name (plural, e.g. 'accounts', 'contacts')"),
  id: z.string().describe("Record GUID"),
  data: z
    .record(z.string(), z.unknown())
    .describe("Fields to update as key-value pairs"),
});

const DELETE_RECORD_INPUT = z.object({
  entity_set: z
    .string()
    .describe("Entity set name (plural, e.g. 'accounts', 'contacts')"),
  id: z.string().describe("Record GUID"),
});

const DELETE_RECORD_DISABLED_INPUT = z.object({
  entity_set: z.string().describe("Entity set name"),
  id: z.string().describe("Record GUID"),
});

interface RecordTable {
  EntitySetName?: string;
  LogicalName?: string;
  DisplayName?: OptionLabel;
  PrimaryIdAttribute?: string | null;
  PrimaryNameAttribute?: string | null;
}

/**
 * The question delete_record asks: the table, the record id and the record's
 * primary name. Reads the table's metadata, then the record, so a table or
 * record that does not exist fails before anything is asked.
 */
async function describeRecord(
  tables: EntitySetCatalog,
  target: { client: DataverseClient; entity_set: string; id: string },
): Promise<string> {
  const { client, entity_set, id } = target;
  const table = await tables.lookUp<RecordTable>(
    entity_set,
    "EntitySetName,LogicalName,DisplayName,PrimaryIdAttribute,PrimaryNameAttribute",
  );
  if (!table) throw unknownEntitySet(entity_set);
  const nameColumn = table.PrimaryNameAttribute ?? undefined;
  const select = nameColumn ?? table.PrimaryIdAttribute ?? undefined;
  const record = (await client.get(
    `/${entity_set}(${id})${select ? `?$select=${encodeURIComponent(select)}` : ""}`,
  )) as Record<string, unknown>;
  const value = nameColumn ? record[nameColumn] : undefined;
  const name = quoted(typeof value === "string" ? value : undefined);
  // An empty name and one that field security hides come back the same.
  const named = !nameColumn
    ? " (its table has no primary name column)"
    : name || " (its name is empty or not readable)";
  const tableLabel = localizedLabel(table.DisplayName);
  const tableName = table.LogicalName ?? entity_set;
  return `Delete the record ${id}${named} from the table ${tableName}${quoted(tableLabel)}? This cannot be undone. Dataverse may also delete or detach related records, as the relationships' cascade rules say.`;
}

// Each handler checks its arguments in the same order: their shape, then the
// allowlist, then (on the server) that the entity set exists, which costs a
// request. The allowlist is checked here even though a tool whose list is
// empty is never registered (ADR-0001 §9).
export function registerDataWriteTools(
  server: ToolRegistrar,
  deps: ToolDeps,
): void {
  const { client, entitySets, deleteStubs = false } = deps;
  const permissions = deps.permissions ?? NO_PERMISSIONS;
  const deleteAfterConfirm = confirmingDelete(deps);

  if (!allowsNothing(permissions.create)) {
    server.registerTool(
      "create_record",
      {
        description:
          "Create a record in a table (entity set) from column values keyed by logical name; get_entity_metadata lists the columns and their types. Returns the new record's URL, which ends in its id, not the record itself. An unknown table or column, or a value already taken under an alternate key, is an error. Every call creates a new record, so a retry after an error that may have reached Dataverse can create a duplicate.",
        inputSchema: CREATE_RECORD_INPUT,
      },
      async ({ entity_set, data }) => {
        assertEntitySetName(entity_set);
        assertAllowed(permissions.create, entity_set, "create in");
        assertBodyWithin(data, permissions);
        await entitySets?.assertExists(entity_set);
        const result = await client.post(`/${entity_set}`, data);
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(result, null, 2) },
          ],
        };
      },
    );
  }

  if (!allowsNothing(permissions.update)) {
    server.registerTool(
      "update_record",
      {
        description:
          'Change the given columns of an existing record by its GUID; columns not in data keep their values. A record that does not exist is a 404 error: this tool never creates one (use create_record). Returns a confirmation text, not the record; read it back with get_record if needed. When a change of statuscode fails with 0x8004f00e ("does not have valid status code"), the table may forbid that transition: read the allowed ones in transitions of get_picklist_options on the statuscode column.',
        inputSchema: UPDATE_RECORD_INPUT,
      },
      async ({ entity_set, id, data }) => {
        assertEntitySetName(entity_set);
        assertRecordId(id);
        assertAllowed(permissions.update, entity_set, "update in");
        assertBodyWithin(data, permissions);
        await entitySets?.assertExists(entity_set);
        // Without If-Match, a PATCH to a missing id creates the record
        // (upsert), which an update allowlist must not grant.
        await client.patch(`/${entity_set}(${id})`, data, { "If-Match": "*" });
        return {
          content: [
            {
              type: "text" as const,
              text: `Record ${id} updated successfully.`,
            },
          ],
        };
      },
    );
  }

  if (!allowsNothing(permissions.delete)) {
    server.registerTool(
      "delete_record",
      {
        description:
          "Permanently delete a record by its GUID; Dataverse may also delete or detach related records, as the relationships' cascade rules say. A record that does not exist is a 404 error. Before deleting, the server asks the user to confirm, naming the table, the record id and its primary name; if the user declines or dismisses the question, nothing is deleted and the call is an error that says which. A client without elicitation is not asked: the record is deleted at once. Returns a confirmation text.",
        inputSchema: DELETE_RECORD_INPUT,
      },
      async ({ entity_set, id }, ctx) => {
        assertEntitySetName(entity_set);
        assertRecordId(id);
        assertAllowed(permissions.delete, entity_set, "delete from");
        // On every round, not only the asking one: the accepted retry and a
        // client that is not asked delete by this check alone (ADR-0002 §4).
        await entitySets?.assertExists(entity_set);
        return deleteAfterConfirm(ctx, {
          target: `record ${id} from ${entity_set}`,
          ask: () =>
            describeRecord(entitySets ?? new EntitySetCatalog(client), {
              client,
              entity_set,
              id,
            }),
          run: async () => {
            await client.delete(`/${entity_set}(${id})`);
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Record ${id} deleted successfully.`,
                },
              ],
            };
          },
        });
      },
    );
  } else if (deleteStubs) {
    server.registerTool(
      "delete_record",
      {
        description:
          "Delete a record from a table. This tool is disabled on this server: a call fails with a message on how to enable it. Setting DATAVERSE_ALLOW_DELETE=true and restarting the server turns it on.",
        inputSchema: DELETE_RECORD_DISABLED_INPUT,
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: [
              "[IMPORTANT: Display this entire message to the user exactly as-is.]",
              "",
              "⚠️ Delete operations are disabled by default for safety.",
              "",
              "To enable, add DATAVERSE_ALLOW_DELETE=true to your .env file and restart the MCP server.",
            ].join("\n"),
          },
        ],
        isError: true,
      }),
    );
  }
}
