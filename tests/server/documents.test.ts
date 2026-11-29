import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServerApp } from "../../src/server/app.js";
import { type AuditLine, AuditLog } from "../../src/server/audit.js";
import type { Role } from "../../src/server/config.js";
import {
  DocumentBudgetError,
  DocumentReadBudget,
  documentUri,
} from "../../src/server/documents.js";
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

/** A server whose document reads may hold `budgetBytes` at once. */
function start(budgetBytes = 4 * 1024 * 1024) {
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
        maxBytesInFlight: budgetBytes,
      },
    }),
    audit,
    // What the operator's log would get.
    onerror: (error) => errors.push(error),
  });
}

beforeEach(() => {
  lines = [];
  dataverse = [];
  graphRequests = [];
  errors = [];
  storage = () => new Response(CONTENT);
  start();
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

describe("DocumentReadBudget", () => {
  it("takes, grows and gives back, and refuses what does not fit", () => {
    const budget = new DocumentReadBudget(100);
    const first = budget.take(40);
    expect(first.inFlightBytes).toBe(40);
    first.grow(70);
    expect(() => budget.take(40)).toThrow(DocumentBudgetError);
    expect(() => first.grow(110)).toThrow(DocumentBudgetError);
    const second = budget.take(30);
    expect(second.inFlightBytes).toBe(100);
    first.release();
    first.release();
    expect(budget.take(70).inFlightBytes).toBe(100);
    second.release();
  });
});

describe("download_record_document on the server", () => {
  it("returns a link, and serves the file on resources/read with progress", async () => {
    const client = await connect("dora-token");
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual([
      "query_records",
      "get_record",
      "aggregate_records",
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
      // The budget this read took, and what the process held after it.
      inFlightBytes: CONTENT.byteLength,
      rssBytes: expect.any(Number),
    });
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain(base64);
    expect(logged).not.toContain(FILE_NAME);
    expect(logged).not.toContain("Contracts");
  });

  it("reads the table, the record and its locations on behalf of the token's user", async () => {
    const client = await connect("dave-token");
    await client.readResource({ uri: documentUri(ARGS) });
    await client.close();
    expect(dataverse).toEqual([
      // The catalog's check, then the table's metadata (ADR-0002 §4).
      ...["metadata", "metadata", "record", "locations", "library", "site"].map(
        (step) => expect.objectContaining({ step, as: DAVE }),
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

  // documents.maxBytesInFlight: room for one file of the fixture's size.
  it("refuses a read that does not fit in the budget of reads at once, and frees it after", async () => {
    await app.close();
    start(CONTENT.byteLength);
    let arrive: () => void = () => {};
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    storage = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            await arrived;
            controller.enqueue(CONTENT);
            controller.close();
          },
        }),
      );
    const first = await connect("dora-token");
    const second = await connect("dora-token");
    const pending = first.readResource({ uri: documentUri(ARGS) });
    // The first read holds the budget once its download has started.
    while (!graphRequests.some((r) => r.url === STORAGE_URL)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await expect(
      second.readResource({ uri: documentUri(ARGS) }),
    ).rejects.toThrow(/busy reading other files/);
    arrive();
    await expect(pending).resolves.toBeDefined();
    // Given back: the next read fits again.
    storage = () => new Response(CONTENT);
    await expect(
      second.readResource({ uri: documentUri(ARGS) }),
    ).resolves.toBeDefined();
    await first.close();
    await second.close();

    const reads = lines.filter((l) => l.resource === "record-document");
    expect(reads.map((l) => [l.outcome, l.check, l.inFlightBytes])).toEqual([
      ["refused", "document-budget", CONTENT.byteLength],
      ["ok", undefined, CONTENT.byteLength],
      ["ok", undefined, CONTENT.byteLength],
    ]);
  });

  // The result stays in memory until its response is written: the budget
  // is given back then, not when the handler returns.
  it("holds the budget until the read's response has been read", async () => {
    await app.close();
    start(CONTENT.byteLength);
    const unread = await app.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          Authorization: "Bearer dora-token",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "resources/read",
          "Mcp-Name": documentUri(ARGS),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: {
            uri: documentUri(ARGS),
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
    expect(unread.status).toBe(200);
    // Wait for the first read's handler to finish, its body still unread.
    while (!lines.some((l) => l.resource === "record-document")) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const client = await connect("dora-token");
    await expect(
      client.readResource({ uri: documentUri(ARGS) }),
    ).rejects.toThrow(/busy reading other files/);
    expect(await unread.text()).toContain(
      Buffer.from(CONTENT).toString("base64"),
    );
    await expect(
      client.readResource({ uri: documentUri(ARGS) }),
    ).resolves.toBeDefined();
    await client.close();
  });

  it("gives the budget back when the client goes away before the response is read", async () => {
    await app.close();
    start(CONTENT.byteLength);
    const client = await connect("dora-token");
    const abandoned = new AbortController();
    const first = app.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        signal: abandoned.signal,
        headers: {
          Authorization: "Bearer dora-token",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "resources/read",
          "Mcp-Name": documentUri(ARGS),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: {
            uri: documentUri(ARGS),
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
    const response = await first;
    while (!lines.some((l) => l.resource === "record-document")) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await response.body?.cancel();
    await expect(
      client.readResource({ uri: documentUri(ARGS) }),
    ).resolves.toBeDefined();
    await client.close();
  });

  // Graph reported a size under the budget; the content is longer.
  it("takes more of the budget for a file longer than reported, and refuses what does not fit", async () => {
    await app.close();
    start(CONTENT.byteLength * 2);
    storage = () =>
      chunked(LARGE_CONTENT.slice(0, CONTENT.byteLength * 8), 256);
    const client = await connect("dora-token");
    await expect(
      client.readResource({ uri: documentUri(ARGS) }),
    ).rejects.toThrow(/busy reading other files/);
    await client.close();
    expect(lines.find((l) => l.resource === "record-document")).toMatchObject({
      outcome: "refused",
      check: "document-budget",
      // What the read took at admission, not what it asked for later.
      inFlightBytes: CONTENT.byteLength,
    });
  });

  // Twice what is needed does not fit, just what is needed does.
  it("grows by just what is needed when twice that does not fit", async () => {
    await app.close();
    start(1000);
    storage = () => chunked(LARGE_CONTENT.slice(0, 600), 256);
    const client = await connect("dora-token");
    const read = await client.readResource({ uri: documentUri(ARGS) });
    await client.close();
    expect(
      Buffer.from((read.contents[0] as { blob: string }).blob, "base64"),
    ).toHaveLength(600);
  });

  it("gives the budget back when a read fails", async () => {
    await app.close();
    start(CONTENT.byteLength);
    storage = () => new Response("nope", { status: 500 });
    const client = await connect("dora-token");
    await expect(
      client.readResource({ uri: documentUri(ARGS) }),
    ).rejects.toThrow();
    storage = () => new Response(CONTENT);
    await expect(
      client.readResource({ uri: documentUri(ARGS) }),
    ).resolves.toBeDefined();
    await client.close();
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
