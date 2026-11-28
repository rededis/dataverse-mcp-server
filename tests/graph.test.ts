import { describe, expect, it } from "vitest";
import { GraphClient, GraphError } from "../src/graph.js";
import {
  CONTENT,
  CONTENT_URL,
  chunked,
  fakeGraph,
  type GraphRequest,
  STORAGE_URL,
} from "./documents-fixtures.js";

const ITEM_CONTENT = CONTENT_URL.replace(
  "https://graph.microsoft.com/v1.0",
  "",
);

async function download(
  graph: GraphClient,
  maxBytes = 1024 * 1024,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await graph.download(ITEM_CONTENT, {
    maxBytes,
    expectedBytes: CONTENT.byteLength,
    ...(signal && { signal }),
    onChunk: (c) => {
      chunks.push(c);
    },
  });
  return new Uint8Array(Buffer.concat(chunks));
}

describe("GraphClient", () => {
  // The app registration may hold write access to all of SharePoint.
  it("has no method that could change anything", () => {
    const methods = Object.getOwnPropertyNames(GraphClient.prototype).filter(
      (name) => name !== "constructor",
    );
    expect(methods.sort()).toEqual(["download", "get", "send", "step"]);
  });

  it("downloads binary content through the redirect, without sending the Graph token on", async () => {
    const requests: GraphRequest[] = [];
    const bytes = await download(fakeGraph({}, requests));
    expect(bytes).toEqual(CONTENT);
    expect(requests).toEqual([
      { url: CONTENT_URL, method: "GET", authorization: "Bearer graph-token" },
      { url: STORAGE_URL, method: "GET" },
    ]);
  });

  it("refuses a redirect to a location that is not https", async () => {
    const graph = fakeGraph({
      [CONTENT_URL]: () =>
        new Response(null, {
          status: 302,
          headers: { Location: "http://contoso.example/file" },
        }),
    });
    await expect(download(graph)).rejects.toMatchObject({
      reason: "redirect",
    });
  });

  it("stops a download that grows past the limit", async () => {
    const graph = fakeGraph();
    const error = await download(graph, CONTENT.byteLength - 1).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(GraphError);
    expect((error as GraphError).reason).toBe("too-large");
  });

  it("waits out throttling within the configured limits", async () => {
    let answered = 0;
    const requests: GraphRequest[] = [];
    const graph = fakeGraph(
      {
        [CONTENT_URL]: () =>
          answered++ === 0
            ? new Response(null, {
                status: 429,
                headers: { "Retry-After": "0" },
              })
            : new Response(null, {
                status: 302,
                headers: { Location: STORAGE_URL },
              }),
      },
      requests,
    );
    expect(await download(graph)).toEqual(CONTENT);
    expect(requests.map((r) => r.url)).toEqual([
      CONTENT_URL,
      CONTENT_URL,
      STORAGE_URL,
    ]);
  });

  it("waits out throttling by the storage host too, still without the token", async () => {
    let answered = 0;
    const requests: GraphRequest[] = [];
    const graph = fakeGraph(
      {
        [STORAGE_URL]: () =>
          answered++ === 0
            ? new Response(null, {
                status: 503,
                headers: { "Retry-After": "0" },
              })
            : new Response(CONTENT),
      },
      requests,
    );
    expect(await download(graph)).toEqual(CONTENT);
    expect(requests).toEqual([
      { url: CONTENT_URL, method: "GET", authorization: "Bearer graph-token" },
      { url: STORAGE_URL, method: "GET" },
      { url: STORAGE_URL, method: "GET" },
    ]);
  });

  // SharePoint may serve an Office file with the library's column values
  // written into it, so a longer body is not an error.
  it("accepts a file that arrives longer than Graph reported, within the limit", async () => {
    const longer = new Uint8Array(CONTENT.byteLength + 10);
    const graph = fakeGraph({ [STORAGE_URL]: () => new Response(longer) });
    expect((await download(graph)).byteLength).toBe(longer.byteLength);
  });

  // A throttling wait longer than the request timeout: neither the metadata
  // request's timeout nor the download's pause runs while it waits.
  it("does not count a throttling wait against the timeouts", async () => {
    let answered = 0;
    const graph = new GraphClient(
      { getToken: async () => "graph-token" },
      {
        timeoutMs: 30,
        maxRetryWaitMs: 10_000,
        // Each wait takes 80 ms, past the 30 ms timeout.
        sleep: () => new Promise((resolve) => setTimeout(resolve, 80)),
        fetch: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === STORAGE_URL) {
            return answered++ < 2
              ? new Response(null, {
                  status: 429,
                  headers: { "Retry-After": "0" },
                })
              : new Response(CONTENT);
          }
          if (url === CONTENT_URL) {
            return new Response(null, {
              status: 302,
              headers: { Location: STORAGE_URL },
            });
          }
          return answered++ < 4
            ? new Response(null, { status: 429 })
            : Response.json({ ok: true });
        }) as typeof fetch,
      },
    );
    expect(await download(graph)).toEqual(CONTENT);
    expect(await graph.get("/sites/x")).toEqual({ ok: true });
  });

  it("does not follow a next link off Graph v1.0, nor quote it", async () => {
    const graph = fakeGraph();
    const error = await graph
      .get("https://elsewhere.example/v1.0/sites/secret-site-id")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GraphError);
    expect((error as Error).message).not.toContain("secret-site-id");
  });

  // SharePoint may serve an Office file at another length than its item's
  // size; the length it announces is the one to hold it to.
  it("accepts a body as long as the content response announced", async () => {
    const graph = fakeGraph({
      [STORAGE_URL]: () =>
        new Response(CONTENT.slice(0, 100), {
          headers: { "Content-Length": "100" },
        }),
    });
    expect((await download(graph)).byteLength).toBe(100);
  });

  it("fails a file that arrives shorter than Graph reported", async () => {
    // A stream announces no length.
    const graph = fakeGraph({
      [STORAGE_URL]: () => chunked(CONTENT.slice(0, 100)),
    });
    const error = await download(graph).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "truncated" });
    expect((error as Error).message).toContain(
      `100 of ${CONTENT.byteLength} bytes`,
    );
  });

  // No limit on the whole download, only on a pause.
  it("fails a download that stops sending for the request timeout", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(CONTENT.slice(0, 10));
      },
    });
    const graph = new GraphClient(
      { getToken: async () => "graph-token" },
      {
        timeoutMs: 50,
        fetch: (async (input: string | URL | Request) =>
          String(input) === CONTENT_URL
            ? new Response(null, {
                status: 302,
                headers: { Location: STORAGE_URL },
              })
            : new Response(stalled)) as typeof fetch,
      },
    );
    await expect(download(graph)).rejects.toMatchObject({ reason: "timeout" });
  });

  it("tells a cancel by the client from a timeout, during a throttling wait too", async () => {
    const graph = new GraphClient(
      { getToken: async () => "graph-token" },
      {
        maxRetryWaitMs: 60_000,
        fetch: (async () =>
          new Response(null, {
            status: 429,
            headers: { "Retry-After": "30" },
          })) as typeof fetch,
      },
    );
    const controller = new AbortController();
    const pending = download(graph, 1024, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ reason: "cancelled" });
  });

  it("reads Retry-After as an HTTP date too", async () => {
    let answered = 0;
    const graph = fakeGraph({
      [CONTENT_URL]: () =>
        answered++ === 0
          ? new Response(null, {
              status: 429,
              headers: {
                "Retry-After": new Date(Date.now() + 60_000).toUTCString(),
              },
            })
          : new Response(null, {
              status: 302,
              headers: { Location: STORAGE_URL },
            }),
    });
    // The fixture allows 15 s: a date a minute ahead is refused.
    await expect(download(graph)).rejects.toMatchObject({
      reason: "throttled",
    });
  });

  it("gives up when Graph asks for a longer wait than allowed", async () => {
    const graph = fakeGraph({
      [CONTENT_URL]: () =>
        new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
    });
    await expect(download(graph)).rejects.toMatchObject({
      reason: "throttled",
      status: 429,
    });
  });

  it("reports a Graph error with its status", async () => {
    const graph = fakeGraph();
    await expect(graph.get("/sites/nowhere")).rejects.toMatchObject({
      reason: "status",
      status: 404,
    });
  });
});
