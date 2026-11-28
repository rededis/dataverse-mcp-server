import type { ServiceProtectionSettings } from "./service-protection.js";

/** DATAVERSE_REQUEST_TIMEOUT_MS when unset. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Upper bound for DATAVERSE_REQUEST_TIMEOUT_MS. Dataverse cancels any message
 * operation after 2 minutes, so waiting longer than that buys nothing; it is
 * also far below the 2^31 ms where Node timers overflow to 1 ms.
 */
const MAX_REQUEST_TIMEOUT_MS = 120_000;

/** DATAVERSE_MAX_CONCURRENCY when unset. */
export const DEFAULT_MAX_CONCURRENCY = 8;

/** DATAVERSE_MAX_QUEUE_LENGTH when unset. */
export const DEFAULT_MAX_QUEUE_LENGTH = 100;

/**
 * DATAVERSE_MAX_QUEUE_WAIT_MS when unset. With DEFAULT_MAX_RETRY_WAIT_MS it
 * keeps the waiting added to a request to 25 s, so that one request at the
 * default timeout still ends within the 60 s an MCP TypeScript SDK client
 * waits for an answer.
 */
export const DEFAULT_MAX_QUEUE_WAIT_MS = 10_000;

/** DATAVERSE_MAX_ATTEMPTS when unset: the first try plus two retries. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** DATAVERSE_MAX_RETRY_WAIT_MS when unset; see DEFAULT_MAX_QUEUE_WAIT_MS. */
export const DEFAULT_MAX_RETRY_WAIT_MS = 15_000;

/**
 * Upper bound for each of the two waits a request can spend before it is sent
 * for the last time: in the queue and on throttling. A request carries the
 * token it was built with, and DataverseAuth hands out tokens with at least 5
 * minutes left. With the defaults that holds even if every 429 took the whole
 * request timeout to arrive (10 s + 15 s + 2 × 30 s), and a 429 can take
 * that long: live ones came back after 28 to 75 s (#88). At the top of every
 * range the bound does not hold: a resent request may carry an expired token,
 * and the call then fails with a 401.
 */
const MAX_WAIT_MS = 120_000;

type NumberSetting =
  | { ok: true; value: number | undefined }
  | { ok: false; problem: string };

export type RequestTimeoutSetting = NumberSetting;

/**
 * An optional whole number from an environment variable. A value that is set
 * and wrong is reported rather than replaced by the default, so a typo cannot
 * quietly change how the server behaves.
 */
export function readWholeNumber(
  name: string,
  raw: string | undefined,
  range: { min: number; max: number; unit?: string },
): NumberSetting {
  if (!raw) return { ok: true, value: undefined };
  // Plain digits only: Number() alone would accept " 100", "1e3" and "0x10".
  if (/^(0|[1-9]\d*)$/.test(raw)) {
    const value = Number(raw);
    if (value >= range.min && value <= range.max) return { ok: true, value };
  }
  const unit = range.unit ? ` of ${range.unit}` : "";
  return {
    ok: false,
    problem: `${name}=${raw} (expected a whole number${unit} from ${range.min} to ${range.max})`,
  };
}

/** DATAVERSE_REQUEST_TIMEOUT_MS, read as readWholeNumber describes. */
export function readRequestTimeoutMs(
  raw: string | undefined,
): RequestTimeoutSetting {
  return readWholeNumber("DATAVERSE_REQUEST_TIMEOUT_MS", raw, {
    min: 1,
    max: MAX_REQUEST_TIMEOUT_MS,
    unit: "milliseconds",
  });
}

// The upper bounds are sanity limits, not Dataverse's: they stop a typo from
// meaning "unlimited".
const SERVICE_PROTECTION_VARIABLES = [
  // Twice the highest degree of parallelism Dataverse has been seen to
  // recommend (x-ms-dop-hint: 48).
  ["maxConcurrency", "DATAVERSE_MAX_CONCURRENCY", { min: 1, max: 100 }],
  // 0 turns queueing off: a request that finds no free slot is turned away.
  ["maxQueueLength", "DATAVERSE_MAX_QUEUE_LENGTH", { min: 0, max: 10_000 }],
  [
    "maxQueueWaitMs",
    "DATAVERSE_MAX_QUEUE_WAIT_MS",
    { min: 1, max: MAX_WAIT_MS, unit: "milliseconds" },
  ],
  // 1 turns retries off. 10 is what Microsoft's ServiceClient defaults to,
  // the highest first-party value.
  ["maxAttempts", "DATAVERSE_MAX_ATTEMPTS", { min: 1, max: 10 }],
  // 0 means never wait: the first 429 fails the call.
  [
    "maxRetryWaitMs",
    "DATAVERSE_MAX_RETRY_WAIT_MS",
    { min: 0, max: MAX_WAIT_MS, unit: "milliseconds" },
  ],
] as const;

/**
 * How many records one `query_records` call returns (#193): the page size
 * sent when the call names neither `top` nor `page_size`, and the largest
 * `top` or `page_size` a call may name. Dataverse ignores a page size above
 * 5000.
 */
export interface PageSizeSettings {
  default: number;
  max: number;
}

/** The stdio package's page sizes: Dataverse's own default and maximum. */
export const STDIO_PAGE_SIZE: PageSizeSettings = { default: 5000, max: 5000 };

/**
 * The HTTP server's page sizes: a 5000-row page was about 2 MB, against a
 * tool-result limit of about 150k characters on the client side (#47).
 */
export const HTTP_PAGE_SIZE: PageSizeSettings = { default: 50, max: 200 };

const PAGE_SIZE_RANGE = { min: 1, max: 5000 };

/**
 * DATAVERSE_DEFAULT_PAGE_SIZE and DATAVERSE_MAX_PAGE_SIZE over the entry
 * point's defaults. A default above the maximum is a problem too, whichever
 * of the two was set: every call that names neither `top` nor `page_size`
 * would ask for more than any call may.
 */
export function readPageSizeSettings(
  env: Record<string, string | undefined>,
  defaults: PageSizeSettings,
): { settings: PageSizeSettings; problems: string[] } {
  const problems: string[] = [];
  const read = (name: string, fallback: number) => {
    const result = readWholeNumber(name, env[name], PAGE_SIZE_RANGE);
    if (!result.ok) problems.push(result.problem);
    return result.ok ? (result.value ?? fallback) : fallback;
  };
  const settings = {
    default: read("DATAVERSE_DEFAULT_PAGE_SIZE", defaults.default),
    max: read("DATAVERSE_MAX_PAGE_SIZE", defaults.max),
  };
  if (problems.length === 0 && settings.default > settings.max) {
    // Name the value that was not set as the default it is, so the message
    // does not quote a variable the operator never wrote.
    const named = (name: string, value: number) =>
      env[name] ? `${name}=${value}` : `the default ${name} of ${value}`;
    problems.push(
      `${named("DATAVERSE_DEFAULT_PAGE_SIZE", settings.default)} is above ${named("DATAVERSE_MAX_PAGE_SIZE", settings.max)}`,
    );
  }
  return { settings, problems };
}

/**
 * The limits of #74 from the environment: the usable values, and a line for
 * each value that is set and wrong.
 */
export function readServiceProtectionSettings(
  env: Record<string, string | undefined>,
): { settings: ServiceProtectionSettings; problems: string[] } {
  const settings: ServiceProtectionSettings = {};
  const problems: string[] = [];
  for (const [key, name, range] of SERVICE_PROTECTION_VARIABLES) {
    const result = readWholeNumber(name, env[name], range);
    if (!result.ok) problems.push(result.problem);
    else if (result.value !== undefined) settings[key] = result.value;
  }
  return { settings, problems };
}
