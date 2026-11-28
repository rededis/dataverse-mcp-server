import { describe, expect, it } from "vitest";
import { GraphClient, GraphError } from "../src/graph.js";
import {
  CONTENT,
  CONTENT_URL,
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
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await graph.download(ITEM_CONTENT, {
    maxBytes,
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
    expect(methods.sort()).toEqual(["download", "get", "read", "send"]);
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
