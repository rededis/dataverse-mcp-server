// Checks on the arguments that become part of a request path. They run before
// any allowlist check: an entity set like `emails(<id>)/../accounts` would
// pass a list that names `emails`, and fetch resolves the `..` to
// `/accounts(<id>)`.

import type { DataverseClient } from "../../client.js";
import { RefusedError } from "../../errors.js";
import type { Permissions } from "../permissions.js";
import { escapeODataString } from "./odata.js";

/** A plain entity set name; the server config holds its allowlists to it too. */
export const ENTITY_SET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A record id, braces allowed. */
const GUID_BODY = "[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}";
/**
 * A record id, without braces: Dataverse rejects `accounts({…})` (400, "Error
 * in query syntax"), and an unquoted `{…}` is no OData literal either.
 */
export const GUID = new RegExp(`^${GUID_BODY}$`);

/** A logical name: of a table, a column, a key or a global choice. */
export const LOGICAL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The metadata tools put logical names in the path, inside a quoted key
 * (`EntityDefinitions(LogicalName='…')`). Escaping the quote does not keep a
 * name like `/../contacts?…#` in there: fetch resolves the `..` first.
 */
export function assertLogicalName(name: string, what: string): void {
  if (!LOGICAL_NAME.test(name)) {
    throw new RefusedError(
      "logical-name",
      `Invalid ${what}: '${name}'. Use the logical name, e.g. 'account'.`,
      name,
    );
  }
}

export function assertEntitySetName(name: string): void {
  if (!ENTITY_SET_NAME.test(name)) {
    throw new RefusedError(
      "entity-set-name",
      `Invalid entity set name: '${name}'. Use the plural entity set name, e.g. 'accounts'.`,
      name,
    );
  }
}

export function assertRecordId(id: string): void {
  if (!GUID.test(id)) {
    throw new RefusedError(
      "record-id",
      `Invalid record id (expected a GUID): ${id}`,
      id,
    );
  }
}

// Activity parties (To, Cc, From of an email, …) can only be written nested in
// the activity, so they are the one kind of related record a restricted
// create or update may carry. The navigation property name alone would admit
// a custom relationship that merely ends the same way, so each party must
// also look like one: a participation type, which no other table has, and
// otherwise only an address and links to existing records.
const ACTIVITY_PARTIES = /_activity_parties$/;
const BIND = /@odata\.bind$/;

function isActivityParty(party: unknown): boolean {
  if (!isRecordLike(party) || Array.isArray(party)) return false;
  const fields = Object.entries(party);
  return (
    typeof (party as Record<string, unknown>).participationtypemask ===
      "number" &&
    fields.every(
      ([key, value]) =>
        key === "participationtypemask" ||
        (key === "addressused" && typeof value === "string") ||
        (BIND.test(key) && typeof value === "string"),
    )
  );
}

/**
 * Refuses what a create or update body could do beyond writing its own record,
 * unless that other operation is allowed for every entity set, which only the
 * stdio package grants: on the server these are always refused. Which tool
 * carries the body does not matter:
 *
 * - a related record nested in the body (deep insert) creates a row in a table
 *   the call does not name, so it needs create `"*"`. Its own body is checked
 *   the same way;
 * - an array of URLs under `<nav>@odata.bind` on a one-to-many relationship
 *   (`Account_Tasks@odata.bind`) writes the lookup of each existing record
 *   listed, so it needs update `"*"`.
 *
 * A link with one URL fills a column of the record being written and passes.
 * Activity parties pass whatever the lists say.
 */
export function assertBodyWithin(
  data: Record<string, unknown>,
  permissions: Pick<Permissions, "create" | "update">,
): void {
  for (const [key, value] of Object.entries(data)) {
    if (!isRecordLike(value)) continue;
    if (
      BIND.test(key) &&
      Array.isArray(value) &&
      value.every((url) => typeof url === "string")
    ) {
      if (permissions.update !== "*") {
        throw new RefusedError(
          "body",
          `Linking several records is not permitted for this token: '${key}' would rewrite the lookup of each record listed, which needs update on every table. Set the lookup from each of those records instead.`,
        );
      }
      continue;
    }
    if (
      ACTIVITY_PARTIES.test(key) &&
      Array.isArray(value) &&
      value.every(isActivityParty)
    ) {
      continue;
    }
    if (permissions.create !== "*") {
      throw new RefusedError(
        "body",
        `Nested records are not permitted for this token: '${key}' would create records, which needs create on every table. Create related records separately, and link them with '<lookup>@odata.bind'.`,
      );
    }
    for (const nested of Array.isArray(value) ? value : [value]) {
      if (isRecordLike(nested) && !Array.isArray(nested)) {
        assertBodyWithin(nested as Record<string, unknown>, permissions);
      }
    }
  }
}

function isRecordLike(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/**
 * The entity sets that exist, looked up in the metadata. A plain name in the
 * first path segment can also be an unbound function or action
 * (`/WhoAmI`), which `query_records` or `create_record` would otherwise call
 * outside the actions and functions groups. Found names are remembered in
 * `known`, which catalogs of the same Dataverse user may share: the server
 * builds one per request with the client of the user the call goes as, and
 * keeps each user's names for the life of the process. Names not found are
 * looked up again, since a table may be created meanwhile.
 */
export class EntitySetCatalog {
  constructor(
    private client: DataverseClient,
    private known: Set<string> = new Set(),
  ) {}

  async assertExists(name: string): Promise<void> {
    if (this.known.has(name)) return;
    if (!(await this.lookUp(name, "EntitySetName"))) {
      throw unknownEntitySet(name);
    }
  }

  /**
   * The metadata of the table whose entity set is `name`, as findEntitySet
   * gives it, looked up whether the name is known or not; a found name is
   * remembered in `known`. `expand`, an `$expand` value already encoded for
   * the query string, comes in the same request.
   */
  async lookUp<T extends { EntitySetName?: string }>(
    name: string,
    select: string,
    expand?: string,
  ): Promise<T | undefined> {
    const found = await findEntitySet<T>(this.client, name, select, expand);
    if (found) this.known.add(name);
    return found;
  }
}

/**
 * The metadata of the table whose entity set is `name`, with the `select`
 * columns, or undefined when there is none.
 */
async function findEntitySet<T extends { EntitySetName?: string }>(
  client: DataverseClient,
  name: string,
  select: string,
  expand?: string,
): Promise<T | undefined> {
  const filter = `EntitySetName eq '${escapeODataString(name)}'`;
  const result = (await client.get(
    `/EntityDefinitions?$select=${select}&$filter=${encodeURIComponent(filter)}${expand === undefined ? "" : `&$expand=${expand}`}`,
  )) as { value?: T[] };
  // The metadata filter is case-sensitive, as is the Web API; compare
  // exactly all the same.
  return result.value?.find((e) => e.EntitySetName === name);
}

/** What a tool says of an entity set the metadata does not have. */
export function unknownEntitySet(name: string): RefusedError {
  return new RefusedError(
    "unknown-entity-set",
    `Unknown entity set: '${name}'. Use the plural entity set name, e.g. 'accounts' (list_entities shows them).`,
  );
}
