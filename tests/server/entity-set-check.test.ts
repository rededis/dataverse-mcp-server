import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DataverseAuth } from "../../src/auth.js";
import { DataverseClient } from "../../src/client.js";
import type { HttpRequest, HttpResponse } from "../../src/executor.js";
import { createServerApp } from "../../src/server/app.js";
import { type AuditLine, AuditLog } from "../../src/server/audit.js";
import type { Role } from "../../src/server/config.js";
import { createServerFactory } from "../../src/server/mcp.js";
import { ConfigTokenVerifier } from "../../src/server/tokens.js";
import { withServiceProtection } from "../../src/service-protection.js";
import { NO_PERMISSIONS } from "../../src/tools/permissions.js";
import { serverConfig, sha256 } from "./helpers.js";

// The entity-set check on the server (ADR-0002 §4, #203): who makes the
// lookup, and whose names it remembers. Requests go through the app, the
// factory and the real DataverseClient, so the headers are the ones sent.

const BASE = "http://127.0.0.1:8080";
const GUID = "11111111-1111-1111-1111-111111111111";
const DAVE = "22222222-2222-2222-2222-222222222222";
const ERIN = "eeeeeeee-3333-3333-3333-333333333333";
// A user whose roles lack prvReadEntity: Dataverse refuses them the metadata.
const NORA = "44444444-4444-4444-4444-444444444444";

const ROLE: Role = {
  groups: ["data-read", "documents-read"],
  permissions: NO_PERMISSIONS,
};

/** What reached Dataverse, and on whose behalf (`CallerObjectId`). */
let requests: { path: string; as?: string }[];
let lines: AuditLine[];

const json = (body: unknown, status = 200) =>
  ({
    status,
    headers: new Headers(),
    body: JSON.stringify(body),
  }) as HttpResponse;

// The shape of Dataverse's answer to such a user: 403, PrivilegeDenied.
const PRIVILEGE_DENIED = {
  error: {
    code: "0x80040220",
    message:
      "Principal user is missing prvReadEntity privilege. SecLib::CheckPrivilege failed.",
  },
};

function answer({ url, headers }: HttpRequest): HttpResponse {
  const path = decodeURIComponent(url.replace(/^.*\/api\/data\/v9\.2/, ""));
  const as = headers.CallerObjectId;
  requests.push({ path, ...(as && { as }) });
  if (path.startsWith("/EntityDefinitions?")) {
    if (as === NORA) return json(PRIVILEGE_DENIED, 403);
    const name = /EntitySetName eq '(\w+)'/.exec(path)?.[1];
    return json({
      value:
        name === "accounts"
          ? [
              {
                EntitySetName: "accounts",
                LogicalName: "account",
                PrimaryIdAttribute: "accountid",
                IsDocumentManagementEnabled: true,
              },
            ]
          : [],
    });
  }
  if (path.startsWith("/accounts(")) return json({ accountid: GUID });
  if (path.startsWith("/accounts")) return json({ value: [] });
  // The record's document locations: none, so the call stops there.
  if (path.startsWith("/sharepointdocumentlocations")) {
    return json({ value: [] });
  }
  return json({ error: { code: "0x0", message: "unexpected" } }, 500);
}

let app: ReturnType<typeof createServerApp>;

beforeEach(() => {
  requests = [];
  lines = [];
  const audit = new AuditLog(
    { write: (line) => lines.push(line) },
    "k".repeat(32),
  );
  const auth = { getToken: async () => "token" } as unknown as DataverseAuth;
  const client = new DataverseClient(auth, "https://org.crm.dynamics.com", {
    // Reports each request to the call's observer, for dataverseRequests.
    executor: withServiceProtection(
      { execute: async (request) => answer(request) },
      { maxConcurrency: 4 },
    ),
  });
  app = createServerApp({
    verifier: new ConfigTokenVerifier(
      serverConfig(
        [
          { name: "alice", sha256: sha256("alice-token") },
          { name: "bob", sha256: sha256("bob-token") },
          { name: "dave", sha256: sha256("dave-token"), actAs: DAVE },
          // Another token for the same Dataverse user.
          { name: "dan", sha256: sha256("dan-token"), actAs: DAVE },
          { name: "erin", sha256: sha256("erin-token"), actAs: ERIN },
          // The same user, written in upper case.
          { name: "ed", sha256: sha256("ed-token"), actAs: ERIN.toUpperCase() },
          { name: "nora", sha256: sha256("nora-token"), actAs: NORA },
        ].map((t) => ({ ...t, role: "agent" })),
        { agent: ROLE },
      ),
    ),
    createServer: createServerFactory({
      cursorKey: "cursor-key-for-tests-0123456789abcdef",
      client,
      version: "0.0.0-test",
      audit,
    }),
    audit,
  });
});
afterEach(() => app.close());

async function call(
  token: string,
  tool: string,
  args: Record<string, unknown>,
) {
  const res = await app.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        Authorization: `Bearer ${token}`,
        "Mcp-Method": "tools/call",
        "Mcp-Name": tool,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: tool,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  const body = JSON.parse((await res.text()).replace(/^[\s\S]*?data: /, ""));
  const result = body.result as {
    isError?: boolean;
    content: { text: string }[];
  };
  return { isError: result.isError === true, text: result.content[0]?.text };
}

const query = (token: string) =>
  call(token, "query_records", { entity_set: "accounts" });
const listDocuments = (token: string, entity_set = "accounts") =>
  call(token, "list_record_documents", { entity_set, id: GUID });

const aggregate = (token: string, entity_set = "accounts") =>
  call(token, "aggregate_records", {
    entity_set,
    aggregates: [{ fn: "count", as: "n" }],
  });

const lookups = () =>
  requests.filter((r) => r.path.startsWith("/EntityDefinitions?"));

describe("the entity-set check on the server", () => {
  it("looks the table up as the token's user with actAs, and as the application user without", async () => {
    await query("dave-token");
    await query("alice-token");
    expect(lookups()).toEqual([
      { path: expect.any(String), as: DAVE },
      { path: expect.any(String) },
    ]);
  });

  it("remembers a found table per Dataverse user, not per token", async () => {
    await query("dave-token");
    await query("erin-token");
    // The same user, its object id in upper case.
    await query("ed-token");
    await query("dave-token");
    // Another token for the same user.
    await query("dan-token");
    await query("alice-token");
    // Tokens without actAs share the application user's names.
    await query("bob-token");
    expect(lookups().map((r) => r.as)).toEqual([DAVE, ERIN, undefined]);
    // Every call reached the records all the same.
    expect(requests.filter((r) => r.path.startsWith("/accounts"))).toHaveLength(
      7,
    );
  });

  it.each([
    ["query_records", () => query("nora-token")],
    ["list_record_documents", () => listDocuments("nora-token")],
    ["aggregate_records", () => aggregate("nora-token")],
  ])(
    "%s: a user refused the table's metadata gets the privilege message, and no record is read",
    async (_tool, run) => {
      const result = await run();
      expect(result.isError).toBe(true);
      const { text } = result;
      expect(text).toContain(
        "Dataverse denied this call for lack of a privilege",
      );
      expect(text).toContain(`user ${NORA}`);
      expect(text).toContain('token "nora"');
      expect(text).not.toContain("Unknown entity set");
      expect(requests).toEqual([{ path: expect.any(String), as: NORA }]);
      expect(lines).toEqual([
        expect.objectContaining({
          outcome: "dataverse-error",
          error: expect.objectContaining({ status: 403, code: "0x80040220" }),
          dataverseRequests: 1,
        }),
      ]);
    },
  );
});

describe("list_record_documents on the server", () => {
  it("sends one metadata request per call, whether the table is known or not", async () => {
    for (const [token, as] of [
      ["dave-token", DAVE],
      ["dave-token", DAVE],
      ["alice-token", undefined],
      ["alice-token", undefined],
    ] as const) {
      requests = [];
      const result = await listDocuments(token);
      expect(result.text).toContain("has no SharePoint document folder");
      expect(lookups()).toEqual([
        { path: expect.any(String), ...(as && { as }) },
      ]);
    }
    // Its lookup is the check: the next data call by that user sends none.
    requests = [];
    await query("dave-token");
    expect(lookups()).toEqual([]);
  });

  it("asks as the token's user, and refuses an unknown entity set", async () => {
    const result = await listDocuments("dave-token", "WhoAmI");
    expect(result).toEqual({
      isError: true,
      text: expect.stringContaining("Unknown entity set: 'WhoAmI'"),
    });
    expect(requests).toEqual([{ path: expect.any(String), as: DAVE }]);
    expect(lines).toEqual([
      expect.objectContaining({
        outcome: "refused",
        check: "unknown-entity-set",
        dataverseRequests: 1,
      }),
    ]);
  });
});

describe("aggregate_records on the server", () => {
  it("sends one metadata request per call, whether the table is known or not", async () => {
    for (const [token, as] of [
      ["dave-token", DAVE],
      ["dave-token", DAVE],
      ["alice-token", undefined],
    ] as const) {
      requests = [];
      const result = await aggregate(token);
      expect(result).toEqual({ isError: false, text: expect.any(String) });
      expect(lookups()).toEqual([
        { path: expect.any(String), ...(as && { as }) },
      ]);
      expect(requests.map((r) => r.path)).toEqual([
        expect.stringMatching(/^\/EntityDefinitions\?/),
        expect.stringMatching(/^\/accounts\?fetchXml=<fetch aggregate="true">/),
      ]);
    }
  });

  it("refuses a month grouping without the year, naming it, before any request", async () => {
    const result = await call("dave-token", "aggregate_records", {
      entity_set: "accounts",
      group_by: [{ column: "createdon", date: "month" }],
      aggregates: [{ fn: "count", as: "n" }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      'Add { "column": "createdon", "date": "year" } to group_by',
    );
    expect(requests).toEqual([]);
  });

  it("refuses an unknown entity set, and reads no records", async () => {
    const result = await aggregate("dave-token", "WhoAmI");
    expect(result).toEqual({
      isError: true,
      text: expect.stringContaining("Unknown entity set: 'WhoAmI'"),
    });
    expect(requests).toEqual([{ path: expect.any(String), as: DAVE }]);
    expect(lines).toEqual([
      expect.objectContaining({
        outcome: "refused",
        check: "unknown-entity-set",
        dataverseRequests: 1,
      }),
    ]);
  });
});
