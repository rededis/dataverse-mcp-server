// The continuation of a query_records listing (#193). Dataverse's
// `@odata.nextLink` must be sent back unchanged, but a URL taken from a tool
// argument would let the agent choose the host the token goes to (ADR-0002).
// So the cursor carries the link's path only, without the base URL, and the
// server sends it to its own environment after the same checks as a fresh
// call. It is base64url, not encryption, and not signed: an agent can edit
// it. What decides where the request goes and in whose name is checked when
// it comes back: the entity set, the path, the page size. The query after
// `?` is not: an edited cursor may carry options a fresh call cannot name
// (`fetchXml`, `$apply`), but they reach the same entity set on the same
// host with the caller's own identity, which a fresh call's `filter` and
// `expand` already allow.
//
// The format is a contract with the agent that holds a cursor between
// calls: a change of fields turns cursors already issued into "Invalid
// cursor", and so does a DATAVERSE_MAX_PAGE_SIZE lowered below their page
// size (ADR-0002, #193).

import { randomBytes } from "node:crypto";
import { assertPathStaysPut } from "../../client.js";
import { RefusedError } from "../../errors.js";
import type { Listing } from "../../http.js";

/**
 * A listing's place (its page size always set: a call with top gets no
 * cursor) and where its next page is. `page` is the page the cursor reads,
 * from 2.
 */
export interface Cursor extends Required<Listing> {
  /** The next link without the base URL: `/<entity_set>?…$skiptoken=…`. */
  path: string;
}

const CHAIN = /^[0-9a-f]{16}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A new listing's id: 16 hex digits. */
export function newChain(): string {
  return randomBytes(8).toString("hex");
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

// The messages never quote the cursor: it holds `$filter` literals and
// record ids, and an agent may show the error to someone.
function refuse(problem: string): never {
  throw new RefusedError(
    "cursor",
    `Invalid cursor: ${problem}. Pass the cursor exactly as the previous query_records call returned it, with the same entity_set.`,
  );
}

function parse(text: string): unknown {
  if (!BASE64URL.test(text)) refuse("not base64url");
  try {
    return JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    refuse("not a cursor");
  }
}

const isWhole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

/**
 * The cursor of a call to `entitySet`, checked as a fresh call would be: its
 * path stays on that entity set and passes the client's path check, and its
 * page size is within the maximum. Throws a RefusedError before any request.
 */
export function readCursor(
  text: string,
  entitySet: string,
  maxPageSize: number,
): Cursor {
  const value = parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuse("not a cursor");
  }
  const { path, pageSize, chain, page, ...rest } = value as Record<
    string,
    unknown
  >;
  if (Object.keys(rest).length > 0) refuse("unexpected fields");
  if (typeof path !== "string" || !path.startsWith(`/${entitySet}?`)) {
    refuse(`it does not continue a query of '${entitySet}'`);
  }
  // With the prefix above and entity_set already checked for its shape, the
  // part before `?` is `/<entity_set>` and passes: this is the client's own
  // check, kept in case the prefix check is ever loosened.
  assertPathStaysPut(path);
  if (!isWhole(pageSize) || pageSize < 1 || pageSize > maxPageSize) {
    refuse(`its page size is not a whole number from 1 to ${maxPageSize}`);
  }
  if (typeof chain !== "string" || !CHAIN.test(chain)) refuse("bad chain");
  if (!isWhole(page) || page < 2) refuse("bad page number");
  return { path, pageSize, chain, page };
}
