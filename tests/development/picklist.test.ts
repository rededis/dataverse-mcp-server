import { describe, expect, it, vi } from "vitest";
import { registerAllTools } from "../../src/tools/all.js";
import { createMockServer, stdio } from "../helpers.js";

/**
 * A client whose choice column holds a Local OptionSet, or is bound to the
 * Global OptionSet new_colors: Dataverse takes the column's names only for a
 * Local set (#225).
 */
function columnClient(global: boolean, post = vi.fn().mockResolvedValue({})) {
  const optionSet = {
    Name: global ? "new_colors" : "contoso_widget_contoso_stage",
    IsGlobal: global,
    Options: [{ Value: 1, Label: { UserLocalizedLabel: { Label: "Red" } } }],
  };
  const get = vi.fn(async (path: string) => ({
    value: path.includes("PicklistAttributeMetadata")
      ? [{ LogicalName: "contoso_stage", OptionSet: optionSet }]
      : [],
  }));
  return { get, post } as any;
}

describe("add_picklist_option", () => {
  it("posts InsertOptionValue with EntityLogicalName/AttributeLogicalName for Local", async () => {
    const server = createMockServer();
    const client = columnClient(
      false,
      vi.fn().mockResolvedValue({ NewOptionValue: 909890007 }),
    );
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("add_picklist_option")!.handler({
      entity_logical_name: "contoso_payment",
      attribute_logical_name: "contoso_paymentstatus",
      value: 909890007,
      label: "Queued",
    });

    expect(client.post).toHaveBeenCalledTimes(1);
    const [path, body] = client.post.mock.calls[0];
    expect(path).toBe("/InsertOptionValue");
    expect(body.EntityLogicalName).toBe("contoso_payment");
    expect(body.AttributeLogicalName).toBe("contoso_paymentstatus");
    expect(body.OptionSetName).toBeUndefined();
    expect(body.Value).toBe(909890007);
    expect(body.Label.LocalizedLabels[0].Label).toBe("Queued");
    expect(body.Label.LocalizedLabels[0].LanguageCode).toBe(1033);
    expect(result.content[0].text).toContain("909890007");
  });

  it("posts InsertOptionValue with OptionSetName for Global", async () => {
    const server = createMockServer();
    const client = { post: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("add_picklist_option")!.handler({
      option_set_name: "MyGlobalSet",
      label: "Active",
    });

    const [, body] = client.post.mock.calls[0];
    expect(body.OptionSetName).toBe("MyGlobalSet");
    expect(body.EntityLogicalName).toBeUndefined();
    expect(body.AttributeLogicalName).toBeUndefined();
  });

  it("omits Value when not provided (Dataverse assigns next free)", async () => {
    const server = createMockServer();
    const client = {
      post: vi.fn().mockResolvedValue({ NewOptionValue: 100000042 }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("add_picklist_option")!.handler({
      option_set_name: "MyGlobalSet",
      label: "Auto",
    });

    const [, body] = client.post.mock.calls[0];
    expect(body.Value).toBeUndefined();
  });

  it("includes Description and SolutionUniqueName when provided", async () => {
    const server = createMockServer();
    const client = { post: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("add_picklist_option")!.handler({
      option_set_name: "MyGlobalSet",
      label: "Important",
      description: "High priority items",
      solution_unique_name: "ContosoSolution",
      language_code: 1049,
    });

    const [, body] = client.post.mock.calls[0];
    expect(body.Label.LocalizedLabels[0].LanguageCode).toBe(1049);
    expect(body.Description.LocalizedLabels[0].Label).toBe(
      "High priority items",
    );
    expect(body.Description.LocalizedLabels[0].LanguageCode).toBe(1049);
    expect(body.SolutionUniqueName).toBe("ContosoSolution");
  });
});

describe("update_picklist_option", () => {
  it("posts UpdateOptionValue with Value, Label and MergeLabels=false by default", async () => {
    const server = createMockServer();
    const client = columnClient(false);
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("update_picklist_option")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_stage",
      value: 100000000,
      label: "Renamed",
    });

    const [path, body] = client.post.mock.calls[0];
    expect(path).toBe("/UpdateOptionValue");
    expect(body.Value).toBe(100000000);
    expect(body.Label.LocalizedLabels[0].Label).toBe("Renamed");
    expect(body.EntityLogicalName).toBe("contoso_widget");
    // MergeLabels is required by Dataverse — default false = replace localized labels
    expect(body.MergeLabels).toBe(false);
    expect(result.content[0].text).toContain("100000000");
    expect(result.content[0].text).toContain("updated successfully");
  });

  it("forwards merge_labels=true to MergeLabels", async () => {
    const server = createMockServer();
    const client = { post: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("update_picklist_option")!.handler({
      option_set_name: "MyGlobalSet",
      value: 1,
      label: "Updated",
      merge_labels: true,
    });

    const [, body] = client.post.mock.calls[0];
    expect(body.MergeLabels).toBe(true);
  });
});

describe("delete_picklist_option", () => {
  it("posts DeleteOptionValue with Value and location when allowDelete is true", async () => {
    const server = createMockServer();
    const client = { post: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio(true) });

    const result = await server.tools.get("delete_picklist_option")!.handler({
      option_set_name: "MyGlobalSet",
      value: 909890009,
    });

    const [path, body] = client.post.mock.calls[0];
    expect(path).toBe("/DeleteOptionValue");
    expect(body.Value).toBe(909890009);
    expect(body.OptionSetName).toBe("MyGlobalSet");
    expect(result.content[0].text).toContain("909890009");
    expect(result.content[0].text).toContain("deleted successfully");
  });

  it("description warns about orphan values when allowDelete is true", async () => {
    const server = createMockServer();
    registerAllTools(server, {
      client: { post: vi.fn() } as any,
      ...stdio(true),
    });
    const tool = server.tools.get("delete_picklist_option")!;
    expect(tool.description).toMatch(/orphan/i);
  });

  it("returns isError when allowDelete is false (default)", async () => {
    const server = createMockServer();
    const client = { post: vi.fn() } as any;
    registerAllTools(server, { client, ...stdio() });

    const tool = server.tools.get("delete_picklist_option")!;
    expect(tool.description).toContain("disabled");
    expect(tool.description).toContain("DATAVERSE_ALLOW_DELETE=true");

    const result = await tool.handler({
      option_set_name: "MyGlobalSet",
      value: 909890009,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("DATAVERSE_ALLOW_DELETE");
    expect(client.post).not.toHaveBeenCalled();
  });
});

// Dataverse answers the table and column of a column bound to a Global
// OptionSet with 0x80048403 (the set is not Local), checked against a dev
// org: the tools name the set instead (#225).
describe("an option change through a column bound to a Global OptionSet", () => {
  it.each([
    ["add_picklist_option", "/InsertOptionValue", { label: "Blue" }],
    [
      "update_picklist_option",
      "/UpdateOptionValue",
      { value: 1, label: "Crimson" },
    ],
    ["delete_picklist_option", "/DeleteOptionValue", { value: 1 }],
  ] as const)("%s names the Global OptionSet", async (tool, action, args) => {
    const server = createMockServer();
    const client = columnClient(true);
    registerAllTools(server, { client, ...stdio(true) });

    const result = await server.tools.get(tool)!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_stage",
      ...args,
    });

    expect(result.isError).toBeFalsy();
    const [path, body] = client.post.mock.calls[0];
    expect(path).toBe(action);
    expect(body.OptionSetName).toBe("new_colors");
    expect(body.EntityLogicalName).toBeUndefined();
    expect(body.AttributeLogicalName).toBeUndefined();
  });

  // UpdateOptionValue also renames the labels of a Yes/No column, which is
  // not a choice column: it is sent by its names, as before.
  it("sends a column that is not a choice column by its names", async () => {
    const server = createMockServer();
    const client = columnClient(true);
    client.get.mockResolvedValue({ value: [] });
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("update_picklist_option")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_isactive",
      value: 1,
      label: "Active",
    });

    const [, body] = client.post.mock.calls[0];
    expect(body.EntityLogicalName).toBe("contoso_widget");
    expect(body.AttributeLogicalName).toBe("contoso_isactive");
    expect(body.OptionSetName).toBeUndefined();
  });

  it("refuses a Global OptionSet that comes back without its name", async () => {
    const server = createMockServer();
    const client = columnClient(true);
    client.get.mockImplementation(async (path: string) => ({
      value: path.includes("PicklistAttributeMetadata")
        ? [
            {
              LogicalName: "contoso_stage",
              OptionSet: { IsGlobal: true, Options: [] },
            },
          ]
        : [],
    }));
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("add_picklist_option")!.handler({
        entity_logical_name: "contoso_widget",
        attribute_logical_name: "contoso_stage",
        label: "Blue",
      }),
    ).rejects.toThrow(/without its name; pass option_set_name/);
    expect(client.post).not.toHaveBeenCalled();
  });
});
