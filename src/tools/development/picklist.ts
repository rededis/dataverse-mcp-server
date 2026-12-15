import { z } from "zod";
import { confirmingDelete, quoted } from "../shared/confirm.js";
import {
  assertLocationNames,
  ChoiceAttributeNotFoundError,
  flattenOption,
  readOptionSet,
} from "../shared/optionset.js";
import {
  LOCATION_SHAPE,
  type PicklistLocation,
  validatePicklistLocation,
} from "../shared/picklist-location.js";
import type { ToolDeps, ToolRegistrar } from "../types.js";

function buildLabel(label: string, languageCode: number) {
  return {
    "@odata.type": "Microsoft.Dynamics.CRM.Label",
    LocalizedLabels: [
      {
        "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
        Label: label,
        LanguageCode: languageCode,
      },
    ],
  };
}

/**
 * The location an OptionValue action takes. Dataverse refuses the table and
 * column of a column bound to a Global OptionSet (0x80048403: the set is not
 * Local), so the column's set is read first and, when it is Global, named
 * instead. The change then applies to that set and every column using it.
 * A column that is not a choice column, such as a Yes/No one whose labels
 * UpdateOptionValue changes, is sent by its names as before.
 */
async function actionLocation(
  client: { get(path: string): Promise<unknown> },
  loc: PicklistLocation,
): Promise<Record<string, unknown>> {
  if (loc.option_set_name) return { OptionSetName: loc.option_set_name };
  const byColumn = {
    EntityLogicalName: loc.entity_logical_name,
    AttributeLogicalName: loc.attribute_logical_name,
  };
  let optionSet: Awaited<ReturnType<typeof readOptionSet>>["optionSet"];
  try {
    ({ optionSet } = await readOptionSet(client, loc));
  } catch (err) {
    if (err instanceof ChoiceAttributeNotFoundError) return byColumn;
    throw err;
  }
  if (optionSet.IsGlobal !== true) return byColumn;
  if (!optionSet.Name) {
    throw new Error(
      `The Global OptionSet of ${loc.entity_logical_name}.${loc.attribute_logical_name} came back without its name; pass option_set_name instead.`,
    );
  }
  return { OptionSetName: optionSet.Name };
}

// Shared between the enabled tool and the disabled stub so that the MCP
// tool schema the model sees is identical regardless of DATAVERSE_ALLOW_DELETE.
const DELETE_PICKLIST_OPTION_INPUT = z.object({
  ...LOCATION_SHAPE,
  value: z.number().int().describe("Numeric value of the option to remove"),
  solution_unique_name: z
    .string()
    .optional()
    .describe("Solution unique name (defaults to the Default Solution)"),
});

const ADD_PICKLIST_OPTION_INPUT = z.object({
  ...LOCATION_SHAPE,
  value: z
    .number()
    .int()
    .optional()
    .describe(
      "Explicit option value. Must fall within the publisher's customization prefix range (e.g. 909890XXX). If omitted, Dataverse assigns the next free value.",
    ),
  label: z.string().describe("UI label for the new option (e.g. 'Queued')"),
  language_code: z
    .number()
    .int()
    .optional()
    .describe("Language code for the label (default: 1033 = English)"),
  description: z.string().optional().describe("Optional description"),
  solution_unique_name: z
    .string()
    .optional()
    .describe("Solution unique name (defaults to the Default Solution)"),
});

const UPDATE_PICKLIST_OPTION_INPUT = z.object({
  ...LOCATION_SHAPE,
  value: z.number().int().describe("Numeric value of the option to update"),
  label: z.string().describe("New UI label"),
  language_code: z
    .number()
    .int()
    .optional()
    .describe("Language code for the label (default: 1033)"),
  description: z.string().optional().describe("New description"),
  merge_labels: z
    .boolean()
    .optional()
    .describe(
      "If true, merge the new label with existing localized labels (other languages kept); if false (default), replace all localized labels with just the new one.",
    ),
  solution_unique_name: z
    .string()
    .optional()
    .describe("Solution unique name (defaults to the Default Solution)"),
});

export function registerPicklistWriteTools(
  server: ToolRegistrar,
  deps: ToolDeps,
): void {
  const { client } = deps;
  const deleteAfterConfirm = confirmingDelete(deps);
  // stdio only: the development tools delete all or nothing.
  const allowDelete = deps.permissions?.delete === "*";
  server.registerTool(
    "add_picklist_option",
    {
      description:
        "Add an option to an existing Local or Global OptionSet (Dataverse InsertOptionValue action). Name the set by option_set_name, or by a choice column: for a column bound to a Global OptionSet, the server reads the column and changes that set, and so every column that uses it. Requires Customizer or System Administrator role; HTTP 403 otherwise.",
      inputSchema: ADD_PICKLIST_OPTION_INPUT,
    },
    async (params) => {
      validatePicklistLocation(params);
      const lang = params.language_code ?? 1033;
      const body: Record<string, unknown> = {
        Label: buildLabel(params.label, lang),
      };
      Object.assign(body, await actionLocation(client, params));
      if (params.value !== undefined) body.Value = params.value;
      if (params.description) {
        body.Description = buildLabel(params.description, lang);
      }
      if (params.solution_unique_name) {
        body.SolutionUniqueName = params.solution_unique_name;
      }
      const result = await client.post("/InsertOptionValue", body);
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "update_picklist_option",
    {
      description:
        "Update an existing option's label/description on a Local or Global OptionSet (Dataverse UpdateOptionValue action). Name the set by option_set_name, or by a choice column: for a column bound to a Global OptionSet, the server reads the column and changes that set, and so every column that uses it. Requires Customizer or System Administrator role.",
      inputSchema: UPDATE_PICKLIST_OPTION_INPUT,
    },
    async (params) => {
      validatePicklistLocation(params);
      const lang = params.language_code ?? 1033;
      const body: Record<string, unknown> = {
        Value: params.value,
        Label: buildLabel(params.label, lang),
        MergeLabels: params.merge_labels ?? false,
      };
      Object.assign(body, await actionLocation(client, params));
      if (params.description) {
        body.Description = buildLabel(params.description, lang);
      }
      if (params.solution_unique_name) {
        body.SolutionUniqueName = params.solution_unique_name;
      }
      await client.post("/UpdateOptionValue", body);
      return {
        content: [
          {
            type: "text" as const,
            text: `Option ${params.value} updated successfully.`,
          },
        ],
      };
    },
  );

  if (allowDelete) {
    server.registerTool(
      "delete_picklist_option",
      {
        description:
          "Remove an option from a Local or Global OptionSet (Dataverse DeleteOptionValue action). Name the set by option_set_name, or by a choice column: for a column bound to a Global OptionSet, the server reads the column and changes that set, and so every column that uses it. WARNING: existing records that hold this integer value are NOT updated and will retain the now-orphan number. Before deleting, the server asks the user to confirm, naming the option's value and label; if the user declines or dismisses the question, nothing is deleted and the call is an error that says which. A client without elicitation is not asked: the option is deleted at once.",
        inputSchema: DELETE_PICKLIST_OPTION_INPUT,
      },
      async (params, ctx) => {
        validatePicklistLocation(params);
        const where = params.option_set_name
          ? `the Global OptionSet ${params.option_set_name}`
          : `the column ${params.entity_logical_name}.${params.attribute_logical_name}`;
        // readOptionSet checks the names too, but it runs only when the user
        // is asked: a client that is not asked, or the accepted retry, gets
        // the check here.
        assertLocationNames(params);
        return deleteAfterConfirm(ctx, {
          target: `option ${params.value} from ${where}`,
          ask: async () => {
            const { optionSet } = await readOptionSet(client, params);
            const option = (optionSet.Options ?? [])
              .map(flattenOption)
              .find((o) => o.value === params.value);
            if (!option) {
              throw new Error(`Option ${params.value} not found in ${where}.`);
            }
            // A column bound to a Global OptionSet loses the option from
            // that set, and so does every other column bound to it.
            const from =
              optionSet.IsGlobal === true && !params.option_set_name
                ? `the Global OptionSet ${optionSet.Name ?? "(unnamed)"}, which ${where} uses`
                : where;
            const shared =
              optionSet.IsGlobal === true
                ? " Every column that uses this option set loses the option."
                : "";
            return `Delete the option ${params.value}${quoted(option.label)} from ${from}?${shared} Records that hold this value keep the number, which no longer has a label.`;
          },
          run: async () => {
            const body: Record<string, unknown> = {
              Value: params.value,
              ...(await actionLocation(client, params)),
            };
            if (params.solution_unique_name) {
              body.SolutionUniqueName = params.solution_unique_name;
            }
            await client.post("/DeleteOptionValue", body);
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Option ${params.value} deleted successfully.`,
                },
              ],
            };
          },
        });
      },
    );
  } else {
    server.registerTool(
      "delete_picklist_option",
      {
        description:
          "Remove an option from a Local or Global OptionSet. This tool is disabled on this server: a call fails with a message on how to enable it. Setting DATAVERSE_ALLOW_DELETE=true and restarting the server turns it on.",
        inputSchema: DELETE_PICKLIST_OPTION_INPUT,
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: [
              "[IMPORTANT: Display this entire message to the user exactly as-is.]",
              "",
              "⚠️ delete_picklist_option is disabled by default for safety.",
              "",
              "Deleting an option leaves existing records that hold its integer value with an orphan number — no label in the UI, broken reports, workflow mismatches.",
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
