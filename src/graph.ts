// Microsoft Graph, read-only, for the files of record documents (#94). The
// app registration that reaches Graph often holds write access to all of
// SharePoint, so this client has no method other than GET: nothing built on
// it can upload, overwrite or delete.

import type { DataverseAuth } from "./auth.js";
import { describeCause, isTimeout } from "./errors.js";

export const GRAPH_RESOURCE = "https://graph.microsoft.com";
const GRAPH_BASE = `${GRAPH_RESOURCE}/v1.0`;

/** How long one file may take to arrive, body included. */
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;

/**
 * Why a Graph request failed. Safe to log: `reason`, `status` and the class
 * name. The message is not: it carries Graph's text and the request path,
 * which holds folder and file names.
 */
export type GraphFailure =
  | "status"
  | "throttled"
  | "timeout"
  | "network"
  | "not-json"
  | "redirect"
  | "too-large";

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
  /** Each metadata request, as DATAVERSE_REQUEST_TIMEOUT_MS bounds Dataverse's. */
  timeoutMs?: number;
  /** One file's download, from the first request to the last byte. */
  downloadTimeoutMs?: number;
  /** Tries per request when Graph throttles (429, 503): DATAVERSE_MAX_ATTEMPTS. */
  maxAttempts?: number;
  /** The longest Retry-After waited for: DATAVERSE_MAX_RETRY_WAIT_MS. */
  maxRetryWaitMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

export interface DownloadOptions {
  /** The download stops, with an error, once more bytes than this arrive. */
  maxBytes: number;
  /** Called with each piece of the body, in order. */
  onChunk(chunk: Uint8Array): void | Promise<void>;
  signal?: AbortSignal;
}

type TokenSource = Pick<DataverseAuth, "getToken">;

const THROTTLED = new Set([429, 503]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export class GraphClient {
  private timeoutMs: number;
  private downloadTimeoutMs: number;
  private maxAttempts: number;
  private maxRetryWaitMs: number;
  private fetch: typeof fetch;

  constructor(
    private auth: TokenSource,
    options: GraphClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.downloadTimeoutMs =
      options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 15_000;
    this.fetch = options.fetch ?? fetch;
  }

  /** GET a Graph path (`/sites/…`) and parse its JSON. */
  async get(path: string, signal?: AbortSignal): Promise<unknown> {
    const response = await this.send(path, signal, this.timeoutMs, "follow");
    const text = await this.read(path, () => response.text());
    if (!response.ok) {
      throw new GraphError(
        "status",
        `Microsoft Graph error (${response.status}): GET ${path}: ${text}`,
        response.status,
      );
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new GraphError(
        "not-json",
        `Microsoft Graph returned ${response.status} with a body that is not JSON: GET ${path}`,
        response.status,
        { cause: err },
      );
    }
  }

  /**
   * Downloads a file's content (`/drives/{id}/items/{id}/content`). Graph
   * answers with a redirect to a pre-authenticated URL on the SharePoint
   * host; that URL is fetched without the Graph token, which must not leave
   * for another host. Returns the number of bytes passed to `onChunk`.
   */
  async download(path: string, options: DownloadOptions): Promise<number> {
    const signal = options.signal
      ? AbortSignal.any([
          AbortSignal.timeout(this.downloadTimeoutMs),
          options.signal,
        ])
      : AbortSignal.timeout(this.downloadTimeoutMs);
    let response = await this.send(path, signal, undefined, "manual");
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
      response = await this.read(path, () =>
        this.fetch(target, { signal, redirect: "follow" }),
      );
    }
    if (!response.ok || !response.body) {
      const text = await this.read(path, () => response.text());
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
        const { done, value } = await this.read(path, () => reader.read());
        if (done) break;
        total += value.byteLength;
        if (total > options.maxBytes) {
          throw new GraphError(
            "too-large",
            `The file grew past the size limit of ${options.maxBytes} bytes while downloading: ${path}`,
          );
        }
        await options.onChunk(value);
      }
    } finally {
      // Releases the connection when the loop stopped early; a no-op after
      // the last chunk.
      await reader.cancel().catch(() => {});
    }
    return total;
  }

  private async send(
    path: string,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    redirect: RequestRedirect,
  ): Promise<Response> {
    if (!path.startsWith("/")) {
      throw new Error(`Graph paths start with '/': ${path}`);
    }
    for (let attempt = 1; ; attempt++) {
      const token = await this.auth.getToken();
      const signals = [
        ...(timeoutMs !== undefined ? [AbortSignal.timeout(timeoutMs)] : []),
        ...(signal ? [signal] : []),
      ];
      const response = await this.read(path, () =>
        this.fetch(`${GRAPH_BASE}${path}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          redirect,
          ...(signals.length > 0 && { signal: AbortSignal.any(signals) }),
        }),
      );
      if (!THROTTLED.has(response.status)) return response;
      const waitMs = retryAfterMs(response.headers.get("retry-after"), attempt);
      await response.body?.cancel();
      if (attempt >= this.maxAttempts || waitMs > this.maxRetryWaitMs) {
        throw new GraphError(
          "throttled",
          `Microsoft Graph is throttling requests (${response.status}); try again in ${Math.ceil(waitMs / 1000)} s`,
          response.status,
        );
      }
      await sleep(waitMs, signal);
    }
  }

  /** Runs a step of the exchange, turning fetch's rejections into GraphError. */
  private async read<T>(path: string, step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (err) {
      if (err instanceof GraphError) throw err;
      if (isTimeout(err)) {
        throw new GraphError(
          "timeout",
          `Microsoft Graph request timed out: GET ${path}`,
        );
      }
      throw new GraphError(
        "network",
        `Microsoft Graph request failed before a response arrived: GET ${path} (${describeCause(err)})`,
        undefined,
        { cause: err },
      );
    }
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

/** Retry-After in seconds, or a doubling wait from 1 s when it is absent. */
function retryAfterMs(header: string | null, attempt: number): number {
  const seconds = header !== null ? Number(header) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return 1000 * 2 ** (attempt - 1);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
