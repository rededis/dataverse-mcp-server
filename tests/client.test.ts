import { beforeEach, describe, expect, it, vi } from "vitest";
import { DataverseAuth } from "../src/auth.js";
import { DataverseClient } from "../src/client.js";
import {
  DataverseApiError,
  DataverseCallerDeniedError,
  DataverseError,
} from "../src/errors.js";
import type { HttpRequest, RequestExecutor } from "../src/executor.js";

describe("DataverseClient", () => {
  let client: DataverseClient;

  beforeEach(() => {
    vi.restoreAllMocks();
    const auth = new DataverseAuth(
      "tenant",
      "client",
      "secret",
      "https://org.crm.dynamics.com",
    );
    vi.spyOn(auth, "getToken").mockResolvedValue("test-token");
    client = new DataverseClient(auth, "https://org.crm.dynamics.com");
  });

  it("sends GET request with correct URL and headers", async () => {
    const mockData = { value: [{ id: "1" }] };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify(mockData), { status: 200 }),
      );

    const result = await client.get("/accounts?$top=1");

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, options] = fetchSpy.mock.calls[0]!;
    expect(url).toBe(
      "https://org.crm.dynamics.com/api/data/v9.2/accounts?$top=1",
    );
    expect(options?.method).toBe("GET");
    expect(options?.headers).toMatchObject({
      Authorization: "Bearer test-token",
    });
    expect(result).toEqual(mockData);
  });

  it("sends POST request with body", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, {
        status: 204,
        headers: {
          "OData-EntityId": "https://org/api/data/v9.2/accounts(123)",
        },
      }),
    );

    const result = await client.post("/accounts", { name: "Test" });

    const [, options] = fetchSpy.mock.calls[0]!;
    expect(options?.method).toBe("POST");
    expect(options?.body).toBe(JSON.stringify({ name: "Test" }));
    expect(result).toEqual({
      "@odata.entityId": "https://org/api/data/v9.2/accounts(123)",
    });
  });

  it("throws on error response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response('{"error":"not found"}', { status: 404 }),
    );

    await expect(client.get("/bad")).rejects.toThrow(
      "Dataverse API error (404)",
    );
  });

  it("throws DataverseApiError with the status and the code from the error body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        '{"error":{"code":"0x80060888","message":"Resource not found"}}',
        { status: 404 },
      ),
    );

    const error = await client.get("/bad").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DataverseApiError);
    expect((error as DataverseApiError).status).toBe(404);
    expect((error as DataverseApiError).code).toBe("0x80060888");
    expect((error as DataverseApiError).method).toBe("GET");
    // Message text is unchanged from before typed errors.
    expect((error as Error).message).toBe(
      'Dataverse API error (404): {"error":{"code":"0x80060888","message":"Resource not found"}}',
    );
  });

  it("leaves code undefined when the error body is not JSON", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<html>gateway</html>", { status: 502 }),
    );

    const error = await client.get("/bad").catch((e: unknown) => e);

    expect((error as DataverseApiError).status).toBe(502);
    expect((error as DataverseApiError).code).toBeUndefined();
  });

  it("handles 204 with no OData-EntityId", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 204 }),
    );

    const result = await client.delete("/accounts(123)");
    expect(result).toEqual({});
  });
});

describe("DataverseClient with an injected executor", () => {
  function recordingExecutor(status = 200, body = "{}") {
    const requests: HttpRequest[] = [];
    const executor: RequestExecutor = {
      execute: async (request) => {
        requests.push(request);
        return { status, headers: new Headers(), body };
      },
    };
    return { executor, requests };
  }

  function makeClient(executor: RequestExecutor) {
    const auth = new DataverseAuth(
      "tenant",
      "client",
      "secret",
      "https://org.crm.dynamics.com",
    );
    vi.spyOn(auth, "getToken").mockResolvedValue("test-token");
    return new DataverseClient(auth, "https://org.crm.dynamics.com/", {
      executor,
    });
  }

  it("hands the executor a complete request and parses its response", async () => {
    const { executor, requests } = recordingExecutor(200, '{"id":"1"}');
    const client = makeClient(executor);

    const result = await client.request("/accounts", {
      method: "PATCH",
      body: { name: "A" },
      headers: { "If-Match": "*" },
    });

    expect(result).toEqual({ id: "1" });
    expect(requests).toEqual([
      {
        method: "PATCH",
        url: "https://org.crm.dynamics.com/api/data/v9.2/accounts",
        headers: {
          Authorization: "Bearer test-token",
          "OData-Version": "4.0",
          "OData-MaxVersion": "4.0",
          Accept: "application/json",
          "If-Match": "*",
          "Content-Type": "application/json",
        },
        body: '{"name":"A"}',
      },
    ]);
  });

  it("passes absolute URLs (e.g. @odata.nextLink) through unchanged", async () => {
    const { executor, requests } = recordingExecutor();
    const client = makeClient(executor);
    const next =
      "https://org.crm.dynamics.com/api/data/v9.2/accounts?$skiptoken=x";

    await client.get(next);

    expect(requests[0]!.url).toBe(next);
    expect(requests[0]!.body).toBeUndefined();
  });

  it("reports a 2xx body that is not JSON as a DataverseError", async () => {
    const { executor } = recordingExecutor(200, "<html>proxy login</html>");
    const client = makeClient(executor);

    const error = await client.get("/accounts").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DataverseError);
    expect((error as Error).message).toBe(
      "Dataverse returned 200 with a body that is not JSON: GET https://org.crm.dynamics.com/api/data/v9.2/accounts",
    );
  });

  it("does not catch what the executor rejects with", async () => {
    const failure = new Error("from the executor");
    const client = makeClient({ execute: () => Promise.reject(failure) });

    await expect(client.get("/accounts")).rejects.toBe(failure);
  });
});

describe("DataverseClient on behalf of a user", () => {
  const USER = "22222222-2222-2222-2222-222222222222";
  const caller = { name: "support-agent", objectId: USER };

  function setup(status = 200, body = "{}") {
    const requests: HttpRequest[] = [];
    const executor: RequestExecutor = {
      execute: async (request) => {
        requests.push(request);
        return { status, headers: new Headers(), body };
      },
    };
    const auth = new DataverseAuth(
      "tenant",
      "client",
      "secret",
      "https://org.crm.dynamics.com",
    );
    const getToken = vi.spyOn(auth, "getToken").mockResolvedValue("t");
    const base = new DataverseClient(auth, "https://org.crm.dynamics.com", {
      executor,
    });
    return { base, requests, getToken };
  }

  it("sends CallerObjectId on every request, and the base client does not", async () => {
    const { base, requests } = setup();
    const user = base.onBehalfOf(caller);

    await user.post("/emails", { subject: "Hi" });
    await base.get("/WhoAmI");

    expect(requests[0]!.headers.CallerObjectId).toBe(USER);
    expect(requests[0]!.url).toBe(
      "https://org.crm.dynamics.com/api/data/v9.2/emails",
    );
    expect(requests[1]!.headers).not.toHaveProperty("CallerObjectId");
  });

  // No header passed to request() may change who makes the request: not the
  // user acted for, not the token, and not a second, legacy caller header.
  it.each([
    "CallerObjectId",
    "callerobjectid",
    "MSCRMCallerID",
    "mscrmcallerid",
    "Authorization",
    "authorization",
  ])("refuses a %s header from the caller of request()", async (name) => {
    const { base, requests } = setup();
    for (const client of [base, base.onBehalfOf(caller)]) {
      await expect(
        client.request("/WhoAmI", {
          headers: { [name]: "33333333-3333-3333-3333-333333333333" },
        }),
      ).rejects.toThrow(`Refused a request that sets who makes it: ${name}`);
    }
    expect(requests).toEqual([]);
  });

  it("still sends the headers a tool may set", async () => {
    const { base, requests } = setup();
    await base
      .onBehalfOf(caller)
      .patch("/accounts(1)", {}, { "If-Match": "*" });
    expect(requests[0]!.headers).toMatchObject({
      "If-Match": "*",
      CallerObjectId: USER,
      Authorization: "Bearer t",
    });
  });

  it("shares the token source and executor with the base client", async () => {
    const { base, requests, getToken } = setup();
    await base.onBehalfOf(caller).get("/WhoAmI");
    expect(getToken).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("names the token and user when Dataverse denies a privilege", async () => {
    const body = JSON.stringify({
      error: {
        code: "0x80040220",
        message:
          "Principal user (Id=9f0c…, type=8, roleCount=1) is missing prvCreateContact privilege (Id=…) on OTC=2 for entity 'contact'.",
      },
    });
    const { base } = setup(403, body);
    const error = await base
      .onBehalfOf(caller)
      .post("/contacts", {})
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DataverseCallerDeniedError);
    expect(error).toBeInstanceOf(DataverseApiError);
    const denied = error as DataverseCallerDeniedError;
    expect(denied.status).toBe(403);
    expect(denied.code).toBe("0x80040220");
    expect(denied.message).toContain(`user ${USER}`);
    expect(denied.message).toContain('token "support-agent"');
    expect(denied.message).toContain("missing prvCreateContact privilege");
  });

  it("says what to fix when the application user may not act on behalf of others", async () => {
    const body = JSON.stringify({
      error: { code: "0x8004A110", message: "Caller does not have privilege" },
    });
    const { base } = setup(403, body);
    const error = (await base
      .onBehalfOf(caller)
      .get("/WhoAmI")
      .catch((e: unknown) => e)) as Error;

    expect(error.message).toContain("prvActOnBehalfOfAnotherUser");
    // Operators' logs print the stack: it must carry the same explanation.
    expect(error.stack).toContain("prvActOnBehalfOfAnotherUser");
    expect(error.message).toContain("not through a team");
  });

  // A disabled or unlicensed user is refused with other codes; the message
  // must not blame a privilege it does not know is missing.
  it("passes any other 403 on without naming a privilege", async () => {
    const body = JSON.stringify({
      error: { code: "0x8004d24b", message: "The user is disabled." },
    });
    const { base } = setup(403, body);
    const error = (await base
      .onBehalfOf(caller)
      .get("/WhoAmI")
      .catch((e: unknown) => e)) as Error;

    expect(error).toBeInstanceOf(DataverseCallerDeniedError);
    expect(error.message).toBe(
      `Dataverse refused this call made for user ${USER}, on whose behalf token "support-agent" acts. Dataverse said: The user is disabled.`,
    );
  });

  it("leaves a 403 to the application user itself as it was", async () => {
    const { base } = setup(403, '{"error":{"code":"0x80040220"}}');
    const error = await base.get("/contacts").catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(DataverseCallerDeniedError);
    expect(error).toBeInstanceOf(DataverseApiError);
  });
});

describe("DataverseClient request paths", () => {
  function setup() {
    const requests: HttpRequest[] = [];
    const executor: RequestExecutor = {
      execute: async (request) => {
        requests.push(request);
        return { status: 200, headers: new Headers(), body: "{}" };
      },
    };
    const auth = new DataverseAuth(
      "t",
      "c",
      "s",
      "https://org.crm.dynamics.com",
    );
    vi.spyOn(auth, "getToken").mockResolvedValue("t");
    const client = new DataverseClient(auth, "https://org.crm.dynamics.com", {
      executor,
    });
    return { client, requests };
  }

  // Each of these would reach another resource than the one the path names,
  // whichever tool built it.
  it.each([
    "/EntityDefinitions(LogicalName='/../contacts?$top=5#')/Attributes",
    "/emails(1)/%2e%2e/accounts",
    "/emails(1)/.%2E/accounts",
    "/emails/./x",
    "/emails\\..\\accounts",
    "/accounts#x",
    "/emails/.\t./accounts",
    "/emails/.\n./accounts",
  ])("refuses %j without sending it", async (path) => {
    const { client, requests } = setup();
    await expect(client.get(path)).rejects.toThrow(
      /Refused a request path that would reach another resource/,
    );
    expect(requests).toEqual([]);
  });

  it.each([
    "/accounts?$filter=name eq 'a..b' and contains(x,'#')",
    "/Microsoft.Dynamics.CRM.WhoAmI",
    "/EntityDefinitions(LogicalName='account')/Attributes/Microsoft.Dynamics.CRM.PicklistAttributeMetadata",
    "https://org.crm.dynamics.com/api/data/v9.2/accounts?$skiptoken=%3Ccookie%20pagenumber=%222%22/%3E",
  ])("sends %j", async (path) => {
    const { client, requests } = setup();
    await client.get(path);
    expect(requests).toHaveLength(1);
  });
});

// What a call's requests report to the audit log (#78).
describe("DataverseClient observed", () => {
  function setup(responses: { status: number; body?: string }[]) {
    const requests: HttpRequest[] = [];
    const executor: RequestExecutor = {
      execute: async (request) => {
        requests.push(request);
        const r = responses.shift() ?? { status: 200 };
        return {
          status: r.status,
          headers: new Headers(),
          body: r.body ?? "{}",
        };
      },
    };
    const auth = new DataverseAuth(
      "t",
      "c",
      "s",
      "https://org.crm.dynamics.com",
    );
    vi.spyOn(auth, "getToken").mockResolvedValue("t");
    const base = new DataverseClient(auth, "https://org.crm.dynamics.com", {
      executor,
    });
    const events: unknown[] = [];
    const observer = {
      sent: () => events.push("sent"),
      answered: (r: unknown) => events.push(r),
    };
    return { base, requests, events, observer };
  }

  it("reports the rows of each response", async () => {
    const { base, events, observer } = setup([
      {
        status: 200,
        body: JSON.stringify({
          value: [{}, {}],
          "@odata.nextLink": "https://x",
        }),
      },
      { status: 200, body: "{}" },
    ]);
    const client = base.observed(observer);

    await client.get("/accounts");
    await client.get("/accounts(1)");

    expect(events).toEqual([
      { records: 2, more: true },
      { records: undefined, more: false },
    ]);
  });

  it("puts the observer on each request for the executors", async () => {
    const { base, requests, observer } = setup([]);
    await base.observed(observer).get("/accounts");
    expect(requests[0]!.observer).toBe(observer);
  });

  it("keeps it when acting on behalf of a user, and the base client has none", async () => {
    const { base, requests, observer } = setup([]);
    const user = {
      name: "dave",
      objectId: "22222222-2222-2222-2222-222222222222",
    };

    await base.observed(observer).onBehalfOf(user).get("/a");
    await base.onBehalfOf(user).observed(observer).get("/b");
    await base.get("/c");

    expect(requests.map((r) => [r.observer, r.headers.CallerObjectId])).toEqual(
      [
        [observer, user.objectId],
        [observer, user.objectId],
        [undefined, undefined],
      ],
    );
  });

  it("reports no rows for a request that fails", async () => {
    const { base, events, observer } = setup([{ status: 404 }]);
    await base
      .observed(observer)
      .get("/accounts")
      .catch(() => {});
    expect(events).toEqual([]);
  });
});

// #193: a next link becomes a cursor only when it is this environment's.
describe("DataverseClient.pathOf", () => {
  const auth = {} as DataverseAuth;
  const link =
    "/accounts?$select=name&$skiptoken=%3Ccookie%20pagenumber=%222%22/%3E";
  const ORG = "https://org.crm.dynamics.com";

  it.each([
    [ORG, `${ORG}/api/data/v9.2${link}`],
    [`${ORG}/`, `${ORG}/api/data/v9.2${link}`],
    ["https://Org.CRM.dynamics.com", `${ORG}/api/data/v9.2${link}`],
    [`${ORG}:443`, `${ORG}/api/data/v9.2${link}`],
    [ORG, `https://ORG.crm.dynamics.com:443/api/data/v9.2${link}`],
    // An on-premises org name in the path, in another letter case.
    [
      "https://crm.example.com/Contoso",
      `https://crm.example.com/contoso/api/data/v9.2${link}`,
    ],
  ])("configured as %s, takes back %s unchanged", (configured, url) => {
    expect(new DataverseClient(auth, configured).pathOf(url)).toBe(link);
  });

  it.each([
    "https://evil.example/api/data/v9.2/accounts?x",
    `${ORG}.evil.example/api/data/v9.2/accounts?x`,
    "https://org.crm.dynamics.com@evil.example/api/data/v9.2/accounts?x",
    "http://org.crm.dynamics.com/api/data/v9.2/accounts?x",
    `${ORG}:8443/api/data/v9.2/accounts?x`,
    `${ORG}/api/data/v9.1/accounts?x`,
    `${ORG}/api/data/v9.2x/accounts?x`,
    "/api/data/v9.2/accounts?x",
    "not a url",
  ])("refuses %s", (url) => {
    expect(new DataverseClient(auth, ORG).pathOf(url)).toBeUndefined();
  });
});
