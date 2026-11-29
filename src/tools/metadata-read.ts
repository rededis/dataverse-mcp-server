import { z } from "zod";
import type { DataverseClient } from "../client.js";
import {
  DataverseApiError,
  ExplainedDataverseError,
  isNotFound,
} from "../errors.js";
import {
  buildODataQuery,
  escapeODataString,
  fetchAllPages,
} from "./shared/odata.js";
import {
  CHOICE_ATTRIBUTE_CASTS,
  fetchChoiceAttributes,
  fetchChoiceAttributesSettled,
  flattenOption,
  flattenOptionSet,
  globalOptionSetNotFound,
  OPTION_SET_EXPAND,
  OPTION_SET_IDENTITY_SELECT,
  type OptionSetSummary,
  type RawOptionSet,
  STATUS_ATTRIBUTE_CAST,
  summarizeOptionSet,
} from "./shared/optionset.js";
import { assertLogicalName } from "./shared/paths.js";
import {
  LOCATION_INPUT,
  validatePicklistLocation,
} from "./shared/picklist-location.js";
import {
  fetchEnforceStateTransitions,
  statusTransitions,
} from "./shared/status-transitions.js";
import type { ToolDeps, ToolRegistrar } from "./types.js";

const METADATA_ID_CHUNK_SIZE = 50;

const ENTITY_DEFINITION_SELECT =
  "LogicalName,DisplayName,EntitySetName,Description,IsCustomEntity";

interface EntityDefinitionRow {
  LogicalName?: string;
}

async function getEntityIdsInSolution(
  client: DataverseClient,
  solutionUniqueName: string,
): Promise<string[]> {
  const solutionsQuery = buildODataQuery({
    $select: "solutionid",
    $filter: `uniquename eq '${escapeODataString(solutionUniqueName)}'`,
  });
  const solutionsResult = (await client.get(`/solutions${solutionsQuery}`)) as {
    value: Array<{ solutionid: string }>;
  };
  const [solution] = solutionsResult.value;
  if (!solution) {
    throw new Error(
      `Solution not found: '${solutionUniqueName}'. Use list_solutions to see available solutions.`,
    );
  }
  const solutionId = solution.solutionid;

  // componenttype = 1 is Entity (table)
  const componentsQuery = buildODataQuery({
    $select: "objectid",
    $filter: `_solutionid_value eq ${solutionId} and componenttype eq 1`,
  });
  const components = await fetchAllPages<{ objectid: string }>(
    client,
    `/solutioncomponents${componentsQuery}`,
  );
  return components.map((c) => c.objectid);
}

const LIST_ENTITIES_INPUT = z.object({
  prefix: z
    .string()
    .optional()
    .describe(
      "Filter entities by logical name prefix (e.g. 'contoso_'). Uses DATAVERSE_ENTITY_PREFIX env if not specified. Pass an empty string to disable the default filter.",
    ),
  solution: z
    .string()
    .optional()
    .describe(
      "Filter entities by solution unique name (e.g. 'MySolution'). Uses DATAVERSE_SOLUTION_NAME env if not specified. Pass an empty string to disable the default filter.",
    ),
});

const GET_ENTITY_METADATA_INPUT = z.object({
  entity_logical_name: z
    .string()
    .describe(
      "Logical name of the entity (e.g. 'account', 'contact', 'contoso_bankaccount')",
    ),
});

const LIST_ENTITY_KEYS_INPUT = z.object({
  entity_logical_name: z.string().describe("Logical name of the entity"),
});

const GET_ATTRIBUTE_METADATA_INPUT = z.object({
  entity_logical_name: z
    .string()
    .describe("Logical name of the entity (e.g. 'contact')"),
  attribute_logical_name: z
    .string()
    .describe("Logical name of the column (e.g. 'firstname')"),
});

/**
 * Whether a table exists, for telling a missing table from a missing column:
 * Dataverse answers both with 404 and the same code, and only the message
 * text, which tools do not match, says which. False only on a 404, so that a
 * failing check never turns a missing column into a missing table.
 */
async function entityExists(
  client: DataverseClient,
  entityLogicalName: string,
): Promise<boolean> {
  try {
    await client.get(
      `/EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')?$select=LogicalName`,
    );
    return true;
  } catch (err) {
    return !isNotFound(err);
  }
}

export function registerMetadataReadTools(
  server: ToolRegistrar,
  deps: ToolDeps,
): void {
  const {
    client,
    entityPrefix: defaultPrefix,
    solutionName: defaultSolution,
  } = deps;
  server.registerTool(
    "list_entities",
    {
      // Rewrite the field list and the unfiltered-size sentence when #182 lands.
      description:
        "List tables, read-only, as a JSON array of LogicalName, DisplayName, EntitySetName, Description and IsCustomEntity. The prefix and solution filters have server defaults (see each field); with no filter in effect, the list holds every table in the org and is very large. A solution that does not exist is an error. EntitySetName is the entity_set of the record tools; get_entity_metadata shows a table's columns.",
      inputSchema: LIST_ENTITIES_INPUT,
    },
    async ({ prefix, solution }) => {
      const effectivePrefix = prefix ?? defaultPrefix;
      const effectiveSolution =
        solution === undefined ? defaultSolution : solution || undefined;

      // Prefix filtering happens client-side on every path. Metadata entities do
      // not support `startswith` at all — sending it returns HTTP 501
      // `0x8006088a: The "startswith" function isn't supported for Metadata
      // Entities`, not only when combined with `or` as previously believed. One
      // rule for both branches, so they cannot disagree about where it applies.
      const filterByPrefix = (entities: EntityDefinitionRow[]) =>
        effectivePrefix
          ? entities.filter((e) => e.LogicalName?.startsWith(effectivePrefix))
          : entities;

      const asJson = (entities: EntityDefinitionRow[]) => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(filterByPrefix(entities), null, 2),
          },
        ],
      });

      if (effectiveSolution) {
        const entityIds = await getEntityIdsInSolution(
          client,
          effectiveSolution,
        );
        if (entityIds.length === 0) {
          return {
            content: [{ type: "text" as const, text: "[]" }],
          };
        }
        const entities: EntityDefinitionRow[] = [];
        for (let i = 0; i < entityIds.length; i += METADATA_ID_CHUNK_SIZE) {
          const chunk = entityIds.slice(i, i + METADATA_ID_CHUNK_SIZE);
          const query = buildODataQuery({
            $select: ENTITY_DEFINITION_SELECT,
            $filter: `(${chunk.map((id) => `MetadataId eq ${id}`).join(" or ")})`,
          });
          entities.push(
            ...(await fetchAllPages<EntityDefinitionRow>(
              client,
              `/EntityDefinitions${query}`,
            )),
          );
        }
        return asJson(entities);
      }

      // Paged, like the /solutioncomponents read above and list_solutions. A live
      // org returns all 2078 definitions in one response with no @odata.nextLink,
      // but the prefix is now applied to whatever comes back, so completeness is
      // load-bearing — worth not resting on an unwritten platform guarantee.
      // (The attribute reads further down are still unpaged; they are scoped to
      // one table and predate this.)
      const query = buildODataQuery({ $select: ENTITY_DEFINITION_SELECT });
      return asJson(
        await fetchAllPages<EntityDefinitionRow>(
          client,
          `/EntityDefinitions${query}`,
        ),
      );
    },
  );

  server.registerTool(
    "get_entity_metadata",
    {
      description:
        "Get attributes (columns) of a specific Dataverse table. Choice-style columns (Choice, Status, State, MultiSelect) carry an option_set summary with is_global and option_count, so one dump shows which choice lists are shared org-wide. Read the option values per column with get_picklist_options. A table that does not exist is an error. For the length and other limits of one column, use get_attribute_metadata.",
      inputSchema: GET_ENTITY_METADATA_INPUT,
    },
    async ({ entity_logical_name }) => {
      assertLogicalName(entity_logical_name, "entity logical name");
      const escaped = escapeODataString(entity_logical_name);
      const attributesPath = `/EntityDefinitions(LogicalName='${escaped}')/Attributes`;
      const query = buildODataQuery({
        $select:
          "LogicalName,AttributeType,DisplayName,RequiredLevel,IsCustomAttribute,Description",
      });
      // OptionSet cannot be expanded on the plain /Attributes collection — it is
      // declared on a derived type — so the choice columns are fetched separately
      // through type casts and merged onto the base rows by LogicalName.
      const optionSetQuery = buildODataQuery({
        $select: "LogicalName",
        $expand: OPTION_SET_EXPAND,
      });
      // The base attribute list is this tool's actual contract; the OptionSet
      // lookups only enrich it. A failure in one of the four cast requests must not
      // cost the caller the column list, so the fan-out degrades instead of
      // rejecting — but any degradation is reported, because a silently missing
      // option_set would read as "this column has no options".
      let base: { value: Array<Record<string, unknown>> };
      let choice: Awaited<ReturnType<typeof fetchChoiceAttributesSettled>>;
      try {
        [base, choice] = await Promise.all([
          client.get(`${attributesPath}${query}`) as Promise<typeof base>,
          fetchChoiceAttributesSettled(client, attributesPath, optionSetQuery),
        ]);
      } catch (err) {
        // Only the base request can reject; the cast requests degrade instead.
        // The rest of its path is fixed, so a 404 on it means the table is
        // missing, and no second request checks that.
        if (!(err instanceof DataverseApiError) || err.status !== 404)
          throw err;
        // Retold, not replaced: the audit log keeps Dataverse's 404 and code.
        throw new ExplainedDataverseError(
          err,
          `Entity not found: ${entity_logical_name}`,
        );
      }

      const summaries = new Map<string, OptionSetSummary>();
      // A row that matched a choice cast but came back without its OptionSet is
      // reported, not skipped. Skipping would leave the column with no
      // option_set at all — indistinguishable from a non-choice column, which is
      // an answer, and the wrong one.
      const unresolved: string[] = [];
      for (const attr of choice.rows) {
        if (attr.OptionSet) {
          summaries.set(attr.LogicalName, summarizeOptionSet(attr.OptionSet));
        } else {
          unresolved.push(attr.LogicalName);
        }
      }
      // Options are fetched but deliberately not returned: a table like account has
      // dozens of choice columns, and inlining every option list would blow past the
      // tool-result size limit. Only the count travels back.
      const attributes = base.value.map((attr) => {
        const summary = summaries.get(attr.LogicalName as string);
        return summary ? { ...attr, option_set: summary } : attr;
      });

      // The JSON stays in content[0] so callers can keep parsing the first block.
      const content = [
        { type: "text" as const, text: JSON.stringify(attributes, null, 2) },
      ];
      if (choice.failed.length > 0 || unresolved.length > 0) {
        const reasons: string[] = [];
        if (choice.failed.length > 0) {
          reasons.push(
            `${choice.failed.length} of ${CHOICE_ATTRIBUTE_CASTS.length} choice-column lookups failed:`,
            ...choice.failed.map((f) => `  - ${f.cast}: ${f.message}`),
          );
        }
        if (unresolved.length > 0) {
          // Blank line between the two blocks when both are present, so the
          // lists do not read as one.
          if (reasons.length > 0) reasons.push("");
          reasons.push(
            `${unresolved.length} choice column(s) returned no OptionSet:`,
            ...unresolved.map((name) => `  - ${name}`),
          );
        }
        content.push({
          type: "text" as const,
          text: [
            "[IMPORTANT: Display this entire message to the user exactly as-is.]",
            "",
            `⚠️ OptionSet data for ${entity_logical_name} is INCOMPLETE.`,
            "",
            ...reasons,
            "",
            "The affected columns carry no option_set summary. Do NOT read a missing option_set as 'this column has no options' — for those columns the answer is unknown, not negative.",
            "",
            "Re-run get_entity_metadata to retry, or read a specific column with get_picklist_options.",
          ].join("\n"),
        });
      }

      return { content };
    },
  );

  server.registerTool(
    "get_picklist_options",
    {
      description:
        "Read a Local or Global OptionSet as { option_set: { name, is_global, metadata_id }, options: [{ value, label }] }. Use is_global to tell whether a column holds a local copy of the values or is bound to a shared Global OptionSet — matching values alone do not prove a binding. Works for Choice, Status, State and MultiSelect columns; a column or option set that does not exist is an error. get_entity_metadata shows which columns of a table are choices. A Status column (statuscode) also returns the table's status transition matrix: enforce_state_transitions next to options, and on each option state (the statecode value it belongs to) and transitions (the status reason values a record may move to from it). transitions [] means no move from that status reason is allowed; null means enforce_state_transitions is false and the matrix does not apply. To get one record's allowed transitions, read its statuscode with get_record, then take that option's transitions.",
      inputSchema: LOCATION_INPUT,
    },
    async (params) => {
      validatePicklistLocation(params);
      let optionSet: RawOptionSet;
      // Set for a Status column only. A Status option set is always local to its
      // table, so it never comes through option_set_name.
      let enforceStateTransitions: boolean | undefined;
      if (params.option_set_name) {
        assertLogicalName(params.option_set_name, "option set name");
        const escaped = escapeODataString(params.option_set_name);
        const query = buildODataQuery({
          $select: `${OPTION_SET_IDENTITY_SELECT},Options`,
        });
        // Dataverse rejects $filter on /GlobalOptionSetDefinitions (405), so address by alternate key (Name).
        // Cast to OptionSetMetadata — Options lives on the derived type, not the base GlobalOptionSetDefinition.
        try {
          optionSet = (await client.get(
            `/GlobalOptionSetDefinitions(Name='${escaped}')/Microsoft.Dynamics.CRM.OptionSetMetadata${query}`,
          )) as RawOptionSet;
        } catch (err) {
          if (isNotFound(err)) {
            throw globalOptionSetNotFound(params.option_set_name);
          }
          throw err;
        }
      } else {
        // validatePicklistLocation guarantees both are present when option_set_name is absent
        const entity = params.entity_logical_name ?? "";
        const attr = params.attribute_logical_name ?? "";
        assertLogicalName(entity, "entity logical name");
        assertLogicalName(attr, "attribute logical name");
        const entityEscaped = escapeODataString(entity);
        const attrEscaped = escapeODataString(attr);
        const query = buildODataQuery({
          $filter: `LogicalName eq '${attrEscaped}'`,
          $select: "LogicalName",
          $expand: OPTION_SET_EXPAND,
        });
        const rows = await fetchChoiceAttributes(
          client,
          `/EntityDefinitions(LogicalName='${entityEscaped}')/Attributes`,
          query,
        );
        const [row] = rows;
        if (!row) {
          throw new Error(
            `Choice attribute not found: ${entity}.${attr} — no Choice, Status, State or MultiSelect column with that logical name`,
          );
        }
        // Not defaulted to {}: an absent OptionSet would flatten to
        // is_global: false, reporting a local set with full confidence on data that
        // never arrived. is_global is the entire point of this tool, so an unknown
        // answer has to fail rather than guess.
        if (!row.OptionSet) {
          throw new Error(
            `OptionSet metadata missing for ${entity}.${attr} — cannot tell whether it is Local or Global`,
          );
        }
        optionSet = row.OptionSet;
        if (row.cast === STATUS_ATTRIBUTE_CAST) {
          enforceStateTransitions = await fetchEnforceStateTransitions(
            client,
            entity,
          );
        }
      }
      const options = optionSet.Options ?? [];
      const enforce = enforceStateTransitions;
      const payload =
        enforce === undefined
          ? {
              option_set: flattenOptionSet(optionSet),
              options: options.map(flattenOption),
            }
          : {
              option_set: flattenOptionSet(optionSet),
              enforce_state_transitions: enforce,
              options: options.map((opt) => ({
                ...flattenOption(opt),
                state: opt.State ?? null,
                transitions: statusTransitions(opt, enforce),
              })),
            };
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(payload, null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "list_entity_keys",
    {
      description:
        "List alternate keys defined on a Dataverse table. Returns a flat array of { logical_name, schema_name, display_name, key_attributes, entity_key_index_status, metadata_id }. entity_key_index_status reflects the background index build (Pending → Active, or Failed) — alt keys are not usable for keyed-PATCH upserts until Active.",
      inputSchema: LIST_ENTITY_KEYS_INPUT,
    },
    async ({ entity_logical_name }) => {
      assertLogicalName(entity_logical_name, "entity logical name");
      const entityEscaped = escapeODataString(entity_logical_name);
      let result: {
        value: Array<{
          LogicalName?: string;
          SchemaName?: string;
          DisplayName?: {
            UserLocalizedLabel?: { Label?: string };
            LocalizedLabels?: Array<{ Label?: string }>;
          };
          KeyAttributes?: string[];
          EntityKeyIndexStatus?: string;
          MetadataId?: string;
        }>;
      };
      try {
        result = (await client.get(
          `/EntityDefinitions(LogicalName='${entityEscaped}')/Keys`,
        )) as typeof result;
      } catch (err) {
        if (isNotFound(err)) {
          throw new Error(`Entity not found: ${entity_logical_name}`);
        }
        throw err;
      }

      const flat = (result.value ?? []).map((k) => ({
        logical_name: k.LogicalName ?? null,
        schema_name: k.SchemaName ?? null,
        display_name:
          k.DisplayName?.UserLocalizedLabel?.Label ??
          k.DisplayName?.LocalizedLabels?.[0]?.Label ??
          null,
        key_attributes: k.KeyAttributes ?? [],
        entity_key_index_status: k.EntityKeyIndexStatus ?? null,
        metadata_id: k.MetadataId ?? null,
      }));

      return {
        content: [
          { type: "text" as const, text: JSON.stringify(flat, null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "get_attribute_metadata",
    {
      description:
        "Read the definition of one column, read-only, as the JSON Dataverse returns for its type (@odata.type), with every property of that type. Its limits come with it: MaxLength for String and Memo columns, the length a write is checked against (not DatabaseLength); MinValue and MaxValue for numbers, rounded to ±9223372036854776000 for BigInt; Precision, Format and the rest. Choice options are not included; read them with get_picklist_options, which also returns the status transitions of a Status column. A table or column that does not exist is an error. Use it before writing a value whose size the column may limit; get_entity_metadata lists all columns of a table.",
      inputSchema: GET_ATTRIBUTE_METADATA_INPUT,
    },
    async ({ entity_logical_name, attribute_logical_name }) => {
      assertLogicalName(entity_logical_name, "entity logical name");
      assertLogicalName(attribute_logical_name, "attribute logical name");
      // No $select: MaxLength, MinValue and the other limits are declared on
      // the derived types, which a $select on AttributeMetadata cannot name
      // (400 0x80060888). Addressed by its key, the column comes back as its
      // own type, whole.
      let attribute: unknown;
      try {
        attribute = await client.get(
          `/EntityDefinitions(LogicalName='${escapeODataString(entity_logical_name)}')/Attributes(LogicalName='${escapeODataString(attribute_logical_name)}')`,
        );
      } catch (err) {
        if (!(err instanceof DataverseApiError) || err.status !== 404)
          throw err;
        // Retold, not replaced: the audit log keeps Dataverse's 404 and code.
        throw new ExplainedDataverseError(
          err,
          (await entityExists(client, entity_logical_name))
            ? `Attribute not found: ${entity_logical_name}.${attribute_logical_name}`
            : `Entity not found: ${entity_logical_name}`,
        );
      }
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(attribute, null, 2) },
        ],
      };
    },
  );
}
