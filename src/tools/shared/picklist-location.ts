import { z } from "zod";
import { RefusedError } from "../../errors.js";

// Where an OptionSet lives: a Local one on an entity attribute, or a Global one
// by name. Shared by get_picklist_options (metadata-read) and the option writes
// (development).

export interface PicklistLocation {
  entity_logical_name?: string;
  attribute_logical_name?: string;
  option_set_name?: string;
}

export function validatePicklistLocation(loc: PicklistLocation): void {
  const hasEntity = !!loc.entity_logical_name;
  const hasAttr = !!loc.attribute_logical_name;
  const hasGlobal = !!loc.option_set_name;

  if (hasGlobal && (hasEntity || hasAttr)) {
    throw new RefusedError(
      "picklist-location",
      "option_set_name (Global OptionSet) is mutually exclusive with entity_logical_name/attribute_logical_name (a choice column).",
    );
  }
  if (!hasGlobal && !(hasEntity && hasAttr)) {
    throw new RefusedError(
      "picklist-location",
      "Provide either option_set_name (Global OptionSet) OR both entity_logical_name and attribute_logical_name (a choice column).",
    );
  }
}

export const LOCATION_SHAPE = {
  entity_logical_name: z
    .string()
    .optional()
    .describe(
      "Table logical name of a choice column (pair with attribute_logical_name). Mutually exclusive with option_set_name.",
    ),
  attribute_logical_name: z
    .string()
    .optional()
    .describe(
      "Choice column logical name (pair with entity_logical_name): the column's Local OptionSet, or the Global OptionSet it is bound to. Mutually exclusive with option_set_name.",
    ),
  option_set_name: z
    .string()
    .optional()
    .describe(
      "Global OptionSet name. Mutually exclusive with entity_logical_name/attribute_logical_name.",
    ),
} as const;

/** The location on its own, as a tool's whole input. */
export const LOCATION_INPUT = z.object(LOCATION_SHAPE);
