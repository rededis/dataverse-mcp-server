// The continuation of a query_records listing (#193). Dataverse's
// `@odata.nextLink` must be sent back unchanged, but a URL taken from a tool
// argument would let the agent choose the host the token goes to (ADR-0002).
// So the cursor carries the link's path only, without the base URL, and the
// server sends it to its own environment.
//
// The cursor is signed with an HMAC under the server's key: one the server
// did not issue, or one changed in any way, is refused before any request.
// An unsigned cursor would let an agent send what no fresh call can, such as
// a `fetchXml` query against a table another tool guards. It is base64url,
// not encryption: an agent can read the query in it, which it wrote itself.
//
// The format is a contract with the agent that holds a cursor between
// calls: a change of fields or of the key turns cursors already issued into
// "Invalid cursor", and so does a DATAVERSE_MAX_PAGE_SIZE lowered below their
// page size (ADR-0002, #193).

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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
// The payload, a dot, the signature: both base64url.
const SIGNED = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

/** A new listing's id: 16 hex digits. */
export function newChain(): string {
  return randomBytes(8).toString("hex");
}

/** The stdio package's key: one per process, since one process serves it. */
export function newCursorKey(): string {
  return randomBytes(32).toString("hex");
}

function sign(payload: string, key: string): Buffer {
  return createHmac("sha256", key).update(payload).digest();
}

export function encodeCursor(cursor: Cursor, key: string): string {
  const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return `${payload}.${sign(payload, key).toString("base64url")}`;
}

// The messages never quote the cursor: it holds `$filter` literals and
// record ids, and an agent may show the error to someone.
function refuse(problem: string): never {
  throw new RefusedError(
    "cursor",
    `Invalid cursor: ${problem}. Pass the cursor exactly as the previous query_records call returned it, with the same entity_set; if that fails, start the query again without cursor.`,
  );
}

function verified(text: string, key: string): unknown {
  const [, payload = "", signature = ""] = SIGNED.exec(text) ?? [];
  const expected = sign(payload, key);
  const given = Buffer.from(signature, "base64url");
  // A server restart (on stdio) or a new key issues new signatures.
  if (
    !payload ||
    given.length !== expected.length ||
    !timingSafeEqual(given, expected)
  ) {
    refuse("this server did not issue it, or it was changed");
  }
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    refuse("not a cursor");
  }
}

const isWhole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

/**
 * The cursor of a call to `entitySet`: signed under `key`, and continuing a
 * query of that entity set, whose name the call checks as any other. The
 * checks of its fields behind the signature cost nothing and hold if a key
 * leaks. Throws a RefusedError before any request.
 */
export function readCursor(
  text: string,
  entitySet: string,
  maxPageSize: number,
  key: string,
): Cursor {
  const value = verified(text, key);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuse("not a cursor");
  }
  const { path, pageSize, chain, page, ...rest } = value as Record<
    string,
    unknown
  >;
  if (Object.keys(rest).length > 0) refuse("unexpected fields");
  // A signed cursor of another entity set is genuine, but the call's role
  // and audit line name the entity_set argument, so the two must agree.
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
