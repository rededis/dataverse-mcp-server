import { z } from "zod";
import type { DataverseClient } from "../../client.js";
import { DataverseTimeoutError, isNotFound } from "../../errors.js";
import { confirmingDelete, quoted } from "../shared/confirm.js";
import { buildODataQuery, escapeODataString } from "../shared/odata.js";
import {
  globalOptionSetNotFound,
  localizedLabel,
  type OptionLabel,
} from "../shared/optionset.js";
import { assertLogicalName } from "../shared/paths.js";
import type { ToolDeps, ToolRegistrar } from "../types.js";

const ATTRIBUTE_ODATA_TYPE_MAP: Record<string, string> = {
  String: "Microsoft.Dynamics.CRM.StringAttributeMetadata",
  Integer: "Microsoft.Dynamics.CRM.IntegerAttributeMetadata",
  BigInt: "Microsoft.Dynamics.CRM.BigIntAttributeMetadata",
  Decimal: "Microsoft.Dynamics.CRM.DecimalAttributeMetadata",
  Double: "Microsoft.Dynamics.CRM.DoubleAttributeMetadata",
  Money: "Microsoft.Dynamics.CRM.MoneyAttributeMetadata",
  DateTime: "Microsoft.Dynamics.CRM.DateTimeAttributeMetadata",
  Uniqueidentifier: "Microsoft.Dynamics.CRM.UniqueIdentifierAttributeMetadata",
  Memo: "Microsoft.Dynamics.CRM.MemoAttributeMetadata",
  Boolean: "Microsoft.Dynamics.CRM.BooleanAttributeMetadata",
  Picklist: "Microsoft.Dynamics.CRM.PicklistAttributeMetadata",
};

function buildLabel(label: string, languageCode = 1033) {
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

const AttributeSchema = z.object({
  logical_name: z.string().describe("Logical name (e.g. 'contoso_amount')"),
  type: z
    .enum([
      "String",
      "Integer",
      "BigInt",
      "Decimal",
      "Double",
      "Money",
      "DateTime",
      "Uniqueidentifier",
      "Memo",
      "Boolean",
      "Picklist",
    ])
    .describe("Attribute type"),
  display_name: z.string().describe("Display name"),
  description: z.string().optional().describe("Description"),
  required: z
    .enum(["None", "ApplicationRequired", "SystemRequired"])
    .optional()
    .describe("Required level (default: None)"),
  max_length: z.number().optional().describe("Max length for String/Memo"),
  min_value: z.number().optional().describe("Min value for numeric types"),
  max_value: z.number().optional().describe("Max value for numeric types"),
  precision: z
    .number()
    .optional()
    .describe("Decimal precision for Decimal/Money"),
  options: z
    .array(z.object({ label: z.string(), value: z.number() }))
    .optional()
    .describe(
      "Options for Boolean (2 items: false=0, true=1) or Picklist types. Creates a Local OptionSet owned by this one column; mutually exclusive with global_option_set.",
    ),
  global_option_set: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Picklist only: bind the column to an existing Global OptionSet by its set name (e.g. 'contoso_sourceset') so the column shares one org-wide list instead of a private copy. Mutually exclusive with options.",
    ),
  date_format: z
    .enum(["DateOnly", "DateAndTime"])
    .optional()
    .describe(
      "DateTime only: UI presentation — 'DateOnly' hides the time picker (calendar columns), 'DateAndTime' shows both (default).",
    ),
  date_behavior: z
    .enum(["UserLocal", "DateOnly", "TimeZoneIndependent"])
    .optional()
    .describe(
      "DateTime only: storage/projection semantics. 'UserLocal' (default) shifts by viewer's TZ; 'DateOnly' stores a calendar date (requires date_format=DateOnly); 'TimeZoneIndependent' stores wall-clock time identical across TZs. Per Microsoft docs, changing DateTimeBehavior on an existing column is a one-way operation (UserLocal → other) and cannot be reverted.",
    ),
});

type AttributeInput = z.infer<typeof AttributeSchema>;

interface DateTimeFields {
  type?: string;
  date_format?: "DateOnly" | "DateAndTime";
  date_behavior?: "UserLocal" | "DateOnly" | "TimeZoneIndependent";
}

function validateDateTimeFields(attr: DateTimeFields): void {
  const usedDateFields =
    attr.date_format !== undefined || attr.date_behavior !== undefined;
  if (usedDateFields && attr.type !== "DateTime") {
    throw new Error(
      "date_format and date_behavior apply only to DateTime attributes",
    );
  }
  if (
    attr.date_format === "DateOnly" &&
    attr.date_behavior !== undefined &&
    attr.date_behavior !== "DateOnly"
  ) {
    throw new Error(
      `DateOnly format requires DateOnly behavior, got: ${attr.date_behavior}`,
    );
  }
}

interface OptionSetFields {
  type?: string;
  options?: unknown[];
  global_option_set?: string;
}

// Rejecting the both-supplied case is not defensive tidiness: sending an inline
// OptionSet alongside a global binding makes Dataverse silently drop the binding
// and create a local copy instead — verified live. Failing here turns a silently
// wrong column into an error the caller can act on.
function validateOptionSetFields(attr: OptionSetFields): void {
  if (attr.global_option_set === undefined) return;
  if (attr.type !== "Picklist") {
    throw new Error(
      `global_option_set applies only to Picklist attributes, got: ${attr.type}`,
    );
  }
  // Presence, not emptiness: `options: []` is still the caller asking for a Local
  // OptionSet, so pairing it with a binding is the same contradiction as a
  // populated array. Testing `.length` here would let the empty case through and
  // silently bind — the exact "prefer one without saying so" behaviour this
  // rejects.
  if (attr.options !== undefined) {
    throw new Error(
      "options and global_option_set are mutually exclusive: 'options' creates a Local OptionSet owned by this column, 'global_option_set' binds the column to an existing shared one. Pick one.",
    );
  }
}

// Resolves a Global OptionSet's name to its MetadataId.
//
// Binding a column to a global set requires the GUID specifically. The docs say
// the alternate key by name — GlobalOptionSetDefinitions(Name='x') — works as a
// binding target too, but a real org rejects it with HTTP 500 "Guid should
// contain 32 digits with 4 dashes", so the name has to be resolved first.
async function resolveGlobalOptionSetId(
  client: DataverseClient,
  name: string,
): Promise<string> {
  const query = buildODataQuery({ $select: "MetadataId" });
  let result: { MetadataId?: string };
  try {
    result = (await client.get(
      `/GlobalOptionSetDefinitions(Name='${escapeODataString(name)}')/Microsoft.Dynamics.CRM.OptionSetMetadata${query}`,
    )) as { MetadataId?: string };
  } catch (err) {
    if (isNotFound(err)) {
      throw globalOptionSetNotFound(name);
    }
    throw err;
  }
  if (!result.MetadataId) throw globalOptionSetNotFound(name);
  return result.MetadataId;
}

// Resolves every distinct global set named across a batch of attributes, once
// each, so create_entity with several columns on the same set costs one lookup.
async function globalOptionSetIdsByName(
  client: DataverseClient,
  attributes: AttributeInput[],
): Promise<Map<string, string>> {
  const names = [
    ...new Set(
      attributes
        .map((a) => a.global_option_set)
        .filter((n): n is string => n !== undefined),
    ),
  ];
  const pairs = await Promise.all(
    names.map(
      async (name) =>
        [name, await resolveGlobalOptionSetId(client, name)] as const,
    ),
  );
  return new Map(pairs);
}

function buildAttributeBodyBound(
  attr: AttributeInput,
  globalIds: Map<string, string>,
): Record<string, unknown> {
  // Tested for presence, matching validateOptionSetFields and the resolver's own
  // filter. A truthy test would disagree with both about the empty string, and
  // three checks that classify the same value differently is how a value ends up
  // taking a path nobody meant it to.
  return buildAttributeBody(
    attr,
    attr.global_option_set !== undefined
      ? globalIds.get(attr.global_option_set)
      : undefined,
  );
}

/**
 * @internal Exported for its tests: a pure function from a column spec to a
 * request body, checked case by case against a table rather than through a
 * tool call (#123).
 */
export function buildAttributeBody(
  attr: AttributeInput,
  globalOptionSetId?: string,
): Record<string, unknown> {
  validateDateTimeFields(attr);
  validateOptionSetFields(attr);
  // Both directions, because the pair is the contract: an id without a name is
  // as wrong as a name without an id, and this function is exported, so the
  // mismatch can arrive from a caller that never went through the resolver.
  if (attr.global_option_set !== undefined && !globalOptionSetId) {
    throw new Error(
      `global_option_set '${attr.global_option_set}' was not resolved to a MetadataId before building the request body`,
    );
  }
  if (globalOptionSetId && attr.global_option_set === undefined) {
    throw new Error(
      "a global OptionSet MetadataId was supplied for an attribute that does not name a global_option_set",
    );
  }

  const body: Record<string, unknown> = {
    "@odata.type": ATTRIBUTE_ODATA_TYPE_MAP[attr.type],
    LogicalName: attr.logical_name,
    SchemaName:
      attr.logical_name.charAt(0).toUpperCase() + attr.logical_name.slice(1),
    DisplayName: buildLabel(attr.display_name),
    RequiredLevel: { Value: attr.required || "None" },
  };

  if (attr.description) body.Description = buildLabel(attr.description);
  if (attr.max_length !== undefined) body.MaxLength = attr.max_length;
  if (attr.min_value !== undefined) body.MinValue = attr.min_value;
  if (attr.max_value !== undefined) body.MaxValue = attr.max_value;
  if (attr.precision !== undefined) body.Precision = attr.precision;

  if (attr.type === "DateTime") {
    if (attr.date_format) body.Format = attr.date_format;
    // DateTimeBehavior is wrapped in { Value: ... } per Dataverse OData spec
    // (common gotcha — Format is a bare string but Behavior is a typed object)
    if (attr.date_behavior)
      body.DateTimeBehavior = { Value: attr.date_behavior };
  }

  if (attr.type === "Boolean") {
    const falseOption = attr.options?.find((o) => o.value === 0) ?? {
      label: "No",
      value: 0,
    };
    const trueOption = attr.options?.find((o) => o.value === 1) ?? {
      label: "Yes",
      value: 1,
    };
    body.OptionSet = {
      "@odata.type": "Microsoft.Dynamics.CRM.BooleanOptionSetMetadata",
      TrueOption: {
        Value: trueOption.value,
        Label: buildLabel(trueOption.label),
      },
      FalseOption: {
        Value: falseOption.value,
        Label: buildLabel(falseOption.label),
      },
    };
  }

  if (attr.type === "Picklist") {
    if (globalOptionSetId) {
      // A global set is attached through the GlobalOptionSet navigation property,
      // never as an inline OptionSet: Dataverse rejects an inline one carrying
      // IsGlobal true with "Only Local option set can be created through the
      // attribute create". The binding takes the MetadataId, not the name.
      body["GlobalOptionSet@odata.bind"] =
        `/GlobalOptionSetDefinitions(${globalOptionSetId})`;
    } else {
      if (!attr.options?.length) {
        throw new Error(
          "Picklist attributes require either a non-empty 'options' array (Local OptionSet) or 'global_option_set' (bind to an existing Global OptionSet).",
        );
      }
      body.OptionSet = {
        "@odata.type": "Microsoft.Dynamics.CRM.OptionSetMetadata",
        IsGlobal: false,
        Options: attr.options.map((opt) => ({
          Value: opt.value,
          Label: buildLabel(opt.label),
        })),
      };
    }
  }

  return body;
}

// Common componenttype int → friendly name. Hand-curated from Microsoft docs:
// https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/reference/dependency
// Covers the types most likely to appear as attribute dependencies; unknown
// values fall back to "ComponentType_<N>" so the caller still sees the raw int.
const COMPONENT_TYPE_NAMES: Record<number, string> = {
  1: "Entity",
  2: "Attribute",
  3: "Relationship",
  9: "OptionSet",
  10: "EntityRelationship",
  14: "EntityKey",
  20: "Role",
  22: "DisplayString",
  24: "Form",
  25: "Organization",
  26: "SavedQuery",
  27: "Workflow",
  29: "Report",
  31: "ReportCategory",
  32: "ReportEntity",
  46: "DuplicateRule",
  59: "SavedQueryVisualization",
  60: "SystemForm",
  61: "WebResource",
  62: "SiteMap",
  65: "HierarchyRule",
  66: "CustomControl",
  70: "FieldSecurityProfile",
  71: "FieldPermission",
  80: "AppModule",
  90: "PluginAssembly",
  91: "PluginType",
  92: "SDKMessageProcessingStep",
  93: "SDKMessageProcessingStepImage",
  102: "Workflow",
  103: "ConvertRule",
  150: "Theme",
  152: "ConnectionRole",
  166: "SLA",
};

// Per-componenttype info to do best-effort name resolution from the dep's
// objectid back to a human-readable name. Component types not listed here
// keep `name: null` in the output (caller still gets the raw object_id).
interface DependencyResolver {
  entitySet: string;
  idField: string;
  nameField: string;
}

const DEPENDENCY_RESOLVERS: Record<number, DependencyResolver> = {
  26: { entitySet: "savedqueries", idField: "savedqueryid", nameField: "name" },
  27: { entitySet: "workflows", idField: "workflowid", nameField: "name" },
  29: { entitySet: "reports", idField: "reportid", nameField: "name" },
  60: { entitySet: "systemforms", idField: "formid", nameField: "name" },
  61: {
    entitySet: "webresourceset",
    idField: "webresourceid",
    nameField: "name",
  },
  70: {
    entitySet: "fieldsecurityprofiles",
    idField: "fieldsecurityprofileid",
    nameField: "name",
  },
  80: { entitySet: "appmodules", idField: "appmoduleid", nameField: "name" },
  92: {
    entitySet: "sdkmessageprocessingsteps",
    idField: "sdkmessageprocessingstepid",
    nameField: "name",
  },
  102: { entitySet: "workflows", idField: "workflowid", nameField: "name" },
};

interface RawDependency {
  dependentcomponenttype: number;
  dependentcomponentobjectid: string;
}

interface FlatDependency {
  component_type: number;
  component_type_name: string;
  object_id: string;
  name: string | null;
}

async function resolveDependencyNames(
  client: DataverseClient,
  componentType: number,
  ids: string[],
): Promise<Map<string, string>> {
  const resolver = DEPENDENCY_RESOLVERS[componentType];
  if (!resolver) return new Map();

  const filter = ids.map((id) => `${resolver.idField} eq ${id}`).join(" or ");
  const query = buildODataQuery({
    $filter: filter,
    $select: `${resolver.idField},${resolver.nameField}`,
  });
  const result = (await client.get(`/${resolver.entitySet}${query}`)) as {
    value: Array<Record<string, string>>;
  };
  const map = new Map<string, string>();
  for (const row of result.value) {
    const id = row[resolver.idField];
    const name = row[resolver.nameField];
    if (id && name) map.set(id, name);
  }
  return map;
}

const DELETE_ENTITY_KEY_INPUT = z.object({
  entity_logical_name: z.string().describe("Logical name of the entity"),
  key_logical_name: z
    .string()
    .describe("Logical name of the alternate key to delete"),
});

const CREATE_ENTITY_INPUT = z.object({
  logical_name: z
    .string()
    .describe("Logical name with publisher prefix (e.g. 'contoso_newtable')"),
  display_name: z.string().describe("Display name"),
  display_collection_name: z.string().describe("Plural display name"),
  description: z.string().optional().describe("Table description"),
  primary_attribute_name: z
    .string()
    .optional()
    .describe(
      "Logical name for primary name attribute (default: '{prefix}_name')",
    ),
  primary_attribute_display_name: z
    .string()
    .optional()
    .describe("Display name for primary name attribute (default: 'Name')"),
  ownership_type: z
    .enum(["UserOwned", "OrganizationOwned"])
    .optional()
    .describe("Ownership type (default: UserOwned)"),
  has_notes: z
    .boolean()
    .optional()
    .describe(
      "Enable notes and attachments on the table (default: false). Cannot be turned off once enabled.",
    ),
  has_activities: z
    .boolean()
    .optional()
    .describe(
      "Enable activities on the table (default: false). Cannot be turned off once enabled.",
    ),
  attributes: z
    .array(AttributeSchema)
    .optional()
    .describe("Additional attributes to create with the entity"),
});

const ADD_ATTRIBUTE_INPUT = z.object({
  entity_logical_name: z.string().describe("Logical name of the entity"),
  attribute: AttributeSchema.describe(
    "The column to add: logical_name with the publisher prefix, type and display_name, plus the settings for its type (max_length, options, date_format and so on).",
  ),
});

const CREATE_RELATIONSHIP_INPUT = z.object({
  type: z.enum(["OneToMany", "ManyToMany"]).describe("Relationship type"),
  primary_entity: z
    .string()
    .describe("Primary (referenced) entity logical name"),
  related_entity: z
    .string()
    .describe("Related (referencing) entity logical name"),
  schema_name: z.string().describe("Unique schema name for the relationship"),
  lookup_name: z
    .string()
    .optional()
    .describe("Logical name for lookup attribute (OneToMany only)"),
  lookup_display_name: z
    .string()
    .optional()
    .describe("Display name for lookup attribute (OneToMany only)"),
});

const UPDATE_ATTRIBUTE_INPUT = z.object({
  entity_logical_name: z.string().describe("Logical name of the entity"),
  attribute_logical_name: z
    .string()
    .describe("Logical name of the column to update"),
  type: z
    .enum([
      "String",
      "Integer",
      "BigInt",
      "Decimal",
      "Double",
      "Money",
      "DateTime",
      "Uniqueidentifier",
      "Memo",
      "Boolean",
      "Picklist",
    ])
    .describe(
      "Current type of the attribute (required to build the correct metadata discriminator; must match the existing type — type changes are not allowed)",
    ),
  display_name: z.string().optional().describe("New display name"),
  description: z.string().optional().describe("New description"),
  required: z
    .enum(["None", "ApplicationRequired", "SystemRequired"])
    .optional()
    .describe("New required level"),
  max_length: z
    .number()
    .optional()
    .describe("New max length (String/Memo only)"),
  min_value: z
    .number()
    .optional()
    .describe("New min value (numeric types only)"),
  max_value: z
    .number()
    .optional()
    .describe("New max value (numeric types only)"),
  precision: z
    .number()
    .optional()
    .describe("New precision (Decimal/Money only)"),
  date_format: z
    .enum(["DateOnly", "DateAndTime"])
    .optional()
    .describe(
      "DateTime only: change UI presentation. See add_attribute for semantics.",
    ),
  date_behavior: z
    .enum(["UserLocal", "DateOnly", "TimeZoneIndependent"])
    .optional()
    .describe(
      "DateTime only: change storage semantics. ONE-WAY per Microsoft — you can switch from UserLocal to DateOnly or TimeZoneIndependent once, but cannot switch back or between the non-UserLocal values. Dataverse will return 400 if the behavior is already locked.",
    ),
  language_code: z
    .number()
    .optional()
    .describe("Language code for labels (default: 1033)"),
  merge_labels: z
    .boolean()
    .optional()
    .describe(
      "If true, preserve existing localized labels in other languages; if false (default), replace all localized labels with just the new one.",
    ),
});

const DELETE_ATTRIBUTE_INPUT = z.object({
  entity_logical_name: z.string().describe("Logical name of the entity"),
  attribute_logical_name: z
    .string()
    .describe("Logical name of the column to delete"),
});

const DELETE_ATTRIBUTE_DISABLED_INPUT = z.object({
  entity_logical_name: z.string().describe("Logical name of the entity"),
  attribute_logical_name: z.string().describe("Logical name of the column"),
});

const GET_ATTRIBUTE_DEPENDENCIES_INPUT = z.object({
  entity_logical_name: z.string().describe("Logical name of the entity"),
  attribute_logical_name: z.string().describe("Logical name of the column"),
});

const ADD_ENTITY_KEY_INPUT = z.object({
  entity_logical_name: z.string().describe("Logical name of the entity"),
  logical_name: z
    .string()
    .describe(
      "Logical name of the new key with publisher prefix (e.g. 'contoso_contactproviderkey')",
    ),
  display_name: z.string().describe("Display name for the key"),
  key_attributes: z
    .array(z.string())
    .min(1)
    .describe(
      "Logical names of attributes that compose the key (one for a single-column key, multiple for a composite key). Lookups and supported primitive types only — Dataverse rejects keys over Memo, image, or file columns.",
    ),
  solution_unique_name: z
    .string()
    .optional()
    .describe("Solution unique name (defaults to the Default Solution)"),
});

// These report only what this call itself sent and heard back. Whether
// Dataverse finished the table, or kept part of it, is not known here, so
// the agent is told how to find out rather than given a guess (#113).
function tableTimedOut(
  table: string,
  attributes: AttributeInput[],
  err: DataverseTimeoutError,
): Error {
  const withColumns = attributes.length > 0;
  const unsent = withColumns
    ? ` None of the additional columns were sent: ${logicalNames(attributes)}.`
    : "";
  const next = withColumns ? TABLE_WITH_COLUMNS_CHECK_LATER : TABLE_CHECK_LATER;
  return new Error(
    `Dataverse did not answer within ${err.timeoutMs} ms while creating table '${table}'. The table may not exist, may exist in part, or may still be in progress.${unsent} ${next}`,
    { cause: err },
  );
}

function columnFailed(
  table: string,
  attributes: AttributeInput[],
  failedIndex: number,
  err: unknown,
): Error {
  const created = attributes.slice(0, failedIndex);
  const unsent = attributes.slice(failedIndex + 1);
  const failed = attributes[failedIndex];
  if (!failed) {
    throw new Error(
      `No column at index ${failedIndex} of ${attributes.length}`,
      { cause: err },
    );
  }
  const column = failed.logical_name;
  const createdText = created.length
    ? `Columns created: ${logicalNames(created)}.`
    : "No additional columns were created.";
  const failedText =
    err instanceof DataverseTimeoutError
      ? `Dataverse did not answer within ${err.timeoutMs} ms while creating column '${column}': it may not exist or may still be in progress.`
      : `Column '${column}' failed: ${err instanceof Error ? err.message : String(err)}`;
  const unsentText = unsent.length ? ` Not sent: ${logicalNames(unsent)}.` : "";
  const next =
    err instanceof DataverseTimeoutError
      ? COLUMN_CHECK_LATER
      : "Missing columns can be added with add_attribute.";
  return new Error(
    `Table '${table}' was created. ${createdText} ${failedText}${unsentText} ${next}`,
    { cause: err },
  );
}

function entityIdMissing(table: string, attributes: AttributeInput[]): Error {
  return new Error(
    `Table '${table}' was created, but Dataverse did not return its id, so none of the additional columns were sent: ${logicalNames(attributes)}. They can be added with add_attribute.`,
  );
}

// Dataverse keeps working on a request for up to 2 minutes, and table
// definitions read meanwhile may come from a cache that lags behind, so a
// check made at once can miss what is still being created.
const WAIT_AND_CHECK =
  "Dataverse keeps working on a request for up to 2 minutes: wait that long, then check with get_entity_metadata.";

// After a table timeout the table may not exist, so the advice covers both
// outcomes: a flat "do not call create_entity again" would stop an agent from
// retrying a table that was never created (#117). Without additional columns
// there is nothing for add_attribute to add.
const TABLE_CHECK_LATER = `${WAIT_AND_CHECK} If the table exists, do not call create_entity again for it; if get_entity_metadata answers Entity not found, call create_entity again.`;
const TABLE_WITH_COLUMNS_CHECK_LATER = `${WAIT_AND_CHECK} If the table exists, add the missing columns with add_attribute and do not call create_entity again for it; if get_entity_metadata answers Entity not found, call create_entity again with the same columns.`;

// After a column timeout the table is known to exist.
const COLUMN_CHECK_LATER = `${WAIT_AND_CHECK} The table exists: add the missing columns with add_attribute and do not call create_entity again for it.`;

function logicalNames(attributes: AttributeInput[]): string {
  return attributes.map((a) => a.logical_name).join(", ");
}

export function registerSchemaTools(
  server: ToolRegistrar,
  deps: ToolDeps,
): void {
  const { client } = deps;
  const deleteAfterConfirm = confirmingDelete(deps);
  // stdio only: the development tools delete all or nothing.
  const allowDelete = deps.permissions?.delete === "*";
  server.registerTool(
    "create_entity",
    {
      // Remove the Default Solution sentence when #68 lands.
      description:
        "Create a custom table with its primary name column and, optionally, additional columns; add_attribute adds columns later and create_record adds records. Returns the new table's URL; a name that is taken is an error. If a column fails, the error says which columns were created and how to add the rest. The table lands in the Default Solution, not in yours, so list_entities filtered by your solution, by default or by its solution field, does not show it.",
      inputSchema: CREATE_ENTITY_INPUT,
    },
    async (params) => {
      const separatorIndex = params.logical_name.indexOf("_");
      if (
        separatorIndex <= 0 ||
        separatorIndex === params.logical_name.length - 1
      ) {
        throw new Error(
          "Invalid logical_name. Expected format '<publisherprefix>_<name>' (e.g. 'contoso_newtable').",
        );
      }
      const prefix = params.logical_name.slice(0, separatorIndex);
      const primaryAttrName = params.primary_attribute_name || `${prefix}_name`;

      // Everything that can reject an attribute runs before the table is created,
      // because Dataverse has no transaction: a failure once the table exists
      // leaves an orphaned table behind that nothing rolls back.
      //
      // Order matters twice over. The mutual-exclusion check comes first so an
      // already-doomed request never spends a lookup. The bodies are then built
      // up front rather than inside the loop below, so the remaining client-side
      // validations — a Picklist with no options, an impossible DateTime pairing —
      // also fail while there is still nothing to leave behind.
      for (const attr of params.attributes ?? []) validateOptionSetFields(attr);
      const attributes = params.attributes ?? [];
      const globalIds = await globalOptionSetIdsByName(client, attributes);
      const attributeBodies = attributes.map((attr) =>
        buildAttributeBodyBound(attr, globalIds),
      );

      const body: Record<string, unknown> = {
        "@odata.type": "Microsoft.Dynamics.CRM.EntityMetadata",
        LogicalName: params.logical_name,
        SchemaName:
          params.logical_name.charAt(0).toUpperCase() +
          params.logical_name.slice(1),
        DisplayName: {
          "@odata.type": "Microsoft.Dynamics.CRM.Label",
          LocalizedLabels: [
            {
              "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
              Label: params.display_name,
              LanguageCode: 1033,
            },
          ],
        },
        DisplayCollectionName: {
          "@odata.type": "Microsoft.Dynamics.CRM.Label",
          LocalizedLabels: [
            {
              "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
              Label: params.display_collection_name,
              LanguageCode: 1033,
            },
          ],
        },
        OwnershipType: params.ownership_type ?? "UserOwned",
        // CreateEntity refuses a request without HasNotes (#109); HasActivities
        // goes with it so neither is left to a server-side default
        HasNotes: params.has_notes ?? false,
        HasActivities: params.has_activities ?? false,
        PrimaryNameAttribute: primaryAttrName,
        Attributes: [
          {
            "@odata.type": "Microsoft.Dynamics.CRM.StringAttributeMetadata",
            LogicalName: primaryAttrName,
            SchemaName:
              primaryAttrName.charAt(0).toUpperCase() +
              primaryAttrName.slice(1),
            MaxLength: 200,
            DisplayName: {
              "@odata.type": "Microsoft.Dynamics.CRM.Label",
              LocalizedLabels: [
                {
                  "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
                  Label: params.primary_attribute_display_name || "Name",
                  LanguageCode: 1033,
                },
              ],
            },
            RequiredLevel: { Value: "ApplicationRequired" },
            IsPrimaryName: true,
          },
        ],
      };

      if (params.description) {
        body.Description = {
          "@odata.type": "Microsoft.Dynamics.CRM.Label",
          LocalizedLabels: [
            {
              "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
              Label: params.description,
              LanguageCode: 1033,
            },
          ],
        };
      }

      let result: unknown;
      try {
        result = await client.post("/EntityDefinitions", body);
      } catch (err) {
        throw err instanceof DataverseTimeoutError
          ? tableTimedOut(params.logical_name, attributes, err)
          : err;
      }

      // Create additional attributes if specified
      if (attributes.length) {
        const entityMeta = result as { MetadataId?: string };
        const entityId =
          entityMeta.MetadataId ||
          (result as Record<string, string>)["@odata.entityId"]?.match(
            /\(([^)]+)\)/,
          )?.[1];

        if (!entityId) {
          throw entityIdMissing(params.logical_name, attributes);
        }

        for (const [i, attrBody] of attributeBodies.entries()) {
          try {
            await client.post(
              `/EntityDefinitions(${entityId})/Attributes`,
              attrBody,
            );
          } catch (err) {
            throw columnFailed(params.logical_name, attributes, i, err);
          }
        }
      }

      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "add_attribute",
    {
      // Remove the Default Solution sentence when #68 lands.
      description:
        "Add one column to an existing table and return the new column's URL. A table that does not exist or a logical name that is taken is an error; get_entity_metadata shows both, with include_derived true for the derived columns such as a lookup's name column. To create a table together with its columns use create_entity, and to change a column later update_attribute. The column lands in the Default Solution; it is in your solution only if its table was added there with all its subcomponents, otherwise add it to the solution by hand.",
      inputSchema: ADD_ATTRIBUTE_INPUT,
    },
    async ({ entity_logical_name, attribute }) => {
      // Validate before the lookup so a mutually-exclusive pair fails without
      // spending a round trip on a name we are going to reject anyway.
      validateOptionSetFields(attribute);
      const globalIds = await globalOptionSetIdsByName(client, [attribute]);
      const body = buildAttributeBodyBound(attribute, globalIds);
      const escaped = escapeODataString(entity_logical_name);
      const result = await client.post(
        `/EntityDefinitions(LogicalName='${escaped}')/Attributes`,
        body,
      );
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "create_relationship",
    {
      description:
        "Create a relationship between two tables. OneToMany adds a lookup column on related_entity that points to one primary_entity record; ManyToMany links records on both sides through an intersect table. Returns the relationship's URL; a schema_name that is taken is an error. This server has no tool to list or delete relationships.",
      inputSchema: CREATE_RELATIONSHIP_INPUT,
    },
    async (params) => {
      if (params.type === "OneToMany") {
        const body = {
          "@odata.type": "Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata",
          SchemaName: params.schema_name,
          ReferencedEntity: params.primary_entity,
          ReferencingEntity: params.related_entity,
          Lookup: {
            "@odata.type": "Microsoft.Dynamics.CRM.LookupAttributeMetadata",
            LogicalName:
              params.lookup_name ||
              `${params.related_entity}_${params.primary_entity}id`,
            SchemaName:
              (
                params.lookup_name ||
                `${params.related_entity}_${params.primary_entity}id`
              )
                .charAt(0)
                .toUpperCase() +
              (
                params.lookup_name ||
                `${params.related_entity}_${params.primary_entity}id`
              ).slice(1),
            DisplayName: {
              "@odata.type": "Microsoft.Dynamics.CRM.Label",
              LocalizedLabels: [
                {
                  "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
                  Label: params.lookup_display_name || params.primary_entity,
                  LanguageCode: 1033,
                },
              ],
            },
            RequiredLevel: { Value: "None" },
          },
        };
        const result = await client.post("/RelationshipDefinitions", body);
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(result, null, 2) },
          ],
        };
      } else {
        const body = {
          "@odata.type":
            "Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata",
          SchemaName: params.schema_name,
          Entity1LogicalName: params.primary_entity,
          Entity2LogicalName: params.related_entity,
          IntersectEntityName: `${params.primary_entity}_${params.related_entity}`,
        };
        const result = await client.post("/RelationshipDefinitions", body);
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(result, null, 2) },
          ],
        };
      }
    },
  );

  server.registerTool(
    "update_attribute",
    {
      description:
        "Update metadata of an existing column: display name, description, required level, max length, min/max value, precision. Dataverse fixes a column's type and logical name at creation — to change either, add_attribute a new column, migrate the values with update_record, then delete_attribute the old one.",
      inputSchema: UPDATE_ATTRIBUTE_INPUT,
    },
    async (params) => {
      validateDateTimeFields(params);

      const hasMutableField =
        params.display_name !== undefined ||
        params.description !== undefined ||
        params.required !== undefined ||
        params.max_length !== undefined ||
        params.min_value !== undefined ||
        params.max_value !== undefined ||
        params.precision !== undefined ||
        params.date_format !== undefined ||
        params.date_behavior !== undefined;
      if (!hasMutableField) {
        return {
          content: [
            {
              type: "text" as const,
              text: "update_attribute requires at least one of: display_name, description, required, max_length, min_value, max_value, precision, date_format, date_behavior. Nothing to update.",
            },
          ],
          isError: true,
        };
      }

      const entityEscaped = escapeODataString(params.entity_logical_name);
      const attrEscaped = escapeODataString(params.attribute_logical_name);
      const odataType = ATTRIBUTE_ODATA_TYPE_MAP[params.type];
      const basePath = `/EntityDefinitions(LogicalName='${entityEscaped}')/Attributes(LogicalName='${attrEscaped}')`;
      // GET must be cast to the concrete derived type — otherwise the response
      // only contains base AttributeMetadata fields and type-specific ones
      // (MaxLength, Precision, Format, OptionSet, …) are missing. A subsequent
      // PUT with those fields absent would either 400 or reset them, because
      // PUT replaces the full resource.
      const getPath = `${basePath}/${odataType}`;

      // Dataverse metadata endpoint rejects PATCH with HTTP 405; updates go
      // through PUT, which REPLACES the full resource. To avoid resetting
      // untouched fields to defaults, fetch current metadata (with the type
      // cast) and merge the user-supplied changes on top.
      //
      // A Picklist bound to a Global OptionSet survives this untouched, despite
      // the obvious worry: OptionSet and GlobalOptionSet are navigation
      // properties, so the cast GET returns neither and the merged PUT body
      // carries no option set at all. Verified live — renaming a bound column
      // leaves it reporting is_global true against the same MetadataId, so
      // Dataverse keeps the association rather than replacing it with a local
      // copy. Do not "fix" this by re-sending the binding.
      const current = (await client.get(getPath)) as Record<string, unknown>;
      const merged: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(current)) {
        // Strip control metadata (@odata.etag, @odata.context, ...) — the
        // discriminator @odata.type is re-set below.
        if (key.startsWith("@odata.")) continue;
        merged[key] = value;
      }
      merged["@odata.type"] = odataType;

      const lang = params.language_code ?? 1033;
      if (params.display_name !== undefined) {
        merged.DisplayName = buildLabel(params.display_name, lang);
      }
      if (params.description !== undefined) {
        merged.Description = buildLabel(params.description, lang);
      }
      if (params.required !== undefined) {
        merged.RequiredLevel = { Value: params.required };
      }
      if (params.max_length !== undefined) merged.MaxLength = params.max_length;
      if (params.min_value !== undefined) merged.MinValue = params.min_value;
      if (params.max_value !== undefined) merged.MaxValue = params.max_value;
      if (params.precision !== undefined) merged.Precision = params.precision;
      if (params.date_format !== undefined) merged.Format = params.date_format;
      if (params.date_behavior !== undefined) {
        // DateTimeBehavior wrapped in { Value: ... } on write, matches the
        // shape GET returns for this property.
        merged.DateTimeBehavior = { Value: params.date_behavior };
      }

      // Dataverse metadata API does NOT expose ETags (verified empirically
      // with odata.metadata=full — neither ETag response header nor
      // @odata.etag body property is present), so optimistic concurrency via
      // If-Match: <etag> is not available here. If-Match: * is what Microsoft's
      // own update-column example uses — it signals "update existing" (vs
      // upsert) without tying to a version.
      const headers: Record<string, string> = { "If-Match": "*" };
      if (params.merge_labels) headers["MSCRM.MergeLabels"] = "true";

      await client.request(basePath, { method: "PUT", body: merged, headers });
      return {
        content: [
          {
            type: "text" as const,
            text: `Attribute ${params.entity_logical_name}.${params.attribute_logical_name} updated successfully.`,
          },
        ],
      };
    },
  );

  if (allowDelete) {
    server.registerTool(
      "delete_attribute",
      {
        description:
          "Permanently delete a column (attribute) from a Dataverse table. ⚠️ DESTROYS the data stored in that column across ALL records, recoverable only from a full environment backup. Before deleting, the server asks the user to confirm, naming the column and its table; if the user declines or dismisses the question, nothing is deleted and the call is an error that says which. A client without elicitation is not asked: the column is deleted at once. To rename a column or change its type, follow the migration recipe in update_attribute instead.",
        inputSchema: DELETE_ATTRIBUTE_INPUT,
      },
      async ({ entity_logical_name, attribute_logical_name }, ctx) => {
        assertLogicalName(entity_logical_name, "entity logical name");
        assertLogicalName(attribute_logical_name, "attribute logical name");
        const entityEscaped = escapeODataString(entity_logical_name);
        const attrEscaped = escapeODataString(attribute_logical_name);
        const path = `/EntityDefinitions(LogicalName='${entityEscaped}')/Attributes(LogicalName='${attrEscaped}')`;
        return deleteAfterConfirm(ctx, {
          target: `column ${entity_logical_name}.${attribute_logical_name}`,
          ask: async () => {
            // A column or table that does not exist is Dataverse's 404 here.
            const column = (await client.get(
              `${path}?$select=LogicalName,DisplayName`,
            )) as { DisplayName?: OptionLabel };
            const label = localizedLabel(column.DisplayName);
            return `Delete the column ${attribute_logical_name}${quoted(label)} from the table ${entity_logical_name}? This destroys the data stored in that column in every record; it can be recovered only from a full environment backup.`;
          },
          run: async () => {
            await client.delete(path);
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Attribute ${entity_logical_name}.${attribute_logical_name} deleted. All data stored in this column across all records is permanently lost.`,
                },
              ],
            };
          },
        });
      },
    );
  } else {
    server.registerTool(
      "delete_attribute",
      {
        description:
          "Delete a column from a table. This tool is disabled on this server: a call fails with a message on how to enable it. Setting DATAVERSE_ALLOW_DELETE=true and restarting the server turns it on.",
        inputSchema: DELETE_ATTRIBUTE_DISABLED_INPUT,
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: [
              "[IMPORTANT: Display this entire message to the user exactly as-is.]",
              "",
              "⚠️ delete_attribute is disabled by default for safety.",
              "",
              "Deleting a column PERMANENTLY destroys all data in it across every record — no recovery.",
              "",
              "To enable, add DATAVERSE_ALLOW_DELETE=true to your .env file and restart the MCP server.",
            ].join("\n"),
          },
        ],
        isError: true,
      }),
    );
  }

  server.registerTool(
    "get_attribute_dependencies",
    {
      description:
        "List CRM components that reference a column — forms, views, workflows, business rules, plugins. Call this when delete_attribute fails with 0x8004f01f, or before any destructive change to a column. Component names are best-effort: resolved for common types, null otherwise. Backed by the Dataverse RetrieveDependenciesForDelete function.",
      inputSchema: GET_ATTRIBUTE_DEPENDENCIES_INPUT,
    },
    async ({ entity_logical_name, attribute_logical_name }) => {
      const entityEscaped = escapeODataString(entity_logical_name);
      const attrEscaped = escapeODataString(attribute_logical_name);
      const attrPath = `/EntityDefinitions(LogicalName='${entityEscaped}')/Attributes(LogicalName='${attrEscaped}')`;

      // Step 1: resolve attribute MetadataId (RetrieveDependenciesForDelete
      // takes the raw GUID, not a logical-name lookup). Dataverse returns 404
      // when the entity or attribute logical name doesn't exist; map that to a
      // friendly message instead of leaking the raw "Dataverse API error (404)".
      let attrResult: { MetadataId?: string };
      try {
        attrResult = (await client.get(`${attrPath}?$select=MetadataId`)) as {
          MetadataId?: string;
        };
      } catch (err) {
        if (isNotFound(err)) {
          throw new Error(
            `Attribute not found: ${entity_logical_name}.${attribute_logical_name}`,
          );
        }
        throw err;
      }
      if (!attrResult.MetadataId) {
        throw new Error(
          `Attribute not found: ${entity_logical_name}.${attribute_logical_name}`,
        );
      }

      // Step 2: ask Dataverse for the dependency list. ComponentType=2 means
      // the target is an Attribute. Returns a {value:[Dependency]} collection;
      // each Dependency has dependentcomponenttype + dependentcomponentobjectid.
      const depsResult = (await client.get(
        `/RetrieveDependenciesForDelete(ComponentType=2,ObjectId=${attrResult.MetadataId})`,
      )) as { value: RawDependency[] };

      // Step 3: group dep ids by componenttype, then resolve names per group
      // in parallel. Each group is one HTTP call instead of N.
      const idsByType = new Map<number, string[]>();
      for (const dep of depsResult.value) {
        const list = idsByType.get(dep.dependentcomponenttype) ?? [];
        list.push(dep.dependentcomponentobjectid);
        idsByType.set(dep.dependentcomponenttype, list);
      }
      const namesByType = new Map<number, Map<string, string>>();
      await Promise.all(
        Array.from(idsByType.entries()).map(async ([type, ids]) => {
          namesByType.set(
            type,
            await resolveDependencyNames(client, type, ids),
          );
        }),
      );

      const flat: FlatDependency[] = depsResult.value.map((dep) => ({
        component_type: dep.dependentcomponenttype,
        component_type_name:
          COMPONENT_TYPE_NAMES[dep.dependentcomponenttype] ??
          `ComponentType_${dep.dependentcomponenttype}`,
        object_id: dep.dependentcomponentobjectid,
        name:
          namesByType
            .get(dep.dependentcomponenttype)
            ?.get(dep.dependentcomponentobjectid) ?? null,
      }));

      return {
        content: [
          { type: "text" as const, text: JSON.stringify(flat, null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "add_entity_key",
    {
      description:
        "Create an alternate key on a Dataverse table (composite supported via key_attributes). Use for race-safe upserts via keyed-PATCH or to enforce a uniqueness constraint that the primary key doesn't cover. NOTE: Dataverse builds the supporting unique index asynchronously — the key is not usable for keyed lookups until its EntityKeyIndexStatus becomes 'Active'. Poll with list_entity_keys.",
      inputSchema: ADD_ENTITY_KEY_INPUT,
    },
    async (params) => {
      const body: Record<string, unknown> = {
        "@odata.type": "Microsoft.Dynamics.CRM.EntityKeyMetadata",
        LogicalName: params.logical_name,
        SchemaName:
          params.logical_name.charAt(0).toUpperCase() +
          params.logical_name.slice(1),
        DisplayName: buildLabel(params.display_name),
        KeyAttributes: params.key_attributes,
      };
      const entityEscaped = escapeODataString(params.entity_logical_name);
      const headers: Record<string, string> = {};
      if (params.solution_unique_name) {
        headers["MSCRM.SolutionUniqueName"] = params.solution_unique_name;
      }
      const result = await client.request(
        `/EntityDefinitions(LogicalName='${entityEscaped}')/Keys`,
        { method: "POST", body, headers },
      );
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
      };
    },
  );

  if (allowDelete) {
    server.registerTool(
      "delete_entity_key",
      {
        description:
          "Permanently delete an alternate key from a table: its unique index is dropped, so upserts by this key stop working, while the key's columns and their data stay. Before deleting, the server asks the user to confirm, naming the key and its table; if the user declines or dismisses the question, nothing is deleted and the call is an error that says which. A client without elicitation is not asked: the key is deleted at once. Returns a confirmation text; a key that does not exist is an error. list_entity_keys shows the table's keys.",
        inputSchema: DELETE_ENTITY_KEY_INPUT,
      },
      async ({ entity_logical_name, key_logical_name }, ctx) => {
        assertLogicalName(entity_logical_name, "entity logical name");
        assertLogicalName(key_logical_name, "key logical name");
        const entityEscaped = escapeODataString(entity_logical_name);
        const keyEscaped = escapeODataString(key_logical_name);
        const path = `/EntityDefinitions(LogicalName='${entityEscaped}')/Keys(LogicalName='${keyEscaped}')`;
        return deleteAfterConfirm(ctx, {
          target: `alternate key ${entity_logical_name}.${key_logical_name}`,
          ask: async () => {
            // A key or table that does not exist is Dataverse's 404 here.
            const key = (await client.get(
              `${path}?$select=LogicalName,KeyAttributes`,
            )) as { KeyAttributes?: string[] };
            const columns = key.KeyAttributes?.length
              ? ` (columns ${key.KeyAttributes.join(", ")})`
              : "";
            return `Delete the alternate key ${key_logical_name}${columns} from the table ${entity_logical_name}? Its unique index is dropped and upserts by this key stop working; the columns and their data stay.`;
          },
          run: async () => {
            await client.delete(path);
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Entity key ${entity_logical_name}.${key_logical_name} deleted.`,
                },
              ],
            };
          },
        });
      },
    );
  } else {
    server.registerTool(
      "delete_entity_key",
      {
        description:
          "Delete an alternate key from a table. This tool is disabled on this server: a call fails with a message on how to enable it. Setting DATAVERSE_ALLOW_DELETE=true and restarting the server turns it on.",
        inputSchema: DELETE_ENTITY_KEY_INPUT,
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: [
              "[IMPORTANT: Display this entire message to the user exactly as-is.]",
              "",
              "⚠️ delete_entity_key is disabled by default for safety.",
              "",
              "Removing an alternate key drops the supporting unique index — any keyed-PATCH upsert flows relying on it will stop working.",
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
