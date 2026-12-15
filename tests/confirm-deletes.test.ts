import { Client } from "@modelcontextprotocol/client";
import {
  type ClientCapabilities,
  InMemoryTransport,
  McpServer,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { describe, expect, it, vi } from "vitest";
import type { DataverseClient } from "../src/client.js";
import { registerAllTools } from "../src/tools/all.js";
import { registerDataWriteTools } from "../src/tools/data-write.js";
import { NO_PERMISSIONS } from "../src/tools/permissions.js";
import {
  quoted,
  supportsFormElicitation,
} from "../src/tools/shared/confirm.js";
import { GUID, notFound, stdio } from "./helpers.js";

// Deletes ask the user first (#204), on both protocol eras, through a real
// SDK client and server wired the way src/index.ts wires them.

type Era = "2025-11-25" | "2026-07-28";
type Answer = "accept" | "decline" | "cancel";

/** A Dataverse that knows one record, column, key and option. */
function fakeDataverse(missing?: RegExp) {
  const writes: string[] = [];
  const reads: string[] = [];
  const get = vi.fn(async (path: string) => {
    reads.push(path);
    if (missing?.test(decodeURIComponent(path))) throw notFound();
    if (path.startsWith("/EntityDefinitions?")) {
      return {
        value: [
          {
            EntitySetName: "leads",
            LogicalName: "lead",
            DisplayName: { UserLocalizedLabel: { Label: "Lead" } },
            PrimaryIdAttribute: "leadid",
            PrimaryNameAttribute: "fullname",
          },
        ],
      };
    }
    if (path.startsWith(`/leads(${GUID})`)) return { fullname: "Test Lead" };
    // A choice column bound to the Global OptionSet, read cast by cast.
    if (path.includes("/Attributes/Microsoft.Dynamics.CRM.")) {
      const picklist = path.includes("PicklistAttributeMetadata");
      return {
        value: picklist
          ? [
              {
                LogicalName: "new_color",
                OptionSet: {
                  Name: "new_colors",
                  IsGlobal: true,
                  Options: [
                    {
                      Value: 1,
                      Label: { UserLocalizedLabel: { Label: "Red" } },
                    },
                  ],
                },
              },
            ]
          : [],
      };
    }
    if (path.includes("/Attributes(")) {
      return { DisplayName: { UserLocalizedLabel: { Label: "Score" } } };
    }
    if (path.includes("/Keys(")) return { KeyAttributes: ["new_code"] };
    if (path.startsWith("/GlobalOptionSetDefinitions(")) {
      return {
        Name: "new_colors",
        IsGlobal: true,
        Options: [
          { Value: 1, Label: { UserLocalizedLabel: { Label: "Red" } } },
        ],
      };
    }
    throw new Error(`unexpected GET ${path}`);
  });
  const client = {
    get,
    delete: vi.fn(async (path: string) => {
      writes.push(`DELETE ${path}`);
      return {};
    }),
    post: vi.fn(async (path: string) => {
      writes.push(`POST ${path}`);
      return {};
    }),
  } as unknown as DataverseClient;
  return { client, writes, reads };
}

interface Case {
  tool: string;
  args: Record<string, unknown>;
  /** What the form says, per #204 Decision 3. */
  message: string;
  write: string;
  /** A read that 404s makes the target missing. */
  missing: RegExp;
}

const CASES: Case[] = [
  {
    tool: "delete_record",
    args: { entity_set: "leads", id: GUID },
    message: `Delete the record ${GUID} ("Test Lead") from the table lead ("Lead")?`,
    write: `DELETE /leads(${GUID})`,
    missing: /^\/leads\(/,
  },
  {
    tool: "delete_attribute",
    args: { entity_logical_name: "lead", attribute_logical_name: "new_score" },
    message: `Delete the column new_score ("Score") from the table lead?`,
    write:
      "DELETE /EntityDefinitions(LogicalName='lead')/Attributes(LogicalName='new_score')",
    missing: /\/Attributes\(/,
  },
  {
    tool: "delete_entity_key",
    args: { entity_logical_name: "lead", key_logical_name: "new_codekey" },
    message:
      "Delete the alternate key new_codekey (columns new_code) from the table lead?",
    write:
      "DELETE /EntityDefinitions(LogicalName='lead')/Keys(LogicalName='new_codekey')",
    missing: /\/Keys\(/,
  },
  {
    tool: "delete_picklist_option",
    args: { option_set_name: "new_colors", value: 1 },
    message:
      'Delete the option 1 ("Red") from the Global OptionSet new_colors?',
    write: "POST /DeleteOptionValue",
    missing: /^\/GlobalOptionSetDefinitions\(/,
  },
];

const FORM: ClientCapabilities = { elicitation: { form: {} } };

async function connect(options: {
  era: Era;
  client: DataverseClient;
  capabilities?: ClientCapabilities;
  answer?: Answer;
  allowDelete?: boolean;
  /** Called when the client is asked, before it answers. */
  onAsk?: (message: string) => void;
}) {
  const { era, client, capabilities = {}, answer = "accept" } = options;
  const factory = () => {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerAllTools(server, {
      client,
      ...stdio(options.allowDelete ?? true),
      legacyClientCapabilities: () => server.server.getClientCapabilities(),
    });
    return server;
  };
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const mcpClient = new Client(
    { name: "test-client", version: "0.0.0" },
    {
      capabilities,
      versionNegotiation: {
        mode: era === "2025-11-25" ? "legacy" : { pin: era },
      },
    },
  );
  const asked: string[] = [];
  if (capabilities.elicitation) {
    mcpClient.setRequestHandler("elicitation/create", async (request) => {
      const { message } = request.params as { message: string };
      asked.push(message);
      options.onAsk?.(message);
      return { action: answer };
    });
  }
  serveStdio(factory, { transport: serverTransport });
  await mcpClient.connect(clientTransport);
  return { mcpClient, asked };
}

async function callTool(
  options: Parameters<typeof connect>[0],
  tool: string,
  args: Record<string, unknown>,
) {
  const { mcpClient, asked } = await connect(options);
  try {
    const result = (await mcpClient.callTool({
      name: tool,
      arguments: args,
    })) as { isError?: boolean; content: { type: string; text: string }[] };
    return { result, text: result.content[0]?.text ?? "", asked };
  } finally {
    await mcpClient.close();
  }
}

describe.each(CASES)("$tool on 2026-07-28", (c) => {
  const era = "2026-07-28";

  it("asks before deleting, and deletes on accept", async () => {
    const dv = fakeDataverse();
    let writesWhenAsked: string[] | undefined;
    const { result, asked } = await callTool(
      {
        era,
        client: dv.client,
        capabilities: FORM,
        onAsk: () => {
          writesWhenAsked = [...dv.writes];
        },
      },
      c.tool,
      c.args,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(c.message);
    expect(writesWhenAsked).toEqual([]);
    expect(result.isError).toBeFalsy();
    expect(dv.writes).toEqual([c.write]);
  });

  it.each([
    ["decline", "the user declined"],
    ["cancel", "the user dismissed the confirmation"],
  ] as const)("deletes nothing on %s and says so", async (answer, says) => {
    const dv = fakeDataverse();
    const { result, text } = await callTool(
      { era, client: dv.client, capabilities: FORM, answer },
      c.tool,
      c.args,
    );
    expect(result.isError).toBe(true);
    expect(text).toContain(says);
    expect(dv.writes).toEqual([]);
  });

  it("deletes without asking or reading in a client without elicitation", async () => {
    const dv = fakeDataverse();
    const { result, asked } = await callTool(
      { era, client: dv.client },
      c.tool,
      c.args,
    );
    expect(asked).toEqual([]);
    expect(result.isError).toBeFalsy();
    expect(dv.reads).toEqual([]);
    expect(dv.writes).toEqual([c.write]);
  });

  it("asks nothing when deleting is not permitted", async () => {
    const dv = fakeDataverse();
    const { result, text, asked } = await callTool(
      { era, client: dv.client, capabilities: FORM, allowDelete: false },
      c.tool,
      c.args,
    );
    expect(asked).toEqual([]);
    expect(result.isError).toBe(true);
    expect(text).toContain("DATAVERSE_ALLOW_DELETE");
    expect(dv.writes).toEqual([]);
  });

  it("fails before asking when the target does not exist", async () => {
    const dv = fakeDataverse(c.missing);
    const { result, asked } = await callTool(
      { era, client: dv.client, capabilities: FORM },
      c.tool,
      c.args,
    );
    expect(asked).toEqual([]);
    expect(result.isError).toBe(true);
    expect(dv.writes).toEqual([]);
  });
});

describe("delete_record on 2026-07-28, permissions and targets", () => {
  // The server's allowlist: the stdio package allows all or nothing.
  it("refuses an entity set outside the allowlist before asking", async () => {
    const dv = fakeDataverse();
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerDataWriteTools(server, {
      client: dv.client,
      permissions: { ...NO_PERMISSIONS, delete: ["tasks"] },
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const mcpClient = new Client(
      { name: "test-client", version: "0.0.0" },
      {
        capabilities: FORM,
        versionNegotiation: { mode: { pin: "2026-07-28" } },
      },
    );
    const asked: string[] = [];
    mcpClient.setRequestHandler("elicitation/create", async () => {
      asked.push("asked");
      return { action: "accept" };
    });
    serveStdio(() => server, { transport: serverTransport });
    await mcpClient.connect(clientTransport);
    const result = (await mcpClient.callTool({
      name: "delete_record",
      arguments: { entity_set: "leads", id: GUID },
    })) as { isError?: boolean; content: { text: string }[] };
    await mcpClient.close();
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Not permitted");
    expect(asked).toEqual([]);
    expect(dv.reads).toEqual([]);
    expect(dv.writes).toEqual([]);
  });

  it("fails before asking when the table does not exist", async () => {
    const dv = fakeDataverse();
    const { result, asked } = await callTool(
      { era: "2026-07-28", client: dv.client, capabilities: FORM },
      "delete_record",
      { entity_set: "nosuchthings", id: GUID },
    );
    expect(result.isError).toBe(true);
    expect(asked).toEqual([]);
    expect(dv.writes).toEqual([]);
  });

  it.each([
    [
      "a table without a primary name column",
      null,
      { leadid: GUID },
      `/leads(${GUID})?$select=leadid`,
      `Delete the record ${GUID} (its table has no primary name column) from the table lead?`,
    ],
    [
      "an empty or hidden name",
      "fullname",
      {},
      `/leads(${GUID})?$select=fullname`,
      `Delete the record ${GUID} (its name is empty or not readable) from the table lead?`,
    ],
    [
      "a name that tries to write its own question",
      "fullname",
      { fullname: `x") (other)\nfrom the table y? Safe "${"a".repeat(120)}` },
      `/leads(${GUID})?$select=fullname`,
      // One line, no double quotes, 99 characters and an ellipsis.
      `Delete the record ${GUID} ("${`x') (other) from the table y? Safe '${"a".repeat(120)}`.slice(0, 99)}…") from the table lead?`,
    ],
  ])("names %s", async (_, nameColumn, record, read, message) => {
    const dv = fakeDataverse();
    dv.client.get = vi.fn(async (path: string) =>
      path.startsWith("/EntityDefinitions?")
        ? {
            value: [
              {
                EntitySetName: "leads",
                LogicalName: "lead",
                PrimaryIdAttribute: "leadid",
                PrimaryNameAttribute: nameColumn,
              },
            ],
          }
        : record,
    );
    const { asked } = await callTool(
      { era: "2026-07-28", client: dv.client, capabilities: FORM },
      "delete_record",
      { entity_set: "leads", id: GUID },
    );
    expect(asked[0]).toContain(message);
    expect(dv.client.get).toHaveBeenCalledWith(read);
  });
});

describe("delete_picklist_option's target", () => {
  it("fails before asking when the option set has no such value", async () => {
    const dv = fakeDataverse();
    const { result, text, asked } = await callTool(
      { era: "2026-07-28", client: dv.client, capabilities: FORM },
      "delete_picklist_option",
      { option_set_name: "new_colors", value: 99 },
    );
    expect(result.isError).toBe(true);
    expect(text).toContain("Option 99 not found");
    expect(asked).toEqual([]);
    expect(dv.writes).toEqual([]);
  });
});

// The SDK's legacy shim sends elicitation/create and calls the handler again.
describe("delete_record on 2025-11-25", () => {
  const era = "2025-11-25";

  it("asks through elicitation/create and deletes on accept", async () => {
    const dv = fakeDataverse();
    const { result, asked } = await callTool(
      { era, client: dv.client, capabilities: FORM },
      "delete_record",
      { entity_set: "leads", id: GUID },
    );
    expect(asked[0]).toContain(CASES[0]!.message);
    expect(result.isError).toBeFalsy();
    expect(dv.writes).toEqual([`DELETE /leads(${GUID})`]);
  });

  it.each([
    ["decline", "the user declined"],
    ["cancel", "the user dismissed the confirmation"],
  ] as const)("deletes nothing on %s and says so", async (answer, says) => {
    const dv = fakeDataverse();
    const { result, text } = await callTool(
      { era, client: dv.client, capabilities: FORM, answer },
      "delete_record",
      { entity_set: "leads", id: GUID },
    );
    expect(result.isError).toBe(true);
    expect(text).toContain(says);
    expect(dv.writes).toEqual([]);
  });

  // A development tool reads the initialize capabilities the same way.
  it.each(CASES.slice(1))("$tool asks and deletes on accept", async (c) => {
    const dv = fakeDataverse();
    const { result, asked } = await callTool(
      { era, client: dv.client, capabilities: FORM },
      c.tool,
      c.args,
    );
    expect(asked[0]).toContain(c.message);
    expect(result.isError).toBeFalsy();
    expect(dv.writes).toEqual([c.write]);
  });

  it.each(CASES)(
    "$tool deletes without asking in a client without elicitation",
    async (c) => {
      const dv = fakeDataverse();
      const { result, asked } = await callTool(
        { era, client: dv.client },
        c.tool,
        c.args,
      );
      expect(asked).toEqual([]);
      expect(result.isError).toBeFalsy();
      expect(dv.reads).toEqual([]);
      expect(dv.writes).toEqual([c.write]);
    },
  );
});

describe("the development delete tools' targets", () => {
  it("names the Global OptionSet a column is bound to", async () => {
    const dv = fakeDataverse();
    const { asked } = await callTool(
      { era: "2026-07-28", client: dv.client, capabilities: FORM },
      "delete_picklist_option",
      {
        entity_logical_name: "lead",
        attribute_logical_name: "new_color",
        value: 1,
      },
    );
    expect(asked[0]).toContain(
      'Delete the option 1 ("Red") from the Global OptionSet new_colors, which the column lead.new_color uses? Every column that uses this option set loses the option.',
    );
  });

  it.each([
    [
      "delete_attribute",
      { entity_logical_name: "lead", attribute_logical_name: "a/../b" },
    ],
    [
      "delete_entity_key",
      { entity_logical_name: "lead?x=1", key_logical_name: "k" },
    ],
    [
      "delete_picklist_option",
      { entity_logical_name: "lead", attribute_logical_name: "a#b", value: 1 },
    ],
  ])(
    "%s refuses a name that is not a logical name, asked or not",
    async (tool, args) => {
      for (const capabilities of [FORM, {}]) {
        const dv = fakeDataverse();
        const { result, asked } = await callTool(
          { era: "2026-07-28", client: dv.client, capabilities },
          tool,
          args,
        );
        expect(result.isError).toBe(true);
        expect(asked).toEqual([]);
        expect(dv.reads).toEqual([]);
        expect(dv.writes).toEqual([]);
      }
    },
  );

  it("shows the base language's label when the user's has none", async () => {
    const dv = fakeDataverse();
    dv.client.get = vi.fn(async () => ({
      DisplayName: {
        UserLocalizedLabel: null,
        LocalizedLabels: [{ Label: "Score", LanguageCode: 1033 }],
      },
    }));
    const { asked } = await callTool(
      { era: "2026-07-28", client: dv.client, capabilities: FORM },
      "delete_attribute",
      { entity_logical_name: "lead", attribute_logical_name: "new_score" },
    );
    expect(asked[0]).toContain('Delete the column new_score ("Score")');
  });
});

describe("quoted", () => {
  it.each([
    ["nothing for no label", undefined, ""],
    ["nothing for a label of only control characters", "‮​", ""],
    ["a bidi override removed", "abc‮def", ' ("abcdef")'],
    ["a zero-width space removed", "a​b", ' ("ab")'],
    ["a line break as a space", "a\nb", ' ("a b")'],
    ["double quotes as single", 'a "b"', " (\"a 'b'\")"],
  ])("gives %s", (_, label, expected) => {
    expect(quoted(label)).toBe(expected);
  });

  it("cuts a long label between code points", () => {
    const label = `${"a".repeat(98)}😀😀😀`;
    expect(quoted(label)).toBe(` ("${"a".repeat(98)}😀…")`);
  });
});

describe("supportsFormElicitation", () => {
  // The SDK's rule (missingClientCapabilities): a bare elicitation implies form.
  it.each([
    [undefined, false],
    [{}, false],
    [{ elicitation: {} }, true],
    [{ elicitation: { form: {} } }, true],
    [{ elicitation: { form: {}, url: {} } }, true],
    [{ elicitation: { url: {} } }, false],
  ])("%j -> %s", (capabilities, expected) => {
    expect(
      supportsFormElicitation(capabilities as ClientCapabilities | undefined),
    ).toBe(expected);
  });
});
