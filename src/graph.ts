// Microsoft Graph, read-only, for the files of record documents (#94). The
// app registration that reaches Graph often holds write access to all of
// SharePoint, so this client has no method other than GET: nothing built on
// it can upload, overwrite or delete.

import type { DataverseAuth } from "./auth.js";
import { describeCause, isTimeout } from "./errors.js";
import { backoffMs, parseRetryAfter } from "./service-protection.js";

export const GRAPH_RESOURCE = "https://graph.microsoft.com";
const GRAPH_BASE = `${GRAPH_RESOURCE}/v1.0`;

/**
 * Why a Graph request failed. Safe to log: `reason`, `status` and the class
 * name. The message is not: it carries Graph's text and the request path,
 * which holds folder and file names.
 */
export type GraphFailure =
  | "status"
  | "throttled"
  | "timeout"
  | "cancelled"
  | "network"
  | "not-json"
  | "redirect"
  | "too-large"
  | "truncated";

export class GraphError extends Error {
  constructor(
    readonly reason: GraphFailure,
    message: string,
    readonly status?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GraphError";
  }
}

export interface GraphClientOptions {
  /**
   * Each metadata request, and the longest a download may go without a
   * byte arriving: DATAVERSE_REQUEST_TIMEOUT_MS.
   */
  timeoutMs?: number;
  /** Sends per request when Graph or SharePoint throttles (429, 503): DATAVERSE_MAX_ATTEMPTS. */
  maxAttempts?: number;
  /** The longest Retry-After waited for: DATAVERSE_MAX_RETRY_WAIT_MS. */
  maxRetryWaitMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
  /** For tests: the wait before a resend. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface DownloadOptions {
  /** The download stops, with an error, once more bytes than this arrive. */
  maxBytes: number;
  /**
   * The size Graph reported: a body that ends short of it is an error,
   * unless the content response announced a length of its own.
   */
  expectedBytes: number;
  /** Called with each piece of the body, in order. */
  onChunk(chunk: Uint8Array): void | Promise<void>;
  /** The client's cancellation. */
  signal?: AbortSignal;
}

type TokenSource = Pick<DataverseAuth, "getToken">;

const THROTTLED = new Set([429, 503]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** One exchange: where it goes, whether it carries the Graph token. */
interface Exchange {
  url: string;
  /** What error messages name: the Graph path, never the storage URL. */
  path: string;
  authorized: boolean;
  redirect: RequestRedirect;
  /** The signal of one attempt, built for each send. */
  signal(): AbortSignal;
  /** Aborts when the client cancels; tells a cancel from a timeout. */
  cancel?: AbortSignal;
  /** Called before and after a throttling wait, which no timeout covers. */
  waiting?(): void;
  waited?(): void;
}

const NEVER = new AbortController().signal;

export class GraphClient {
  private timeoutMs: number;
  private maxAttempts: number;
  private maxRetryWaitMs: number;
  private fetch: typeof fetch;
  private sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(
    private auth: TokenSource,
    options: GraphClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 15_000;
    this.fetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleep;
  }

  /**
   * GET a Graph path (`/sites/…`) and parse its JSON. An `@odata.nextLink`
   * Graph returned is accepted as well: it is on Graph's own host.
   */
  async get(path: string, cancel?: AbortSignal): Promise<unknown> {
    const relative = path.startsWith(`${GRAPH_BASE}/`)
      ? path.slice(GRAPH_BASE.length)
      : path;
    if (!relative.startsWith("/")) {
      // A next link elsewhere than Graph v1.0; it is not followed, nor
      // quoted: it holds the site id.
      throw new GraphError(
        "status",
        "Microsoft Graph returned a link to another host or API version",
      );
    }
    const exchange: Exchange = {
      url: `${GRAPH_BASE}${relative}`,
      path: relative,
      authorized: true,
      redirect: "follow",
      signal: () => {
        const timeout = AbortSignal.timeout(this.timeoutMs);
        return cancel ? AbortSignal.any([timeout, cancel]) : timeout;
      },
      ...(cancel && { cancel }),
    };
    const response = await this.send(exchange);
    const text = await this.step(exchange, () => response.text());
    if (!response.ok) {
      throw new GraphError(
        "status",
        `Microsoft Graph error (${response.status}): GET ${relative}: ${text}`,
        response.status,
      );
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new GraphError(
        "not-json",
        `Microsoft Graph returned ${response.status} with a body that is not JSON: GET ${relative}`,
        response.status,
        { cause: err },
      );
    }
  }

  /**
   * Downloads a file's content (`/drives/{id}/items/{id}/content`). Graph
   * answers with a redirect to a pre-authenticated URL on the SharePoint
   * host; that URL is fetched without the Graph token, which must not leave
   * for another host. Both steps are retried when throttled. There is no
   * limit on the whole download, only on a pause: it fails when no byte
   * arrives for the request timeout. Returns the number of bytes passed to
   * `onChunk`.
   */
  async download(path: string, options: DownloadOptions): Promise<number> {
    const idle = new IdleTimer(this.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([idle.signal, options.signal])
      : idle.signal;
    const base = {
      path,
      signal: () => signal,
      ...(options.signal && { cancel: options.signal }),
      waiting: () => idle.stop(),
      waited: () => idle.touch(),
    };
    try {
      let response = await this.send({
        ...base,
        url: `${GRAPH_BASE}${path}`,
        authorized: true,
        redirect: "manual",
      });
      if (REDIRECTS.has(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        const target = location ? safeUrl(location) : undefined;
        if (!target) {
          throw new GraphError(
            "redirect",
            `Microsoft Graph redirected the download to a location that is not an https URL: GET ${path}`,
            response.status,
          );
        }
        idle.touch();
        response = await this.send({
          ...base,
          url: target,
          authorized: false,
          redirect: "follow",
        });
      }
      if (!response.ok || !response.body) {
        const text = await this.step(base, () => response.text());
        throw new GraphError(
          "status",
          `Microsoft Graph error (${response.status}) downloading ${path}: ${text}`,
          response.status,
        );
      }

      let total = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          idle.touch();
          // Raced against the signal: a body need not stop when it fires.
          const { done, value } = await this.step(base, () =>
            untilAborted(reader.read(), signal),
          );
          if (done) break;
          total += value.byteLength;
          if (total > options.maxBytes) {
            throw new GraphError(
              "too-large",
              `The file grew past the size limit of ${options.maxBytes} bytes while downloading: ${path}`,
            );
          }
          // The consumer's time is not Graph's pause.
          idle.stop();
          await options.onChunk(value);
        }
      } finally {
        // Releases the connection when the loop stopped early; a no-op after
        // the last chunk.
        await reader.cancel().catch(() => {});
      }
      // What the content response announced, when it did: SharePoint may
      // serve an Office file with library columns written into it, at
      // another length than the item's size.
      const header = response.headers.get("content-length");
      const announced = header === null ? Number.NaN : Number(header);
      const expected =
        Number.isSafeInteger(announced) && announced >= 0
          ? announced
          : options.expectedBytes;
      if (total < expected) {
        throw new GraphError(
          "truncated",
          `The file arrived incomplete: ${total} of ${expected} bytes. Try again.`,
        );
      }
      return total;
    } finally {
      idle.stop();
    }
  }

  /** One exchange, resent while it is throttled and the wait is allowed. */
  private async send(exchange: Exchange): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const headers: Record<string, string> = exchange.authorized
        ? { Authorization: `Bearer ${await this.auth.getToken()}` }
        : {};
      const signal = exchange.signal();
      const response = await this.step(exchange, () =>
        this.fetch(exchange.url, {
          method: "GET",
          headers,
          redirect: exchange.redirect,
          signal,
        }),
      );
      if (!THROTTLED.has(response.status)) return response;
      const waitMs =
        parseRetryAfter(response.headers.get("retry-after")) ??
        backoffMs(attempt);
      await response.body?.cancel();
      if (attempt >= this.maxAttempts || waitMs > this.maxRetryWaitMs) {
        throw new GraphError(
          "throttled",
          `Microsoft Graph is throttling requests (${response.status}); try again in ${Math.ceil(waitMs / 1000)} s`,
          response.status,
        );
      }
      // Only a cancel ends the wait early: no timeout runs while waiting.
      exchange.waiting?.();
      await this.step(exchange, () =>
        this.sleep(waitMs, exchange.cancel ?? NEVER),
      );
      exchange.waited?.();
    }
  }

  /**
   * Runs a step of an exchange, turning its rejections into GraphError: a
   * cancel by the client, a timeout, or a network failure.
   */
  private async step<T>(
    exchange: Pick<Exchange, "path" | "cancel">,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof GraphError) throw err;
      if (exchange.cancel?.aborted) {
        throw new GraphError(
          "cancelled",
          `The request was cancelled: GET ${exchange.path}`,
        );
      }
      if (isTimeout(err)) {
        throw new GraphError(
          "timeout",
          `Microsoft Graph request timed out: GET ${exchange.path}`,
        );
      }
      throw new GraphError(
        "network",
        `Microsoft Graph request failed before a response arrived: GET ${exchange.path} (${describeCause(err)})`,
        undefined,
        { cause: err },
      );
    }
  }
}

/** Aborts with a TimeoutError once `ms` pass without a touch. */
class IdleTimer {
  private controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  readonly signal = this.controller.signal;

  constructor(private ms: number) {
    this.touch();
  }

  touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () =>
        this.controller.abort(
          new DOMException("No data arrived in time", "TimeoutError"),
        ),
      this.ms,
    );
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}

function safeUrl(location: string): string | undefined {
  try {
    const url = new URL(location);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** The promise, or the signal's reason once it aborts, whichever is first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** A wait that ends early, rejecting with the signal's reason, on abort. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
