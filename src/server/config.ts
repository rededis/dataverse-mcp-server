import { z } from "zod";
import { readWholeNumber } from "../config.js";
import type { Permissions } from "../tools/permissions.js";
import type { ServerToolGroup } from "../tools/server-groups.js";
import { DEFAULT_DOCUMENT_MAX_BYTES } from "../tools/shared/documents.js";
import { OPERATION_NAME } from "../tools/shared/operations.js";
import { ENTITY_SET_NAME } from "../tools/shared/paths.js";

/**
 * One bearer token the server accepts. The token itself is never stored, only
 * its SHA-256, so the config file does not hand out access to whoever reads it
 * (ADR-0001 §7).
 */
export interface TokenEntry {
  /** Who the token was issued to; it identifies the caller in logs. */
  name: string;
  /** SHA-256 of the token, lower-case hex. */
  sha256: string;
  /** ISO 8601 date and time with a time zone; absent means no expiry. */
  expiresAt?: string;
  /** The name of the role in `roles`. */
  role: string;
  /**
   * The Microsoft Entra object id of the Dataverse user the token's calls are
   * made on behalf of; absent means as the server's application user.
   */
  actAs?: string;
}

/** What a role may do (ADR-0001 §8). */
export interface Role {
  groups: ServerToolGroup[];
  permissions: Permissions;
}

/** Settings of download_record_document (#94). */
interface DocumentsConfig {
  /** Files above this size are refused; DEFAULT_DOCUMENT_MAX_BYTES when absent. */
  maxBytes?: number;
  /**
   * The bytes all document reads running at once may hold; four times
   * maxBytes when absent (documentsBudget).
   */
  maxBytesInFlight?: number;
}

/** documents.maxBytesInFlight when absent: four files of the largest size. */
export function documentsBudget(documents: DocumentsConfig | undefined): {
  maxBytes: number;
  maxBytesInFlight: number;
} {
  const maxBytes = documents?.maxBytes ?? DEFAULT_DOCUMENT_MAX_BYTES;
  return {
    maxBytes,
    maxBytesInFlight: documents?.maxBytesInFlight ?? 4 * maxBytes,
  };
}

/** The server's JSON config file. Changes apply on restart. */
export interface ServerConfig {
  roles: Record<string, Role>;
  tokens: TokenEntry[];
  documents?: DocumentsConfig;
}

// Kept in step with SERVER_TOOL_GROUPS: a name that is not a server group is
// a type error (satisfies below), and tests/server/config.test.ts fails when a
// server group is missing. Listed here rather than imported, so reading the
// config does not load the tools.
const ROLE_GROUPS = [
  "metadata-read",
  "data-read",
  "data-write",
  "actions",
  "functions",
  "documents-read",
  "documents-download",
] as const satisfies readonly ServerToolGroup[];

// Allowlist entries have the shapes the tools accept, so a name that could
// never match is a config error. They match exactly, as Dataverse does.
// An Entra object id goes in a header as written: no braces.
const ROLE_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ENTRA_OBJECT_ID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Lists name what they allow; there is no "*" (ADR-0002 §3, §5). For an
// operation it could not be told from a table (`invoke_function {name:
// "accounts"}` is `GET /accounts`), and for an entity set it would hide what
// the role may write.
const names = (pattern: RegExp, what: string) =>
  z.array(
    z
      .string()
      .regex(pattern, `expected ${what} ("*" is not accepted: list the names)`),
  );

const ENTITY_SETS = names(ENTITY_SET_NAME, "an entity set name, e.g. emails");
const OPERATIONS = names(
  OPERATION_NAME,
  "an operation name without a namespace, e.g. SendEmail",
);

const ROLE = z.strictObject({
  groups: z.array(z.enum(ROLE_GROUPS)).min(1, "at least one group is required"),
  dataWrite: z
    .strictObject({
      create: ENTITY_SETS.optional(),
      update: ENTITY_SETS.optional(),
      delete: ENTITY_SETS.optional(),
    })
    .optional(),
  actions: OPERATIONS.optional(),
  functions: OPERATIONS.optional(),
});

const TOKEN = z.strictObject({
  name: z.string().min(1),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, "expected 64 hex digits")
    .transform((hex) => hex.toLowerCase()),
  expiresAt: z.iso
    .datetime({
      offset: true,
      message: "expected an ISO 8601 date and time with a time zone",
    })
    .optional(),
  role: z.string().min(1),
  actAs: z
    .string()
    .regex(
      ENTRA_OBJECT_ID,
      "expected the user's Microsoft Entra object id (a GUID)",
    )
    .optional(),
});

/**
 * The server's ceiling for documents.maxBytes, below stdio's 1 GiB: the
 * server returns a file as one base64 string, which V8 caps at about 512M
 * characters (a file of about 380 MB), and holds about three times the file
 * in memory per read.
 */
const MAX_SERVER_DOCUMENT_MAX_BYTES = 256 * 1024 * 1024;
const MAX_BYTES_EXPECTED = `expected a whole number of bytes from 1 to ${MAX_SERVER_DOCUMENT_MAX_BYTES}`;
// A sanity limit against typos, like the others: sixteen files of the
// largest size the server allows.
const MAX_BYTES_IN_FLIGHT = 4 * 1024 * 1024 * 1024;
const IN_FLIGHT_EXPECTED = `expected a whole number of bytes from 1 to ${MAX_BYTES_IN_FLIGHT}`;
const DOCUMENTS = z.strictObject({
  maxBytes: z
    .int(MAX_BYTES_EXPECTED)
    .min(1, MAX_BYTES_EXPECTED)
    .max(MAX_SERVER_DOCUMENT_MAX_BYTES, MAX_BYTES_EXPECTED)
    .optional(),
  maxBytesInFlight: z
    .int(IN_FLIGHT_EXPECTED)
    .min(1, IN_FLIGHT_EXPECTED)
    .max(MAX_BYTES_IN_FLIGHT, IN_FLIGHT_EXPECTED)
    .optional(),
});

/** Whether any role may download record documents: Graph is needed then. */
export function downloadsDocuments(
  roles: Record<string, Pick<Role, "groups">>,
): boolean {
  return Object.values(roles).some((role) =>
    role.groups.includes("documents-download"),
  );
}

const CONFIG = z.strictObject({
  roles: z.record(z.string(), ROLE),
  tokens: z.array(TOKEN).min(1, "at least one token is required"),
  documents: DOCUMENTS.optional(),
});

type RoleInput = z.infer<typeof ROLE>;

/**
 * A role's lists must agree with its groups: a list without its group grants
 * nothing, and a group without a list registers no tool. Either is a mistake
 * in the file, not a setting. A role that writes must also read, and one that
 * deletes in a table must also update in it (#238).
 */
function roleProblems(name: string, role: RoleInput): string[] {
  const at = `roles.${name}`;
  const problems = duplicates(role.groups).map(
    (group) => `${at}.groups: "${group}" is listed more than once`,
  );
  const writes = Object.values(role.dataWrite ?? {}).some((l) => l.length > 0);
  const listed: [ServerToolGroup, string, boolean][] = [
    ["data-write", "dataWrite", writes],
    ["actions", "actions", (role.actions ?? []).length > 0],
    ["functions", "functions", (role.functions ?? []).length > 0],
  ];
  for (const [group, key, hasEntries] of listed) {
    const granted = role.groups.includes(group);
    if (granted && !hasEntries) {
      problems.push(
        `${at}: the "${group}" group needs entries in ${key}, or it gives no tools`,
      );
    }
    if (!granted && hasEntries) {
      problems.push(
        `${at}.${key}: has no effect without the "${group}" group in groups`,
      );
    }
  }
  // A role that writes without reading learns what it may not read from what
  // the write tools answer: a name in a confirmation, an error that tells an
  // existing record from a missing one (#238). Actions and functions stay
  // outside: what they do is not known to the server, so data-read would
  // guarantee nothing for them.
  if (
    role.groups.includes("data-write") &&
    !role.groups.includes("data-read")
  ) {
    problems.push(`${at}: the "data-write" group needs "data-read" in groups`);
  }
  // Deleting a record is more than changing it.
  const updatable = role.dataWrite?.update ?? [];
  const deleteOnly = (role.dataWrite?.delete ?? []).filter(
    (set) => !updatable.includes(set),
  );
  if (deleteOnly.length > 0) {
    problems.push(
      `${at}.dataWrite.delete: ${deleteOnly.map((s) => `"${s}"`).join(", ")} must also be in dataWrite.update`,
    );
  }
  return problems;
}

function toRole(role: RoleInput): Role {
  return {
    groups: role.groups,
    permissions: {
      create: role.dataWrite?.create ?? [],
      update: role.dataWrite?.update ?? [],
      delete: role.dataWrite?.delete ?? [],
      actions: role.actions ?? [],
      functions: role.functions ?? [],
    },
  };
}

function duplicates(values: string[]): string[] {
  return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}

/**
 * The server config from the text of its file, or a line for each problem.
 * Nothing is defaulted around a mistake: a server that starts with a config
 * other than the one written is worse than one that does not start.
 */
export function readServerConfig(
  text: string,
): { ok: true; config: ServerConfig } | { ok: false; problems: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      problems: [`not valid JSON: ${(err as Error).message}`],
    };
  }

  // Checked on the parsed JSON, not by the schema: zod drops a `__proto__`
  // key without a word, and the role would vanish.
  const rawRoles = (json as { roles?: unknown } | null)?.roles;
  const badNames =
    typeof rawRoles === "object" && rawRoles !== null
      ? Object.keys(rawRoles).filter((name) => !ROLE_NAME.test(name))
      : [];
  if (badNames.length > 0) {
    return {
      ok: false,
      problems: badNames.map(
        (name) =>
          `roles: "${name}" is not a role name (letters, digits, '_' and '-', starting with a letter)`,
      ),
    };
  }

  const parsed = CONFIG.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      ),
    };
  }

  const { roles, tokens, documents } = parsed.data;
  const downloads = downloadsDocuments(roles);
  const problems = [
    ...(documents && !downloads
      ? [
          'documents: has no effect without the "documents-download" group in a role',
        ]
      : []),
    // A budget below one file of the largest size would refuse that file
    // every time.
    ...(documents?.maxBytesInFlight !== undefined &&
    documents.maxBytesInFlight < documentsBudget(documents).maxBytes
      ? [
          `documents.maxBytesInFlight: ${documents.maxBytesInFlight} is below maxBytes (${documentsBudget(documents).maxBytes}), so the largest file could never be read`,
        ]
      : []),
    ...Object.entries(roles).flatMap(([name, role]) =>
      roleProblems(name, role),
    ),
    ...tokens
      .filter((t) => !Object.hasOwn(roles, t.role))
      .map(
        (t) =>
          `tokens: "${t.name}" has the role "${t.role}", which is not in roles`,
      ),
    ...duplicates(tokens.map((t) => t.name)).map(
      (name) => `tokens: the name "${name}" is used more than once`,
    ),
    ...duplicates(tokens.map((t) => t.sha256)).map(
      (hash) =>
        `tokens: the same sha256 is listed more than once (${hash.slice(0, 8)}…)`,
    ),
  ];
  if (problems.length > 0) return { ok: false, problems };

  return {
    ok: true,
    config: {
      roles: Object.fromEntries(
        Object.entries(roles).map(([name, role]) => [name, toRole(role)]),
      ),
      tokens,
      ...(documents && { documents }),
    },
  };
}

// Both HMAC keys: a short key could be found by trying keys against a
// known value.
const MIN_KEY_LENGTH = 32;

export interface ListenSettings {
  host: string;
  port: number;
  /** DATAVERSE_SERVER_CONFIG: the JSON file read by readServerConfig. */
  configPath: string;
  /**
   * DATAVERSE_AUDIT_KEY: the HMAC key of the audit log's fingerprints. Without
   * it a fingerprint has no hash, only a length and flags (#78).
   */
  auditKey?: string;
  /**
   * DATAVERSE_CURSOR_KEY: the HMAC key that signs query_records' cursors
   * (#193). Set by the operator, so cursors survive a restart and every
   * instance that shares it takes them.
   */
  cursorKey: string;
}

/**
 * Where the server listens and where its config file is. The host defaults to the
 * loopback interface, so a server started by hand is not reachable from the
 * network until that is asked for; a container sets
 * DATAVERSE_SERVER_HOST=0.0.0.0. Not plain HOST: tcsh and some CI images
 * export HOST as the machine's name, which would bind the server to a
 * network interface without anyone asking. PORT stays plain, because
 * platforms such as Railway set it for the process to use.
 */
export function readListenSettings(
  env: Record<string, string | undefined>,
): { ok: true; settings: ListenSettings } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const configPath = env.DATAVERSE_SERVER_CONFIG;
  if (!configPath) {
    problems.push(
      "DATAVERSE_SERVER_CONFIG is not set (the path to the server's JSON config file)",
    );
  }
  const port = readWholeNumber("PORT", env.PORT, { min: 1, max: 65_535 });
  if (!port.ok) problems.push(port.problem);
  // A key is a secret: its length is reported, never the key.
  const tooShort = (name: string, key: string) =>
    `${name} is ${key.length} characters long (expected at least ${MIN_KEY_LENGTH}, e.g. from \`openssl rand -hex 32\`)`;
  const auditKey = env.DATAVERSE_AUDIT_KEY || undefined;
  if (auditKey !== undefined && auditKey.length < MIN_KEY_LENGTH) {
    problems.push(tooShort("DATAVERSE_AUDIT_KEY", auditKey));
  }
  const cursorKey = env.DATAVERSE_CURSOR_KEY || undefined;
  if (cursorKey === undefined) {
    problems.push(
      "DATAVERSE_CURSOR_KEY is not set (the key that signs query_records cursors, at least 32 characters, e.g. from `openssl rand -hex 32`)",
    );
  } else if (cursorKey.length < MIN_KEY_LENGTH) {
    problems.push(tooShort("DATAVERSE_CURSOR_KEY", cursorKey));
  }

  if (problems.length > 0 || !port.ok || !configPath || !cursorKey) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    settings: {
      host: env.DATAVERSE_SERVER_HOST || "127.0.0.1",
      port: port.value ?? 3000,
      configPath,
      ...(auditKey && { auditKey }),
      cursorKey,
    },
  };
}

/**
 * Tokens whose expiry has passed. They are not a config error, since an
 * expired token is a normal stage of rotation, but the operator should hear
 * about them at startup rather than from a client's 401.
 */
export function expiredTokens(
  tokens: readonly TokenEntry[],
  now: number = Date.now(),
): string[] {
  return tokens
    .filter((t) => t.expiresAt !== undefined && Date.parse(t.expiresAt) <= now)
    .map((t) => t.name);
}
