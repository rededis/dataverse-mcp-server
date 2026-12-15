// Shared OptionSet metadata helpers, used by get_entity_metadata and
// get_picklist_options (metadata-read) and by add_attribute / create_entity
// (development).

import { isNotFound } from "../../errors.js";
import { buildODataQuery, escapeODataString } from "./odata.js";
import { assertLogicalName } from "./paths.js";
import type { PicklistLocation } from "./picklist-location.js";

// OptionSet is declared on EnumAttributeMetadata, not on the base AttributeMetadata
// that the plain /Attributes collection returns — so reading it always requires a
// type-cast segment.
//
// The cast must name a CONCRETE type. Casting to the abstract base,
// /Attributes/Microsoft.Dynamics.CRM.EnumAttributeMetadata, is rejected at runtime
// with HTTP 500 "0x8006088a: Unexpected attribute type EnumAttributeMetadata" —
// verified live against a real org, even though the docs list it as a GET-able
// entity type. Hence one request per concrete choice type.
//
// EntityNameAttributeMetadata is deliberately absent: it derives from
// EnumAttributeMetadata but carries no OptionSet, so including it would only add
// empty rows.
// https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/reference/enumattributemetadata
export const CHOICE_ATTRIBUTE_CASTS = [
  "Microsoft.Dynamics.CRM.PicklistAttributeMetadata",
  "Microsoft.Dynamics.CRM.StatusAttributeMetadata",
  "Microsoft.Dynamics.CRM.StateAttributeMetadata",
  "Microsoft.Dynamics.CRM.MultiSelectPicklistAttributeMetadata",
] as const;

// Name/IsGlobal/MetadataId are what make a Local set distinguishable from a
// Global one — without them the two are indistinguishable in the response.
//
// Note that the sibling GlobalOptionSet navigation property is NOT a usable
// binding signal: verified live, it resolves to the column's own local set for a
// locally-defined column rather than returning null, so it cannot tell the two
// cases apart. IsGlobal on the expanded OptionSet is the reliable indicator.
const OPTION_SET_IDENTITY_SELECT = "Name,IsGlobal,MetadataId";
export const OPTION_SET_EXPAND = `OptionSet($select=${OPTION_SET_IDENTITY_SELECT},Options)`;

/** A Dataverse Label: a display name, a description or an option's label. */
export interface OptionLabel {
  LocalizedLabels?: Array<{ Label?: string; LanguageCode?: number }>;
  UserLocalizedLabel?: { Label?: string; LanguageCode?: number } | null;
}

/**
 * The label in the calling user's language, or else the first one there is,
 * which is the base language's: a label without a translation still shows.
 */
export function localizedLabel(label: OptionLabel | undefined): string | null {
  return (
    label?.UserLocalizedLabel?.Label ??
    label?.LocalizedLabels?.[0]?.Label ??
    null
  );
}

export interface RawOption {
  Value: number;
  Label?: OptionLabel;
  // Status Reason options (StatusOptionMetadata) only: the statecode the option
  // belongs to, and its transitions (see status-transitions.ts).
  State?: number | null;
  TransitionData?: string | null;
}

export interface RawOptionSet {
  Name?: string | null;
  IsGlobal?: boolean;
  MetadataId?: string;
  Options?: RawOption[];
}

export interface OptionSetIdentity {
  name: string | null;
  is_global: boolean;
  metadata_id: string | null;
}

export interface OptionSetSummary extends OptionSetIdentity {
  option_count: number;
}

export function flattenOption(opt: RawOption): {
  value: number;
  label: string | null;
} {
  return { value: opt.Value, label: localizedLabel(opt.Label) };
}

// IsGlobal is read from the payload rather than inferred from which branch made
// the request: a Local-looking lookup (entity + attribute) legitimately returns a
// Global set when the column is bound to one — which is the entire question this
// answers.
export function flattenOptionSet(os: RawOptionSet): OptionSetIdentity {
  return {
    name: os.Name ?? null,
    is_global: os.IsGlobal === true,
    metadata_id: os.MetadataId ?? null,
  };
}

export function summarizeOptionSet(os: RawOptionSet): OptionSetSummary {
  return { ...flattenOptionSet(os), option_count: os.Options?.length ?? 0 };
}

/**
 * No Choice, Status, State or MultiSelect column at a location: a Yes/No
 * column, one of another type, or none at all.
 */
export class ChoiceAttributeNotFoundError extends Error {}

export function globalOptionSetNotFound(name: string): Error {
  return new Error(`Global OptionSet not found: '${name}'`);
}

/**
 * Refuses a name of a location validatePicklistLocation accepted that is not
 * a logical name: the Global OptionSet's, or the table's and column's.
 */
export function assertLocationNames(location: PicklistLocation): void {
  if (location.option_set_name) {
    assertLogicalName(location.option_set_name, "option set name");
    return;
  }
  assertLogicalName(location.entity_logical_name ?? "", "entity logical name");
  assertLogicalName(
    location.attribute_logical_name ?? "",
    "attribute logical name",
  );
}

/**
 * The OptionSet at a location validatePicklistLocation accepted, with its
 * options: a Global one by name, or the one a choice column holds. One that
 * does not exist is an error. `status` is true for a Status column's set,
 * which is always local to its table. Shared by get_picklist_options and the
 * question delete_picklist_option asks.
 */
export async function readOptionSet(
  client: { get(path: string): Promise<unknown> },
  location: PicklistLocation,
): Promise<{ optionSet: RawOptionSet; status: boolean }> {
  assertLocationNames(location);
  if (location.option_set_name) {
    const escaped = escapeODataString(location.option_set_name);
    const query = buildODataQuery({
      $select: `${OPTION_SET_IDENTITY_SELECT},Options`,
    });
    // Dataverse rejects $filter on /GlobalOptionSetDefinitions (405), so address by alternate key (Name).
    // Cast to OptionSetMetadata — Options lives on the derived type, not the base GlobalOptionSetDefinition.
    try {
      const optionSet = (await client.get(
        `/GlobalOptionSetDefinitions(Name='${escaped}')/Microsoft.Dynamics.CRM.OptionSetMetadata${query}`,
      )) as RawOptionSet;
      return { optionSet, status: false };
    } catch (err) {
      if (isNotFound(err)) {
        throw globalOptionSetNotFound(location.option_set_name);
      }
      throw err;
    }
  }
  // validatePicklistLocation guarantees both are present when option_set_name is absent
  const entity = location.entity_logical_name ?? "";
  const attr = location.attribute_logical_name ?? "";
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
    throw new ChoiceAttributeNotFoundError(
      `Choice attribute not found: ${entity}.${attr} — no Choice, Status, State or MultiSelect column with that logical name`,
    );
  }
  // Not defaulted to {}: an absent OptionSet would flatten to
  // is_global: false, reporting a local set with full confidence on data that
  // never arrived. is_global is the entire point of get_picklist_options, so
  // an unknown answer has to fail rather than guess.
  if (!row.OptionSet) {
    throw new Error(
      `OptionSet metadata missing for ${entity}.${attr} — cannot tell whether it is Local or Global`,
    );
  }
  return {
    optionSet: row.OptionSet,
    status: row.cast === STATUS_ATTRIBUTE_CAST,
  };
}

interface ChoiceAttributeRow {
  LogicalName: string;
  OptionSet?: RawOptionSet;
}

function castRequests(
  client: { get(path: string): Promise<unknown> },
  attributesPath: string,
  query: string,
) {
  return CHOICE_ATTRIBUTE_CASTS.map((cast) => ({
    cast,
    request: client.get(`${attributesPath}/${cast}${query}`) as Promise<{
      value?: ChoiceAttributeRow[];
    }>,
  }));
}

// Typed as a member of the list, so a rename there that misses this one fails
// to compile instead of quietly dropping the Status branch.
const STATUS_ATTRIBUTE_CAST: (typeof CHOICE_ATTRIBUTE_CASTS)[number] =
  "Microsoft.Dynamics.CRM.StatusAttributeMetadata";

interface CastChoiceAttributeRow extends ChoiceAttributeRow {
  // The cast that returned the row, which is the column's type: the row itself
  // does not say whether it is a Status column.
  cast: (typeof CHOICE_ATTRIBUTE_CASTS)[number];
}

// Fans the same query out across every concrete choice cast and concatenates the
// rows. A cast that does not match simply returns an empty collection rather than
// an error, so the caller can treat "no rows at all" as "not a choice column".
//
// Rejects if any cast fails. That is required wherever an empty result is given
// meaning: swallowing a failed Picklist cast would turn a transient error into a
// confident "not a choice column", which is a wrong answer rather than a failure.
async function fetchChoiceAttributes(
  client: { get(path: string): Promise<unknown> },
  attributesPath: string,
  query: string,
): Promise<CastChoiceAttributeRow[]> {
  const responses = await Promise.all(
    castRequests(client, attributesPath, query).map(async ({ cast, request }) =>
      ((await request).value ?? []).map((row) => ({ ...row, cast })),
    ),
  );
  return responses.flat();
}

export interface ChoiceAttributeFanOut {
  rows: ChoiceAttributeRow[];
  failed: Array<{ cast: string; message: string }>;
}

// Same fan-out, but a failing cast is reported instead of rejecting — for callers
// that still have something worth returning without the enrichment.
//
// Callers MUST surface `failed`. A column silently missing its OptionSet is
// indistinguishable from a column that has none, and that is precisely the
// wrong-answer failure this whole feature exists to prevent.
export async function fetchChoiceAttributesSettled(
  client: { get(path: string): Promise<unknown> },
  attributesPath: string,
  query: string,
): Promise<ChoiceAttributeFanOut> {
  const results = await Promise.all(
    castRequests(client, attributesPath, query).map(({ cast, request }) =>
      request.then(
        (response) => ({ ok: true as const, cast, rows: response.value ?? [] }),
        (reason: unknown) => ({ ok: false as const, cast, reason }),
      ),
    ),
  );
  const rows: ChoiceAttributeRow[] = [];
  const failed: ChoiceAttributeFanOut["failed"] = [];
  for (const result of results) {
    if (result.ok) {
      rows.push(...result.rows);
    } else {
      failed.push({
        cast: result.cast.replace("Microsoft.Dynamics.CRM.", ""),
        message:
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
      });
    }
  }
  return { rows, failed };
}
