import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServerApp } from "../../src/server/app.js";
import { type AuditLine, AuditLog } from "../../src/server/audit.js";
import type { Role } from "../../src/server/config.js";
import { documentUri } from "../../src/server/documents.js";
import { createServerFactory } from "../../src/server/mcp.js";
import { ConfigTokenVerifier } from "../../src/server/tokens.js";
import { NO_PERMISSIONS } from "../../src/tools/permissions.js";
import {
  CONTENT,
  CONTENT_URL,
  chunked,
  FILE_NAME,
  fakeDataverse,
  fakeGraph,
  type GraphRequest,
  LARGE_CONTENT,
  PATH,
  RECORD,
  STORAGE_URL,
} from "../documents-fixtures.js";
import { READER, serverConfig, sha256 } from "./helpers.js";

const BASE = "http://127.0.0.1:8080";
const DAVE = "66666666-6666-6666-6666-666666666666";

const DOWNLOADER: Role = {
  groups: ["data-read", "documents-download"],
  permissions: NO_PERMISSIONS,
};

const ARGS = { entity_set: "accounts", id: RECORD, path: PATH };

let lines: AuditLine[];
let dataverse: { step: string; path: string; as?: string }[];
let graphRequests: GraphRequest[];
let app: ReturnType<typeof createServerApp>;
let errors: Error[];
let storage: () => Response;

beforeEach(() => {
  lines = [];
  dataverse = [];
  graphRequests = [];
  errors = [];
  storage = () => new Response(CONTENT);
  const audit = new AuditLog(
    { write: (line) => lines.push(line) },
    "k".repeat(32),
  );
  app = createServerApp({
    verifier: new ConfigTokenVerifier(
      serverConfig(
        [
          { name: "alice", sha256: sha256("alice-token") },
          { name: "dora", sha256: sha256("dora-token"), role: "downloader" },
          {
            name: "dave",
            sha256: sha256("dave-token"),
            role: "downloader",
            actAs: DAVE,
          },
        ],
        { reader: READER, downloader: DOWNLOADER },
      ),
    ),
    createServer: createServerFactory({
      client: fakeDataverse({}, dataverse),
      version: "0.0.0-test",
      audit,
      cursorKey: "cursor-key-for-tests-0123456789abcdef",
      documents: {
        graph: fakeGraph({ [STORAGE_URL]: () => storage() }, graphRequests),
        maxBytes: 1024 * 1024,
      },
    }),
    audit,
    // What the operator's log would get.
    onerror: (error) => errors.push(error),
  });
});
afterEach(() => app.close());

async function connect(token: string) {
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    fetch: (url, init) => app.fetch(new Request(url, init)),
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

const base64 = Buffer.from(CONTENT).toString("base64");

describe("download_record_document on the server", () => {
  it("returns a link, and serves the file on resources/read with progress", async () => {
    const client = await connect("dora-token");
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual([
      "query_records",
      "get_record",
      "download_record_document",
    ]);

    const result = await client.callTool({
      name: "download_record_document",
      arguments: ARGS,
    });
    const uri = documentUri(ARGS);
    expect(result.content).toEqual([
      expect.objectContaining({ type: "text" }),
      {
        type: "resource_link",
        uri,
        name: FILE_NAME,
        mimeType: "application/pdf",
        size: CONTENT.byteLength,
      },
    ]);
    // The tool checks and links; it reads no content.
    expect(graphRequests.map((r) => r.url)).not.toContain(CONTENT_URL);

    const progress: unknown[] = [];
    const read = await client.readResource(
      { uri },
      { onprogress: (p) => progress.push(p) },
    );
    expect(read.contents).toEqual([
      { uri, mimeType: "application/pdf", blob: base64 },
    ]);
    expect(progress).toEqual([
      expect.objectContaining({
        progress: CONTENT.byteLength,
        total: CONTENT.byteLength,
      }),
    ]);
    // The read checked the record again.
    expect(dataverse.filter((r) => r.step === "record")).toHaveLength(2);
    await client.close();
  });

  it("writes an audit line for the call and for the read, with no content and no path", async () => {
    const client = await connect("dora-token");
    await client.callTool({
      name: "download_record_document",
      arguments: ARGS,
    });
    await client.readResource({ uri: documentUri(ARGS) });
    await client.close();

    const call = lines.find((l) => l.tool === "download_record_document");
    const read = lines.find((l) => l.resource === "record-document");
    expect(call).toMatchObject({
      token: "dora",
      entitySet: "accounts",
      id: RECORD,
      outcome: "ok",
      size: CONTENT.byteLength,
      path: { length: [...PATH].length, hmac: expect.any(String) },
    });
    expect(read).toMatchObject({
      token: "dora",
      entitySet: "accounts",
      id: RECORD,
      outcome: "ok",
      size: CONTENT.byteLength,
      path: call?.path,
    });
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain(base64);
    expect(logged).not.toContain(FILE_NAME);
    expect(logged).not.toContain("Contracts");
  });

  it("reads the record and its locations on behalf of the token's user", async () => {
    const client = await connect("dave-token");
    await client.readResource({ uri: documentUri(ARGS) });
    await client.close();
    expect(dataverse.filter((r) => r.step !== "metadata")).toEqual([
      ...["record", "locations", "library", "site"].map((step) =>
        expect.objectContaining({ step, as: DAVE }),
      ),
      // Only refuses, so it is read as the application user.
      { step: "children", path: expect.any(String) },
    ]);
  });

  it("refuses a URI whose path leaves the folder, before any request", async () => {
    const client = await connect("dora-token");
    const uri = documentUri({ ...ARGS, path: "../other/secret.pdf" });
    await expect(client.readResource({ uri })).rejects.toThrow(
      /Invalid document path/,
    );
    await client.close();
    expect(dataverse).toEqual([]);
    expect(graphRequests).toEqual([]);
    expect(lines.find((l) => l.resource === "record-document")).toMatchObject({
      outcome: "refused",
      check: "document-path",
    });
  });

  // Graph reported a size under the limit; the content grows past it.
  it("returns no blob for a file that grows past the limit, and logs no name", async () => {
    storage = () => chunked(LARGE_CONTENT);
    const client = await connect("dora-token");
    await expect(
      client.readResource({ uri: documentUri(ARGS) }),
    ).rejects.toThrow(/size limit/);
    await client.close();
    expect(lines.find((l) => l.resource === "record-document")).toMatchObject({
      outcome: "graph-error",
      error: { class: "GraphError", reason: "too-large" },
    });
    const logged = JSON.stringify(lines) + errors.map((e) => e.message).join();
    expect(logged).not.toContain(FILE_NAME);
    expect(logged).not.toContain("Contracts");
  });

  it("logs a read whose URI the template does not match", async () => {
    const client = await connect("dora-token");
    await expect(
      client.readResource({
        uri: "dataverse-document:///accounts/x/a/b/c",
      }),
    ).rejects.toThrow();
    await client.close();
    expect(dataverse).toEqual([]);
    expect(lines.find((l) => l.resource === "record-document")).toMatchObject({
      token: "dora",
      outcome: "refused",
      check: "resource-not-found",
    });
  });

  // The SDK matches the URI as the URL parser writes it: a scheme in upper
  // case is the same scheme, and `..` is resolved first.
  it("audits a read as the SDK sees its URI", async () => {
    const alice = await connect("alice-token");
    await expect(
      alice.readResource({
        uri: documentUri(ARGS).replace(
          "dataverse-document",
          "DATAVERSE-DOCUMENT",
        ),
      }),
    ).rejects.toThrow();
    await alice.close();
    expect(lines.find((l) => l.resource === "record-document")).toMatchObject({
      token: "alice",
      check: "resource-not-in-role",
    });

    lines.length = 0;
    const dora = await connect("dora-token");
    await dora.readResource({
      uri: documentUri(ARGS).replace("///accounts/", "///x/../accounts/"),
    });
    await dora.close();
    expect(lines.filter((l) => l.resource === "record-document")).toEqual([
      expect.objectContaining({ outcome: "ok" }),
    ]);
  });

  it("gives a role without the group neither the tool nor the file", async () => {
    const client = await connect("alice-token");
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).not.toContain("download_record_document");
    await expect(
      client.readResource({ uri: documentUri(ARGS) }),
    ).rejects.toThrow();
    await client.close();
    expect(dataverse).toEqual([]);
    expect(graphRequests).toEqual([]);
    expect(lines.find((l) => l.resource === "record-document")).toMatchObject({
      token: "alice",
      outcome: "refused",
      check: "resource-not-in-role",
    });
  });
});
