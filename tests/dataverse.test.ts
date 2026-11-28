import { describe, expect, it } from "vitest";
import { HTTP_PAGE_SIZE, STDIO_PAGE_SIZE } from "../src/config.js";
import { readDataverseSettings } from "../src/dataverse.js";

const REQUIRED = {
  DATAVERSE_TENANT_ID: "tenant",
  DATAVERSE_CLIENT_ID: "client",
  DATAVERSE_CLIENT_SECRET: "secret",
  DATAVERSE_RESOURCE_URL: "https://org.crm.dynamics.com",
};

describe("readDataverseSettings", () => {
  it("reads the connection and the optional settings", () => {
    const result = readDataverseSettings(
      {
        ...REQUIRED,
        DATAVERSE_ENTITY_PREFIX: "new_",
        DATAVERSE_SOLUTION_NAME: "Core",
        DATAVERSE_ALLOW_DELETE: "true",
        DATAVERSE_REQUEST_TIMEOUT_MS: "5000",
        DATAVERSE_MAX_CONCURRENCY: "4",
        DATAVERSE_DEFAULT_PAGE_SIZE: "100",
        DATAVERSE_MAX_PAGE_SIZE: "1000",
      },
      STDIO_PAGE_SIZE,
    );
    expect(result).toEqual({
      missing: [],
      invalid: [],
      settings: {
        tenantId: "tenant",
        clientId: "client",
        clientSecret: "secret",
        resourceUrl: "https://org.crm.dynamics.com",
        entityPrefix: "new_",
        solutionName: "Core",
        allowDelete: true,
        requestTimeoutMs: 5000,
        serviceProtection: { maxConcurrency: 4 },
        pageSize: { default: 100, max: 1000 },
      },
    });
  });

  it("treats empty optional settings as unset", () => {
    const result = readDataverseSettings(
      {
        ...REQUIRED,
        DATAVERSE_ENTITY_PREFIX: "",
        DATAVERSE_ALLOW_DELETE: "yes",
        DATAVERSE_DEFAULT_PAGE_SIZE: "",
      },
      HTTP_PAGE_SIZE,
    );
    expect(result.settings).toMatchObject({
      entityPrefix: undefined,
      allowDelete: false,
      requestTimeoutMs: undefined,
      serviceProtection: {},
      pageSize: HTTP_PAGE_SIZE,
    });
  });

  it("names missing and invalid variables and returns no settings", () => {
    const result = readDataverseSettings(
      {
        DATAVERSE_TENANT_ID: "tenant",
        DATAVERSE_CLIENT_ID: "",
        DATAVERSE_REQUEST_TIMEOUT_MS: "soon",
        DATAVERSE_MAX_ATTEMPTS: "0",
        DATAVERSE_MAX_PAGE_SIZE: "5001",
      },
      STDIO_PAGE_SIZE,
    );
    expect(result.settings).toBeUndefined();
    expect(result.missing).toEqual([
      "DATAVERSE_CLIENT_ID",
      "DATAVERSE_CLIENT_SECRET",
      "DATAVERSE_RESOURCE_URL",
    ]);
    expect(result.invalid).toEqual([
      expect.stringContaining("DATAVERSE_REQUEST_TIMEOUT_MS=soon"),
      expect.stringContaining("DATAVERSE_MAX_ATTEMPTS=0"),
      expect.stringContaining("DATAVERSE_MAX_PAGE_SIZE=5001"),
    ]);
  });

  // Each entry point passes its own page sizes (#193).
  it.each([
    ["stdio", STDIO_PAGE_SIZE, { default: 5000, max: 5000 }],
    ["the HTTP server", HTTP_PAGE_SIZE, { default: 50, max: 200 }],
  ])(
    "applies the page sizes of %s when none is set",
    (_, defaults, expected) => {
      expect(
        readDataverseSettings(REQUIRED, defaults).settings?.pageSize,
      ).toEqual(expected);
    },
  );

  it("takes one page size over the entry point's other", () => {
    expect(
      readDataverseSettings(
        { ...REQUIRED, DATAVERSE_MAX_PAGE_SIZE: "1000" },
        HTTP_PAGE_SIZE,
      ).settings?.pageSize,
    ).toEqual({ default: 50, max: 1000 });
  });

  it.each([
    [
      { DATAVERSE_DEFAULT_PAGE_SIZE: "0" },
      "DATAVERSE_DEFAULT_PAGE_SIZE=0 (expected a whole number from 1 to 5000)",
    ],
    [
      { DATAVERSE_DEFAULT_PAGE_SIZE: "50.5" },
      "DATAVERSE_DEFAULT_PAGE_SIZE=50.5 (expected a whole number from 1 to 5000)",
    ],
    [
      { DATAVERSE_MAX_PAGE_SIZE: "6000" },
      "DATAVERSE_MAX_PAGE_SIZE=6000 (expected a whole number from 1 to 5000)",
    ],
    // Above the HTTP server's own maximum of 200.
    [
      { DATAVERSE_DEFAULT_PAGE_SIZE: "300" },
      "DATAVERSE_DEFAULT_PAGE_SIZE=300 is above the default DATAVERSE_MAX_PAGE_SIZE of 200",
    ],
    // Below the HTTP server's own default of 50.
    [
      { DATAVERSE_MAX_PAGE_SIZE: "20" },
      "the default DATAVERSE_DEFAULT_PAGE_SIZE of 50 is above DATAVERSE_MAX_PAGE_SIZE=20",
    ],
  ])("refuses the page sizes %j", (env, problem) => {
    const result = readDataverseSettings(
      { ...REQUIRED, ...env },
      HTTP_PAGE_SIZE,
    );
    expect(result.settings).toBeUndefined();
    expect(result.invalid).toEqual([problem]);
  });
});
