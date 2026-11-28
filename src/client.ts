import type { DataverseAuth } from "./auth.js";
import {
  DataverseApiError,
  DataverseCallerDeniedError,
  DataverseError,
  type OnBehalfOf,
  RefusedError,
} from "./errors.js";
import { FetchExecutor, type RequestExecutor } from "./executor.js";
import type { Listing, RequestObserver } from "./http.js";

export interface DataverseRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Reported to the observer with the response, for the audit log. */
  listing?: Listing;
}

export interface DataverseClientOptions {
  apiVersion?: string;
  /** Performs the HTTP exchange. Defaults to a FetchExecutor with the default timeout. */
  executor?: RequestExecutor;
  /** Every request is made on behalf of this user (`CallerObjectId`). */
  caller?: OnBehalfOf;
  observer?: RequestObserver;
}

// What fetch would resolve or cut off in the path, so that it addressed
// another resource than the one built: a `.` or `..` segment, encoded dots,
// a backslash (a `/` to the URL parser), a fragment, and control characters,
// tabs and newlines included, which the parser deletes (`.\t.` becomes `..`).
// Only the part before `?` is checked: a query may hold such text as data.
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what this refuses.
const UNSAFE_PATH = /(^|\/)\.{1,2}(\/|$)|%2e|\\|#|[\x00-\x1f\x7f]/i;

/**
 * The last line of defence against a tool argument that changes which
 * resource a request reaches (`/EntityDefinitions(LogicalName='/../contacts`).
 * Tools check their arguments first, with messages that say what is wrong;
 * this catches the tool that forgot. Absolute URLs are Dataverse's own
 * (`@odata.nextLink`) and pass.
 */
export function assertPathStaysPut(path: string): void {
  // split always returns at least one element; the default never applies.
  const [beforeQuery = ""] = path.split("?", 1);
  if (UNSAFE_PATH.test(beforeQuery)) {
    throw new RefusedError(
      "path",
      `Refused a request path that would reach another resource: ${beforeQuery}`,
    );
  }
}

// The headers that say who makes a request. Only the client sets them, from
// its token and its caller: a header passed to request() must not replace
// them, nor add MSCRMCallerID next to CallerObjectId. Header names are
// case-insensitive, so they are compared in lower case.
const IDENTITY_HEADERS = new Set([
  "authorization",
  "callerobjectid",
  "mscrmcallerid",
]);

function assertNoIdentityHeaders(headers: Record<string, string>): void {
  const found = Object.keys(headers).filter((name) =>
    IDENTITY_HEADERS.has(name.toLowerCase()),
  );
  if (found.length > 0) {
    throw new RefusedError(
      "identity-headers",
      `Refused a request that sets who makes it: ${found.join(", ")}`,
    );
  }
}

export class DataverseClient {
  private baseUrl: string;
  /** baseUrl parsed, on first use by pathOf. */
  private base?: URL;
  private executor: RequestExecutor;
  private caller?: OnBehalfOf;
  private observer?: RequestObserver;

  constructor(
    private auth: DataverseAuth,
    private resourceUrl: string,
    private options: DataverseClientOptions = {},
  ) {
    const normalizedUrl = resourceUrl.replace(/\/+$/, "");
    this.baseUrl = `${normalizedUrl}/api/data/${options.apiVersion ?? "v9.2"}`;
    this.executor = options.executor ?? new FetchExecutor();
    this.caller = options.caller;
    this.observer = options.observer;
  }

  /**
   * The same client, with every request made on behalf of a Dataverse user
   * (ADR-0001 §8): Dataverse then applies that user's privileges and records
   * the user as the author, with the application user as the delegate
   * (`createdonbehalfby`). It shares the token cache and the executor, so the
   * service protection state stays one per process.
   */
  onBehalfOf(caller: OnBehalfOf): DataverseClient {
    return new DataverseClient(this.auth, this.resourceUrl, {
      ...this.options,
      executor: this.executor,
      caller,
    });
  }

  /**
   * The same client, reporting its requests to an observer: one call's view,
   * for the audit log. Like onBehalfOf it shares the token cache and the
   * executor, and the two combine in either order.
   */
  observed(observer: RequestObserver): DataverseClient {
    return new DataverseClient(this.auth, this.resourceUrl, {
      ...this.options,
      executor: this.executor,
      observer,
    });
  }

  /**
   * A URL of this client's own environment as a path to pass back to
   * request(), such as an `@odata.nextLink`; undefined for any other URL.
   */
  pathOf(url: string): string | undefined {
    // The origin is compared parsed, so that the letter case of the host or
    // an explicit default port in the configured URL does not matter, and
    // the base path without regard to case (an on-premises org name). The
    // rest is cut from the string as it came: parsing would re-encode the
    // query, and Dataverse wants its next link back unchanged.
    const [, origin, rest = ""] =
      /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)(.*)$/is.exec(url) ?? [];
    if (origin === undefined) return undefined;
    this.base ??= new URL(this.baseUrl);
    let sameOrigin: boolean;
    try {
      sameOrigin = new URL(origin).origin === this.base.origin;
    } catch {
      return undefined;
    }
    const basePath = `${this.base.pathname}/`;
    const head = rest.slice(0, basePath.length);
    if (!sameOrigin || head.toLowerCase() !== basePath.toLowerCase()) {
      return undefined;
    }
    return rest.slice(basePath.length - 1);
  }

  async request(
    path: string,
    options: DataverseRequestOptions = {},
  ): Promise<unknown> {
    if (!path.startsWith("http")) assertPathStaysPut(path);
    assertNoIdentityHeaders(options.headers ?? {});
    const token = await this.auth.getToken();
    const url = path.startsWith("http") ? path : `${this.baseUrl}${path}`;
    const method = options.method || "GET";

    const headers: Record<string, string> = {
      "OData-Version": "4.0",
      "OData-MaxVersion": "4.0",
      Accept: "application/json",
      ...options.headers,
      // Last, so that nothing above can stand in for them.
      Authorization: `Bearer ${token}`,
      // Microsoft's preferred header; MSCRMCallerID with a systemuserid is
      // the legacy one.
      ...(this.caller && { CallerObjectId: this.caller.objectId }),
    };

    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await this.executor.execute({
      method,
      url,
      headers,
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
      ...(this.observer && { observer: this.observer }),
    });

    if (response.status === 204) {
      const entityId = response.headers.get("OData-EntityId");
      return entityId ? { "@odata.entityId": entityId } : {};
    }

    if (this.caller && response.status === 403) {
      throw new DataverseCallerDeniedError(
        { method, url },
        response.body,
        this.caller,
      );
    }

    if (response.status < 200 || response.status >= 300) {
      throw new DataverseApiError(
        response.status,
        { method, url },
        response.body,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch (err) {
      throw new DataverseError(
        `Dataverse returned ${response.status} with a body that is not JSON: ${method} ${url}`,
        { cause: err },
      );
    }
    if (this.observer?.answered) {
      const page = parsed as { value?: unknown; "@odata.nextLink"?: unknown };
      this.observer.answered({
        records: Array.isArray(page?.value) ? page.value.length : undefined,
        more: typeof page?.["@odata.nextLink"] === "string",
        ...(options.listing && { listing: options.listing }),
      });
    }
    return parsed;
  }

  async get(
    path: string,
    options: Pick<DataverseRequestOptions, "headers" | "listing"> = {},
  ): Promise<unknown> {
    return this.request(path, options);
  }

  async post(path: string, body: unknown): Promise<unknown> {
    return this.request(path, { method: "POST", body });
  }

  async patch(
    path: string,
    body: unknown,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    return this.request(path, { method: "PATCH", body, headers });
  }

  async delete(path: string): Promise<unknown> {
    return this.request(path, { method: "DELETE" });
  }
}
