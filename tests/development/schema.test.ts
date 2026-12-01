import { describe, expect, it, vi } from "vitest";
import { DataverseApiError, DataverseTimeoutError } from "../../src/errors.js";
import { registerAllTools } from "../../src/tools/all.js";
import { buildAttributeBody } from "../../src/tools/development/schema.js";
import { createMockServer, GUID, notFound, stdio } from "../helpers.js";

describe("buildAttributeBody", () => {
  it("builds String attribute body", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_name",
      type: "String",
      display_name: "Name",
      max_length: 100,
    });
    expect(body["@odata.type"]).toBe(
      "Microsoft.Dynamics.CRM.StringAttributeMetadata",
    );
    expect(body.LogicalName).toBe("contoso_name");
    expect(body.MaxLength).toBe(100);
    expect(body.RequiredLevel).toEqual({ Value: "None" });
  });

  it("builds Integer attribute with min/max", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_count",
      type: "Integer",
      display_name: "Count",
      min_value: 0,
      max_value: 1000,
    });
    expect(body["@odata.type"]).toBe(
      "Microsoft.Dynamics.CRM.IntegerAttributeMetadata",
    );
    expect(body.MinValue).toBe(0);
    expect(body.MaxValue).toBe(1000);
  });

  it("builds Decimal attribute with precision", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_amount",
      type: "Decimal",
      display_name: "Amount",
      precision: 4,
    });
    expect(body["@odata.type"]).toBe(
      "Microsoft.Dynamics.CRM.DecimalAttributeMetadata",
    );
    expect(body.Precision).toBe(4);
  });

  it("sets required level", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_required",
      type: "String",
      display_name: "Required Field",
      required: "ApplicationRequired",
    });
    expect(body.RequiredLevel).toEqual({ Value: "ApplicationRequired" });
  });

  it("includes description when provided", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_desc",
      type: "String",
      display_name: "With Desc",
      description: "A description",
    });
    expect(body.Description).toBeDefined();
    const labels = (body.Description as Record<string, unknown>)
      .LocalizedLabels as Array<{ Label: string }>;
    expect(labels[0]!.Label).toBe("A description");
  });

  it("omits optional fields when not provided", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_simple",
      type: "String",
      display_name: "Simple",
    });
    expect(body.MaxLength).toBeUndefined();
    expect(body.MinValue).toBeUndefined();
    expect(body.MaxValue).toBeUndefined();
    expect(body.Precision).toBeUndefined();
    expect(body.Description).toBeUndefined();
  });

  it("generates SchemaName from logical_name", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_myfield",
      type: "String",
      display_name: "My Field",
    });
    expect(body.SchemaName).toBe("Contoso_myfield");
  });

  it("builds Boolean attribute with default Yes/No options", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_active",
      type: "Boolean",
      display_name: "Active",
    });
    expect(body["@odata.type"]).toBe(
      "Microsoft.Dynamics.CRM.BooleanAttributeMetadata",
    );
    const optionSet = body.OptionSet as Record<string, any>;
    expect(optionSet.TrueOption.Value).toBe(1);
    expect(optionSet.FalseOption.Value).toBe(0);
    expect(optionSet.TrueOption.Label.LocalizedLabels[0].Label).toBe("Yes");
    expect(optionSet.FalseOption.Label.LocalizedLabels[0].Label).toBe("No");
  });

  it("builds Boolean attribute with custom options", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_verified",
      type: "Boolean",
      display_name: "Verified",
      options: [
        { label: "Unverified", value: 0 },
        { label: "Verified", value: 1 },
      ],
    });
    const optionSet = body.OptionSet as Record<string, any>;
    expect(optionSet.TrueOption.Label.LocalizedLabels[0].Label).toBe(
      "Verified",
    );
    expect(optionSet.FalseOption.Label.LocalizedLabels[0].Label).toBe(
      "Unverified",
    );
  });

  it("builds Boolean attribute with reversed option order", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_reversed",
      type: "Boolean",
      display_name: "Reversed",
      options: [
        { label: "Yes", value: 1 },
        { label: "No", value: 0 },
      ],
    });
    const optionSet = body.OptionSet as Record<string, any>;
    expect(optionSet.TrueOption.Value).toBe(1);
    expect(optionSet.TrueOption.Label.LocalizedLabels[0].Label).toBe("Yes");
    expect(optionSet.FalseOption.Value).toBe(0);
    expect(optionSet.FalseOption.Label.LocalizedLabels[0].Label).toBe("No");
  });

  it("builds Picklist attribute with options", () => {
    const body = buildAttributeBody({
      logical_name: "contoso_status",
      type: "Picklist",
      display_name: "Status",
      options: [
        { label: "Active", value: 100000 },
        { label: "Inactive", value: 100001 },
        { label: "Pending", value: 100002 },
      ],
    });
    expect(body["@odata.type"]).toBe(
      "Microsoft.Dynamics.CRM.PicklistAttributeMetadata",
    );
    const optionSet = body.OptionSet as Record<string, any>;
    expect(optionSet.Options).toHaveLength(3);
    expect(optionSet.Options[0].Value).toBe(100000);
    expect(optionSet.Options[0].Label.LocalizedLabels[0].Label).toBe("Active");
  });

  it("throws when Picklist has no options", () => {
    expect(() =>
      buildAttributeBody({
        logical_name: "contoso_status",
        type: "Picklist",
        display_name: "Status",
      }),
    ).toThrow(/Picklist attributes require either a non-empty 'options' array/);
  });

  describe("global OptionSet binding", () => {
    const GUID = "77777777-7777-7777-7777-777777777777";

    it("binds via the GlobalOptionSet navigation property, not an inline OptionSet", () => {
      const body = buildAttributeBody(
        {
          logical_name: "contoso_source",
          type: "Picklist",
          display_name: "Source",
          global_option_set: "contoso_sourceset",
        },
        GUID,
      );
      expect(body["GlobalOptionSet@odata.bind"]).toBe(
        `/GlobalOptionSetDefinitions(${GUID})`,
      );
      // Dataverse rejects an inline OptionSet carrying IsGlobal true with
      // "Only Local option set can be created through the attribute create"
      expect(body.OptionSet).toBeUndefined();
    });

    it("binds by MetadataId, never by the set's name", () => {
      const body = buildAttributeBody(
        {
          logical_name: "contoso_source",
          type: "Picklist",
          display_name: "Source",
          global_option_set: "contoso_sourceset",
        },
        GUID,
      );
      // The name form GlobalOptionSetDefinitions(Name='...') is rejected with
      // HTTP 500 "Guid should contain 32 digits with 4 dashes"
      expect(body["GlobalOptionSet@odata.bind"]).not.toContain("Name=");
    });

    it("still builds a Local OptionSet when only options are given", () => {
      const body = buildAttributeBody({
        logical_name: "contoso_status",
        type: "Picklist",
        display_name: "Status",
        options: [{ label: "Active", value: 1 }],
      });
      expect(body["GlobalOptionSet@odata.bind"]).toBeUndefined();
      expect((body.OptionSet as Record<string, unknown>).IsGlobal).toBe(false);
    });

    it("rejects options and global_option_set together", () => {
      // Sending both makes Dataverse silently drop the binding and create a
      // local copy, so this has to fail here rather than there.
      expect(() =>
        buildAttributeBody(
          {
            logical_name: "contoso_source",
            type: "Picklist",
            display_name: "Source",
            options: [{ label: "Active", value: 1 }],
            global_option_set: "contoso_sourceset",
          },
          GUID,
        ),
      ).toThrow(/mutually exclusive/);
    });

    it("rejects an empty options array alongside global_option_set", () => {
      // `options: []` is still the caller asking for a Local OptionSet. Letting it
      // through would bind silently — "preferring one without saying so", which is
      // what the mutual-exclusion rule exists to prevent.
      expect(() =>
        buildAttributeBody(
          {
            logical_name: "contoso_source",
            type: "Picklist",
            display_name: "Source",
            options: [],
            global_option_set: "contoso_sourceset",
          },
          GUID,
        ),
      ).toThrow(/mutually exclusive/);
    });

    it("rejects global_option_set on a non-Picklist attribute", () => {
      expect(() =>
        buildAttributeBody(
          {
            logical_name: "contoso_name",
            type: "String",
            display_name: "Name",
            global_option_set: "contoso_sourceset",
          },
          GUID,
        ),
      ).toThrow(/applies only to Picklist attributes, got: String/);
    });

    it("refuses a MetadataId for an attribute that names no global set", () => {
      // The reverse of the guard below. buildAttributeBody is exported, so the
      // mismatched pair can arrive from a caller that skipped the resolver.
      expect(() =>
        buildAttributeBody(
          {
            logical_name: "contoso_status",
            type: "Picklist",
            display_name: "Status",
            options: [{ label: "Active", value: 1 }],
          },
          GUID,
        ),
      ).toThrow(/does not name a global_option_set/);
    });

    it("refuses to build a body when the name was not resolved to a MetadataId", () => {
      expect(() =>
        buildAttributeBody({
          logical_name: "contoso_source",
          type: "Picklist",
          display_name: "Source",
          global_option_set: "contoso_sourceset",
        }),
      ).toThrow(/was not resolved to a MetadataId/);
    });
  });

  describe("DateTime Format/Behavior", () => {
    it("builds DateOnly/DateOnly date-like column", () => {
      const body = buildAttributeBody({
        logical_name: "contoso_effectivedate",
        type: "DateTime",
        display_name: "Effective Date",
        date_format: "DateOnly",
        date_behavior: "DateOnly",
      });
      expect(body.Format).toBe("DateOnly");
      expect(body.DateTimeBehavior).toEqual({ Value: "DateOnly" });
    });

    it("builds TimeZoneIndependent datetime without setting Format", () => {
      const body = buildAttributeBody({
        logical_name: "contoso_event",
        type: "DateTime",
        display_name: "Event",
        date_behavior: "TimeZoneIndependent",
      });
      expect(body.Format).toBeUndefined();
      expect(body.DateTimeBehavior).toEqual({ Value: "TimeZoneIndependent" });
    });

    it("omits Format and DateTimeBehavior when not provided (Dataverse defaults apply)", () => {
      const body = buildAttributeBody({
        logical_name: "contoso_ts",
        type: "DateTime",
        display_name: "Timestamp",
      });
      expect(body.Format).toBeUndefined();
      expect(body.DateTimeBehavior).toBeUndefined();
    });

    it("rejects DateOnly format with a non-DateOnly behavior", () => {
      expect(() =>
        buildAttributeBody({
          logical_name: "contoso_bad",
          type: "DateTime",
          display_name: "Bad",
          date_format: "DateOnly",
          date_behavior: "UserLocal",
        }),
      ).toThrow(/DateOnly format requires DateOnly behavior, got: UserLocal/);
    });

    it("rejects date_format on a non-DateTime type", () => {
      expect(() =>
        buildAttributeBody({
          logical_name: "contoso_name",
          type: "String",
          display_name: "Name",
          date_format: "DateOnly",
        }),
      ).toThrow(/apply only to DateTime/);
    });

    it("rejects date_behavior on a non-DateTime type", () => {
      expect(() =>
        buildAttributeBody({
          logical_name: "contoso_count",
          type: "Integer",
          display_name: "Count",
          date_behavior: "UserLocal",
        }),
      ).toThrow(/apply only to DateTime/);
    });
  });
});

describe("add_attribute / create_entity global OptionSet resolution", () => {
  const GUID = "77777777-7777-7777-7777-777777777777";

  const boundAttribute = {
    logical_name: "contoso_origin",
    type: "Picklist" as const,
    display_name: "Source",
    global_option_set: "contoso_originset",
  };

  function clientResolving(metadataId: string | null) {
    return {
      get: vi.fn(async () => {
        if (metadataId === null) {
          throw notFound();
        }
        return { MetadataId: metadataId };
      }),
      post: vi.fn().mockResolvedValue({}),
    } as any;
  }

  it("resolves the set by name, then binds the created column by MetadataId", async () => {
    const server = createMockServer();
    const client = clientResolving(GUID);
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("add_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute: boundAttribute,
    });

    const lookupUrl = client.get.mock.calls[0][0] as string;
    expect(lookupUrl).toContain(
      "/GlobalOptionSetDefinitions(Name='contoso_originset')",
    );
    // Query built the same way as everywhere else in the codebase, so the
    // encoding stays in one place rather than being hand-rolled here
    const lookupQs = new URLSearchParams(
      lookupUrl.slice(lookupUrl.indexOf("?") + 1),
    );
    expect(lookupQs.get("$select")).toBe("MetadataId");

    const [postPath, postBody] = client.post.mock.calls[0];
    expect(postPath).toContain(
      "/EntityDefinitions(LogicalName='contoso_widget')/Attributes",
    );
    expect(postBody["GlobalOptionSet@odata.bind"]).toBe(
      `/GlobalOptionSetDefinitions(${GUID})`,
    );
  });

  it("reports a missing global set by name rather than surfacing the raw 404", async () => {
    const server = createMockServer();
    const client = clientResolving(null);
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("add_attribute")!.handler({
        entity_logical_name: "contoso_widget",
        attribute: boundAttribute,
      }),
    ).rejects.toThrow(/Global OptionSet not found: 'contoso_originset'/);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("rejects a mutually-exclusive pair without spending a lookup", async () => {
    const server = createMockServer();
    const client = clientResolving(GUID);
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("add_attribute")!.handler({
        entity_logical_name: "contoso_widget",
        attribute: { ...boundAttribute, options: [{ label: "A", value: 1 }] },
      }),
    ).rejects.toThrow(/mutually exclusive/);
    expect(client.get).not.toHaveBeenCalled();
  });

  it("create_entity resolves before creating the table, leaving nothing behind", async () => {
    const server = createMockServer();
    const client = clientResolving(null);
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("create_entity")!.handler({
        logical_name: "contoso_draft",
        display_name: "New",
        display_collection_name: "News",
        attributes: [boundAttribute],
      }),
    ).rejects.toThrow(/Global OptionSet not found/);
    // No half-built table: Dataverse has no transaction to roll one back
    expect(client.post).not.toHaveBeenCalled();
  });

  it("create_entity rejects an invalid attribute before creating the table", async () => {
    // Not global-set specific: any client-side validation must fire while there
    // is still no table to orphan. A Picklist with neither options nor a global
    // set is the cheapest way to reach that path.
    const server = createMockServer();
    const client = clientResolving(GUID);
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("create_entity")!.handler({
        logical_name: "contoso_draft",
        display_name: "New",
        display_collection_name: "News",
        attributes: [
          { logical_name: "contoso_pick", type: "Picklist", display_name: "P" },
        ],
      }),
    ).rejects.toThrow(/Picklist attributes require either/);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("looks a repeated global set up once per batch", async () => {
    const server = createMockServer();
    const client = clientResolving(GUID);
    client.post = vi
      .fn()
      .mockResolvedValueOnce({ MetadataId: "entity-id" })
      .mockResolvedValue({});
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("create_entity")!.handler({
      logical_name: "contoso_draft",
      display_name: "New",
      display_collection_name: "News",
      attributes: [
        boundAttribute,
        { ...boundAttribute, logical_name: "contoso_origin2" },
      ],
    });

    expect(client.get).toHaveBeenCalledTimes(1);

    // Entity first, then one POST per attribute, each carrying the resolved
    // binding — the bodies are built before the entity but posted after it.
    const [entityCall, ...attrCalls] = client.post.mock.calls;
    expect(entityCall[0]).toBe("/EntityDefinitions");
    expect(attrCalls).toHaveLength(2);
    for (const [path, body] of attrCalls) {
      expect(path).toContain("/Attributes");
      expect(body["GlobalOptionSet@odata.bind"]).toBe(
        `/GlobalOptionSetDefinitions(${GUID})`,
      );
    }
  });
});

describe("create_entity", () => {
  // Dataverse answers CreateEntity with 204 and an OData-EntityId header,
  // which DataverseClient.post returns as @odata.entityId
  const TABLE_CREATED = {
    "@odata.entityId": `https://org.crm.dynamics.com/api/data/v9.2/EntityDefinitions(${GUID})`,
  };

  function clientCreatingEntity() {
    return {
      get: vi.fn(),
      post: vi.fn().mockResolvedValue(TABLE_CREATED),
    } as any;
  }

  // The repro from #109
  const table = {
    logical_name: "contoso_adconversion",
    display_name: "Ad Conversion",
    display_collection_name: "Ad Conversions",
    ownership_type: "OrganizationOwned" as const,
    primary_attribute_name: "contoso_name",
  };

  it("sends HasNotes and HasActivities as false by default", async () => {
    const server = createMockServer();
    const client = clientCreatingEntity();
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("create_entity")!.handler(table);

    const [path, body] = client.post.mock.calls[0];
    expect(path).toBe("/EntityDefinitions");
    expect(body.HasNotes).toBe(false);
    expect(body.HasActivities).toBe(false);
    expect(body.OwnershipType).toBe("OrganizationOwned");
    expect(body.PrimaryNameAttribute).toBe("contoso_name");
  });

  it("sends HasNotes and HasActivities with attributes too, and posts the attributes to the created table", async () => {
    const server = createMockServer();
    const client = clientCreatingEntity();
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("create_entity")!.handler({
      ...table,
      attributes: [
        {
          logical_name: "contoso_clicks",
          type: "Integer",
          display_name: "Clicks",
        },
      ],
    });

    const [entityPath, entityBody] = client.post.mock.calls[0];
    expect(entityPath).toBe("/EntityDefinitions");
    expect(entityBody.HasNotes).toBe(false);
    expect(entityBody.HasActivities).toBe(false);

    const [attrPath, attrBody] = client.post.mock.calls[1];
    expect(attrPath).toBe(`/EntityDefinitions(${GUID})/Attributes`);
    expect(attrBody.LogicalName).toBe("contoso_clicks");
  });

  it("defaults OwnershipType to UserOwned", async () => {
    const server = createMockServer();
    const client = clientCreatingEntity();
    registerAllTools(server, { client, ...stdio() });

    const { ownership_type: _, ...withoutOwnership } = table;
    await server.tools.get("create_entity")!.handler(withoutOwnership);

    const [, body] = client.post.mock.calls[0];
    expect(body.OwnershipType).toBe("UserOwned");
  });

  describe("when a request fails", () => {
    const columns = ["contoso_a", "contoso_b", "contoso_c"].map((name) => ({
      logical_name: name,
      type: "Integer" as const,
      display_name: name,
    }));
    const request = { method: "POST", url: "https://org/api/data/v9.2/x" };
    const WAIT_AND_CHECK =
      "Dataverse keeps working on a request for up to 2 minutes: wait that long, then check with get_entity_metadata.";
    const TABLE_WITH_COLUMNS_CHECK_LATER = `${WAIT_AND_CHECK} If the table exists, add the missing columns with add_attribute and do not call create_entity again for it; if get_entity_metadata answers Entity not found, call create_entity again with the same columns.`;
    const TABLE_CHECK_LATER = `${WAIT_AND_CHECK} If the table exists, do not call create_entity again for it; if get_entity_metadata answers Entity not found, call create_entity again.`;
    const COLUMN_CHECK_LATER = `${WAIT_AND_CHECK} The table exists: add the missing columns with add_attribute and do not call create_entity again for it.`;

    it("says on a table timeout that the outcome is unknown and no column was sent", async () => {
      const server = createMockServer();
      const client = clientCreatingEntity();
      const timeout = new DataverseTimeoutError(30_000, request);
      client.post.mockRejectedValueOnce(timeout);
      registerAllTools(server, { client, ...stdio() });

      const err = await server.tools
        .get("create_entity")!
        .handler({ ...table, attributes: columns })
        .catch((e: unknown) => e as Error);

      expect(err.message).toBe(
        `Dataverse did not answer within 30000 ms while creating table 'contoso_adconversion'. The table may not exist, may exist in part, or may still be in progress. None of the additional columns were sent: contoso_a, contoso_b, contoso_c. ${TABLE_WITH_COLUMNS_CHECK_LATER}`,
      );
      expect(err.cause).toBe(timeout);
      expect(client.post).toHaveBeenCalledTimes(1);
    });

    it("says which columns were created, which failed and which were not sent", async () => {
      const server = createMockServer();
      const client = clientCreatingEntity();
      const refused = new DataverseApiError(
        400,
        request,
        '{"error":{"code":"0x80044363","message":"The schema name is not unique."}}',
      );
      client.post
        .mockResolvedValueOnce(TABLE_CREATED)
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(refused);
      registerAllTools(server, { client, ...stdio() });

      const err = await server.tools
        .get("create_entity")!
        .handler({ ...table, attributes: columns })
        .catch((e: unknown) => e as Error);

      expect(err.message).toBe(
        `Table 'contoso_adconversion' was created. Columns created: contoso_a. Column 'contoso_b' failed: ${refused.message} Not sent: contoso_c. Missing columns can be added with add_attribute.`,
      );
      expect(err.cause).toBe(refused);
      expect(client.post).toHaveBeenCalledTimes(3);
    });

    it("says on a column timeout that the column may exist", async () => {
      const server = createMockServer();
      const client = clientCreatingEntity();
      const timeout = new DataverseTimeoutError(30_000, request);
      client.post
        .mockResolvedValueOnce(TABLE_CREATED)
        .mockRejectedValueOnce(timeout);
      registerAllTools(server, { client, ...stdio() });

      const err = await server.tools
        .get("create_entity")!
        .handler({ ...table, attributes: columns.slice(0, 1) })
        .catch((e: unknown) => e as Error);

      expect(err.message).toBe(
        `Table 'contoso_adconversion' was created. No additional columns were created. Dataverse did not answer within 30000 ms while creating column 'contoso_a': it may not exist or may still be in progress. ${COLUMN_CHECK_LATER}`,
      );
      expect(err.cause).toBe(timeout);
    });

    it("leaves out the unsent list when the last column fails", async () => {
      const server = createMockServer();
      const client = clientCreatingEntity();
      const refused = new DataverseApiError(400, request, "{}");
      client.post
        .mockResolvedValueOnce(TABLE_CREATED)
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(refused);
      registerAllTools(server, { client, ...stdio() });

      const err = await server.tools
        .get("create_entity")!
        .handler({ ...table, attributes: columns })
        .catch((e: unknown) => e as Error);

      expect(err.message).toBe(
        `Table 'contoso_adconversion' was created. Columns created: contoso_a, contoso_b. Column 'contoso_c' failed: ${refused.message} Missing columns can be added with add_attribute.`,
      );
    });

    it("mentions no columns on a table timeout when none were asked for", async () => {
      const server = createMockServer();
      const client = clientCreatingEntity();
      client.post.mockRejectedValueOnce(
        new DataverseTimeoutError(30_000, request),
      );
      registerAllTools(server, { client, ...stdio() });

      const err = await server.tools
        .get("create_entity")!
        .handler(table)
        .catch((e: unknown) => e as Error);

      expect(err.message).toBe(
        `Dataverse did not answer within 30000 ms while creating table 'contoso_adconversion'. The table may not exist, may exist in part, or may still be in progress. ${TABLE_CHECK_LATER}`,
      );
    });

    it("lists the unsent columns when the table id does not come back", async () => {
      const server = createMockServer();
      const client = clientCreatingEntity();
      client.post.mockResolvedValueOnce({});
      registerAllTools(server, { client, ...stdio() });

      await expect(
        server.tools
          .get("create_entity")!
          .handler({ ...table, attributes: columns }),
      ).rejects.toThrow(
        "Table 'contoso_adconversion' was created, but Dataverse did not return its id, so none of the additional columns were sent: contoso_a, contoso_b, contoso_c. They can be added with add_attribute.",
      );
      expect(client.post).toHaveBeenCalledTimes(1);
    });

    it("passes any other failure of the table request through unchanged", async () => {
      const server = createMockServer();
      const client = clientCreatingEntity();
      const refused = new DataverseApiError(400, request, "{}");
      client.post.mockRejectedValueOnce(refused);
      registerAllTools(server, { client, ...stdio() });

      await expect(
        server.tools.get("create_entity")!.handler(table),
      ).rejects.toBe(refused);
    });
  });

  it("passes has_notes and has_activities through", async () => {
    const server = createMockServer();
    const client = clientCreatingEntity();
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("create_entity")!.handler({
      ...table,
      has_notes: true,
      has_activities: true,
    });

    const [, body] = client.post.mock.calls[0];
    expect(body.HasNotes).toBe(true);
    expect(body.HasActivities).toBe(true);
  });
});

describe("update_attribute", () => {
  const existingAttribute = {
    "@odata.context":
      "https://org/api/data/v9.2/$metadata#EntityDefinitions(...)/Attributes/$entity",
    "@odata.etag": 'W/"12345"',
    "@odata.type": "#Microsoft.Dynamics.CRM.StringAttributeMetadata",
    MetadataId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    LogicalName: "contoso_closedon",
    SchemaName: "Contoso_closedon",
    EntityLogicalName: "contoso_widget",
    MaxLength: 200,
    RequiredLevel: { Value: "ApplicationRequired" },
    IsCustomAttribute: true,
    DisplayName: {
      LocalizedLabels: [{ Label: "Old Name", LanguageCode: 1033 }],
    },
  };

  function mockClient(current = existingAttribute) {
    return {
      get: vi.fn().mockResolvedValue(current),
      request: vi.fn().mockResolvedValue({}),
    } as any;
  }

  it("GETs with the concrete type cast and PUTs the base path with If-Match: *", async () => {
    const server = createMockServer();
    const client = mockClient();
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_closedon",
      type: "String",
      display_name: "Settled At",
    });

    const basePath =
      "/EntityDefinitions(LogicalName='contoso_widget')/Attributes(LogicalName='contoso_closedon')";
    // GET must target the concrete derived-type cast — without it, type-specific
    // fields (MaxLength, Format, …) are missing from the response and would be
    // dropped from the PUT body, breaking the merge.
    expect(client.get).toHaveBeenCalledWith(
      `${basePath}/Microsoft.Dynamics.CRM.StringAttributeMetadata`,
    );

    expect(client.request).toHaveBeenCalledTimes(1);
    const [putPath, opts] = client.request.mock.calls[0];
    expect(putPath).toBe(basePath);
    expect(opts.method).toBe("PUT");
    // Dataverse metadata API does not expose ETags, so optimistic concurrency
    // via If-Match: <etag> isn't possible. Use "*" (matches Microsoft's own
    // docs example).
    expect(opts.headers["If-Match"]).toBe("*");
    expect(result.content[0].text).toContain("updated successfully");
  });

  it("uses the correct cast for each attribute type", async () => {
    for (const [userType, odataType] of [
      ["Integer", "Microsoft.Dynamics.CRM.IntegerAttributeMetadata"],
      ["Decimal", "Microsoft.Dynamics.CRM.DecimalAttributeMetadata"],
      ["Money", "Microsoft.Dynamics.CRM.MoneyAttributeMetadata"],
      ["DateTime", "Microsoft.Dynamics.CRM.DateTimeAttributeMetadata"],
      ["Boolean", "Microsoft.Dynamics.CRM.BooleanAttributeMetadata"],
      ["Picklist", "Microsoft.Dynamics.CRM.PicklistAttributeMetadata"],
    ] as const) {
      const server = createMockServer();
      const client = mockClient();
      registerAllTools(server, { client, ...stdio() });

      await server.tools.get("update_attribute")!.handler({
        entity_logical_name: "contoso_widget",
        attribute_logical_name: "contoso_column",
        type: userType,
        display_name: "X",
      });

      const getPath = client.get.mock.calls[0][0] as string;
      // Literal suffix check — RegExp would treat the dots in the odataType
      // as wildcards and pass on false positives.
      expect(getPath.endsWith(`/${odataType}`)).toBe(true);
    }
  });

  it("strips @odata.etag/@odata.context but keeps everything else from GET (merge preserves untouched fields)", async () => {
    const server = createMockServer();
    const client = mockClient();
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_closedon",
      type: "String",
      display_name: "Settled At",
    });

    const [, opts] = client.request.mock.calls[0];
    // discriminator reset to the plain @odata.type form expected by PUT
    expect(opts.body["@odata.type"]).toBe(
      "Microsoft.Dynamics.CRM.StringAttributeMetadata",
    );
    // control metadata stripped
    expect(opts.body["@odata.etag"]).toBeUndefined();
    expect(opts.body["@odata.context"]).toBeUndefined();
    // untouched fields preserved from GET
    expect(opts.body.MetadataId).toBe("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    expect(opts.body.MaxLength).toBe(200);
    expect(opts.body.RequiredLevel).toEqual({ Value: "ApplicationRequired" });
    expect(opts.body.IsCustomAttribute).toBe(true);
    expect(opts.body.SchemaName).toBe("Contoso_closedon");
    // user-supplied field overrides
    expect(opts.body.DisplayName.LocalizedLabels[0].Label).toBe("Settled At");
  });

  it("user-supplied fields override values from GET", async () => {
    const server = createMockServer();
    const client = mockClient();
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_closedon",
      type: "String",
      required: "None",
      max_length: 500,
    });

    const [, opts] = client.request.mock.calls[0];
    expect(opts.body.RequiredLevel).toEqual({ Value: "None" }); // was ApplicationRequired
    expect(opts.body.MaxLength).toBe(500); // was 200
  });

  it("sends MSCRM.MergeLabels header when merge_labels=true", async () => {
    const server = createMockServer();
    const client = mockClient();
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_closedon",
      type: "String",
      display_name: "Localized",
      merge_labels: true,
    });

    const [, opts] = client.request.mock.calls[0];
    expect(opts.headers["MSCRM.MergeLabels"]).toBe("true");
    expect(opts.headers["If-Match"]).toBe("*");
  });

  it("does not send MSCRM.MergeLabels header by default", async () => {
    const server = createMockServer();
    const client = mockClient();
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_closedon",
      type: "String",
      display_name: "Replaced",
    });

    const [, opts] = client.request.mock.calls[0];
    expect(opts.headers["MSCRM.MergeLabels"]).toBeUndefined();
  });

  it("returns isError when no mutable fields are provided (no-op guard); no HTTP calls made", async () => {
    const server = createMockServer();
    const client = mockClient();
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_column",
      type: "String",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("at least one of");
    expect(client.get).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
  });

  it("preserves type-specific fields from the cast GET (MaxLength/Format for String)", async () => {
    const server = createMockServer();
    // Simulates what a cast GET to .../StringAttributeMetadata returns:
    // base fields + String-specific MaxLength and Format.
    const stringAttr = {
      ...existingAttribute,
      LogicalName: "contoso_mail",
      SchemaName: "Contoso_mail",
      "@odata.type": "#Microsoft.Dynamics.CRM.StringAttributeMetadata",
      MaxLength: 500,
      Format: "Email",
      FormatName: { Value: "Email" },
    };
    const client = mockClient(stringAttr as any);
    registerAllTools(server, { client, ...stdio() });

    // User only changes display_name — MaxLength/Format MUST survive.
    await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_mail",
      type: "String",
      display_name: "Email",
    });

    const [, opts] = client.request.mock.calls[0];
    expect(opts.body.MaxLength).toBe(500);
    expect(opts.body.Format).toBe("Email");
    expect(opts.body.FormatName).toEqual({ Value: "Email" });
    // user-supplied override still wins
    expect(opts.body.DisplayName.LocalizedLabels[0].Label).toBe("Email");
  });

  it("forwards numeric bounds and precision via merge", async () => {
    const server = createMockServer();
    const client = mockClient({
      ...existingAttribute,
      // Identity fields must match the URL the handler is called with,
      // otherwise the test would pass even if the implementation PUT a body
      // whose identity didn't match (which would be a real bug).
      LogicalName: "contoso_total",
      SchemaName: "Contoso_total",
      "@odata.type": "#Microsoft.Dynamics.CRM.DecimalAttributeMetadata",
      Precision: 2,
      MinValue: -1000,
      MaxValue: 1000,
    } as any);
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_total",
      type: "Decimal",
      min_value: 0,
      max_value: 9999,
      precision: 4,
    });

    const [, opts] = client.request.mock.calls[0];
    expect(opts.body["@odata.type"]).toBe(
      "Microsoft.Dynamics.CRM.DecimalAttributeMetadata",
    );
    expect(opts.body.LogicalName).toBe("contoso_total");
    expect(opts.body.SchemaName).toBe("Contoso_total");
    expect(opts.body.MinValue).toBe(0);
    expect(opts.body.MaxValue).toBe(9999);
    expect(opts.body.Precision).toBe(4);
  });

  it("merges date_format and date_behavior into PUT body (DateTime)", async () => {
    const server = createMockServer();
    const client = mockClient({
      ...existingAttribute,
      LogicalName: "contoso_startdate",
      SchemaName: "Contoso_startdate",
      "@odata.type": "#Microsoft.Dynamics.CRM.DateTimeAttributeMetadata",
      Format: "DateAndTime",
      DateTimeBehavior: { Value: "UserLocal" },
    } as any);
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("update_attribute")!.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_startdate",
      type: "DateTime",
      date_format: "DateOnly",
      date_behavior: "DateOnly",
    });

    const [, opts] = client.request.mock.calls[0];
    expect(opts.body.Format).toBe("DateOnly");
    expect(opts.body.DateTimeBehavior).toEqual({ Value: "DateOnly" });
  });

  it("rejects date_format on non-DateTime type without calling HTTP", async () => {
    const server = createMockServer();
    const client = mockClient();
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("update_attribute")!.handler({
        entity_logical_name: "contoso_widget",
        attribute_logical_name: "contoso_column",
        type: "String",
        date_format: "DateOnly",
      }),
    ).rejects.toThrow(/apply only to DateTime/);
    expect(client.get).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
  });

  it("rejects DateOnly format with mismatched behavior on update_attribute", async () => {
    const server = createMockServer();
    const client = mockClient();
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("update_attribute")!.handler({
        entity_logical_name: "contoso_widget",
        attribute_logical_name: "contoso_column",
        type: "DateTime",
        date_format: "DateOnly",
        date_behavior: "UserLocal",
      }),
    ).rejects.toThrow(/DateOnly format requires DateOnly behavior/);
    expect(client.get).not.toHaveBeenCalled();
  });
});

describe("delete_attribute", () => {
  it("returns an error when allowDelete is false", async () => {
    const server = createMockServer();
    const client = { delete: vi.fn() } as any;
    registerAllTools(server, { client, ...stdio(false) });

    const tool = server.tools.get("delete_attribute")!;
    expect(tool.description).toContain("disabled");
    expect(tool.description).toContain("DATAVERSE_ALLOW_DELETE=true");

    const result = await tool.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_column",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("DATAVERSE_ALLOW_DELETE");
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("calls client.delete when allowDelete is true", async () => {
    const server = createMockServer();
    const client = { delete: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio(true) });

    const tool = server.tools.get("delete_attribute")!;
    expect(tool.description).not.toContain("currently disabled");
    // The enabled variant must carry the destructive warning; assert on the
    // warning, not on one exact phrasing of it.
    expect(tool.description).toContain("DESTROYS");

    const result = await tool.handler({
      entity_logical_name: "contoso_widget",
      attribute_logical_name: "contoso_column",
    });
    expect(client.delete).toHaveBeenCalledWith(
      "/EntityDefinitions(LogicalName='contoso_widget')/Attributes(LogicalName='contoso_column')",
    );
    expect(result.content[0].text).toContain("permanently lost");
  });

  // A quote cannot reach the path: the names are checked before anything.
  it("refuses entity/attribute names with a single quote before any request", async () => {
    const server = createMockServer();
    const client = { delete: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio(true) });

    await expect(
      server.tools.get("delete_attribute")!.handler({
        entity_logical_name: "weird'name",
        attribute_logical_name: "odd'col",
      }),
    ).rejects.toMatchObject({ check: "logical-name" });
    expect(client.delete).not.toHaveBeenCalled();
  });
});

describe("get_attribute_dependencies", () => {
  const ATTR_META = "88888888-8888-8888-8888-888888888888";
  const FORM_A = "11111111-1111-1111-1111-111111111111";
  const FORM_B = "22222222-2222-2222-2222-222222222222";
  const VIEW_A = "33333333-3333-3333-3333-333333333333";
  const UNKNOWN_OBJ = "44444444-4444-4444-4444-444444444444";

  function makeClient(
    overrides: {
      attrResponse?: Record<string, unknown>;
      deps?: Array<{
        dependentcomponenttype: number;
        dependentcomponentobjectid: string;
      }>;
      formNames?: Map<string, string>;
      viewNames?: Map<string, string>;
    } = {},
  ) {
    const {
      attrResponse = { MetadataId: ATTR_META },
      deps = [
        { dependentcomponenttype: 60, dependentcomponentobjectid: FORM_A },
        { dependentcomponenttype: 60, dependentcomponentobjectid: FORM_B },
        { dependentcomponenttype: 26, dependentcomponentobjectid: VIEW_A },
      ],
      formNames = new Map([
        [FORM_A, "Information"],
        [FORM_B, "Quick Create"],
      ]),
      viewNames = new Map([[VIEW_A, "Active ACH Transactions"]]),
    } = overrides;
    return {
      get: vi.fn().mockImplementation((path: string) => {
        if (
          path.includes("/EntityDefinitions(") &&
          path.includes("/Attributes(")
        ) {
          return Promise.resolve(attrResponse);
        }
        if (path.startsWith("/RetrieveDependenciesForDelete")) {
          return Promise.resolve({ value: deps });
        }
        if (path.startsWith("/systemforms")) {
          const value = Array.from(formNames.entries()).map(([id, name]) => ({
            formid: id,
            name,
          }));
          return Promise.resolve({ value });
        }
        if (path.startsWith("/savedqueries")) {
          const value = Array.from(viewNames.entries()).map(([id, name]) => ({
            savedqueryid: id,
            name,
          }));
          return Promise.resolve({ value });
        }
        throw new Error(`unexpected GET ${path}`);
      }),
    } as any;
  }

  it("returns a flat array with resolved names, mapped component-type names, and the right RetrieveDependenciesForDelete call", async () => {
    const server = createMockServer();
    const client = makeClient();
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_attribute_dependencies")!
      .handler({
        entity_logical_name: "contoso_payment",
        attribute_logical_name: "contoso_closedon",
      });

    const paths = client.get.mock.calls.map(([p]: [string]) => p);
    expect(paths).toContain(
      `/RetrieveDependenciesForDelete(ComponentType=2,ObjectId=${ATTR_META})`,
    );

    const payload = JSON.parse(result.content[0].text);
    expect(payload).toEqual([
      {
        component_type: 60,
        component_type_name: "SystemForm",
        object_id: FORM_A,
        name: "Information",
      },
      {
        component_type: 60,
        component_type_name: "SystemForm",
        object_id: FORM_B,
        name: "Quick Create",
      },
      {
        component_type: 26,
        component_type_name: "SavedQuery",
        object_id: VIEW_A,
        name: "Active ACH Transactions",
      },
    ]);
  });

  it("batches name resolution per component type (one HTTP call per type, not per dep)", async () => {
    const server = createMockServer();
    const client = makeClient();
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("get_attribute_dependencies")!.handler({
      entity_logical_name: "e",
      attribute_logical_name: "a",
    });

    const paths = client.get.mock.calls.map(([p]: [string]) => p);
    const formCalls = paths.filter((p: string) => p.startsWith("/systemforms"));
    const viewCalls = paths.filter((p: string) =>
      p.startsWith("/savedqueries"),
    );
    // 2 forms in one batch, 1 view in one batch — 2 HTTP calls total, not 3.
    expect(formCalls).toHaveLength(1);
    expect(viewCalls).toHaveLength(1);
  });

  it("falls back to ComponentType_<N> and null name for unknown component types", async () => {
    const server = createMockServer();
    const client = makeClient({
      deps: [
        {
          dependentcomponenttype: 9999,
          dependentcomponentobjectid: UNKNOWN_OBJ,
        },
      ],
    });
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_attribute_dependencies")!
      .handler({
        entity_logical_name: "e",
        attribute_logical_name: "a",
      });

    const payload = JSON.parse(result.content[0].text);
    expect(payload).toEqual([
      {
        component_type: 9999,
        component_type_name: "ComponentType_9999",
        object_id: UNKNOWN_OBJ,
        name: null,
      },
    ]);
  });

  it("returns empty array when the attribute has no dependencies", async () => {
    const server = createMockServer();
    const client = makeClient({ deps: [] });
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_attribute_dependencies")!
      .handler({
        entity_logical_name: "e",
        attribute_logical_name: "a",
      });

    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });

  it("maps a 404 from the metadata GET to a friendly 'Attribute not found' error", async () => {
    const server = createMockServer();
    // DataverseClient throws a DataverseApiError with status 404 on a missing
    // entity/attribute logical name — that's what reaches the tool in
    // production, not a 200 with an empty body.
    const client = {
      get: vi
        .fn()
        .mockRejectedValue(
          notFound(
            '{"error":{"code":"0x80060888","message":"Resource not found"}}',
          ),
        ),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("get_attribute_dependencies")!.handler({
        entity_logical_name: "contoso_widget",
        attribute_logical_name: "missing_attr",
      }),
    ).rejects.toThrow(/Attribute not found: contoso_widget\.missing_attr/);
  });

  it("rethrows non-404 client errors verbatim (e.g. 500)", async () => {
    const server = createMockServer();
    const client = {
      get: vi
        .fn()
        .mockRejectedValue(new Error("Dataverse API error (500): boom")),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    await expect(
      server.tools.get("get_attribute_dependencies")!.handler({
        entity_logical_name: "e",
        attribute_logical_name: "a",
      }),
    ).rejects.toThrow(/Dataverse API error \(500\): boom/);
  });

  it("escapes single quotes in logical names (OData injection)", async () => {
    const server = createMockServer();
    const client = makeClient({ deps: [] });
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("get_attribute_dependencies")!.handler({
      entity_logical_name: "weird'entity",
      attribute_logical_name: "odd'col",
    });

    const paths = client.get.mock.calls.map(([p]: [string]) => p);
    expect(paths).toContain(
      "/EntityDefinitions(LogicalName='weird''entity')/Attributes(LogicalName='odd''col')?$select=MetadataId",
    );
  });

  it("preserves dep order from RetrieveDependenciesForDelete and resolves names per ID, even with duplicates across types", async () => {
    const server = createMockServer();
    const client = makeClient({
      deps: [
        { dependentcomponenttype: 26, dependentcomponentobjectid: VIEW_A },
        { dependentcomponenttype: 60, dependentcomponentobjectid: FORM_A },
        { dependentcomponenttype: 60, dependentcomponentobjectid: FORM_B },
      ],
    });
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools
      .get("get_attribute_dependencies")!
      .handler({
        entity_logical_name: "e",
        attribute_logical_name: "a",
      });

    const payload = JSON.parse(result.content[0].text);
    // Output preserves the original dep order, even though resolution was batched per type.
    expect(
      payload.map((d: { component_type: number }) => d.component_type),
    ).toEqual([26, 60, 60]);
    expect(payload.map((d: { name: string | null }) => d.name)).toEqual([
      "Active ACH Transactions",
      "Information",
      "Quick Create",
    ]);
  });
});

describe("add_entity_key", () => {
  it("POSTs an EntityKeyMetadata body with capitalized SchemaName and KeyAttributes", async () => {
    const server = createMockServer();
    const client = {
      request: vi.fn().mockResolvedValue({ MetadataId: "abc" }),
    } as any;
    registerAllTools(server, { client, ...stdio() });

    const result = await server.tools.get("add_entity_key")!.handler({
      entity_logical_name: "contoso_record",
      logical_name: "contoso_contactproviderkey",
      display_name: "Contact + Provider",
      key_attributes: ["contoso_contactid", "contoso_provider"],
    });

    expect(client.request).toHaveBeenCalledTimes(1);
    const [path, opts] = client.request.mock.calls[0];
    expect(path).toBe("/EntityDefinitions(LogicalName='contoso_record')/Keys");
    expect(opts.method).toBe("POST");
    expect(opts.body["@odata.type"]).toBe(
      "Microsoft.Dynamics.CRM.EntityKeyMetadata",
    );
    expect(opts.body.LogicalName).toBe("contoso_contactproviderkey");
    // SchemaName uses Dataverse's standard capitalization rule used throughout the codebase
    // (first letter upper, rest as-is) — matches what buildAttributeBody produces.
    expect(opts.body.SchemaName).toBe("Contoso_contactproviderkey");
    expect(opts.body.KeyAttributes).toEqual([
      "contoso_contactid",
      "contoso_provider",
    ]);
    expect(opts.body.DisplayName.LocalizedLabels[0].Label).toBe(
      "Contact + Provider",
    );
    expect(opts.headers).toEqual({});
    expect(result.content[0].text).toContain("abc");
  });

  it("sends MSCRM.SolutionUniqueName header when solution_unique_name is provided", async () => {
    const server = createMockServer();
    const client = { request: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("add_entity_key")!.handler({
      entity_logical_name: "contoso_record",
      logical_name: "contoso_k",
      display_name: "K",
      key_attributes: ["a"],
      solution_unique_name: "MySolution",
    });

    const [, opts] = client.request.mock.calls[0];
    expect(opts.headers["MSCRM.SolutionUniqueName"]).toBe("MySolution");
  });

  it("escapes single quotes in entity name (OData injection)", async () => {
    const server = createMockServer();
    const client = { request: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio() });

    await server.tools.get("add_entity_key")!.handler({
      entity_logical_name: "weird'name",
      logical_name: "contoso_k",
      display_name: "K",
      key_attributes: ["a"],
    });
    const [path] = client.request.mock.calls[0];
    expect(path).toBe("/EntityDefinitions(LogicalName='weird''name')/Keys");
  });
});

describe("delete_entity_key", () => {
  it("returns an error when allowDelete is false", async () => {
    const server = createMockServer();
    const client = { delete: vi.fn() } as any;
    registerAllTools(server, { client, ...stdio(false) });

    const tool = server.tools.get("delete_entity_key")!;
    expect(tool.description).toContain("disabled");
    expect(tool.description).toContain("DATAVERSE_ALLOW_DELETE=true");

    const result = await tool.handler({
      entity_logical_name: "contoso_record",
      key_logical_name: "contoso_k",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("DATAVERSE_ALLOW_DELETE");
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("calls client.delete when allowDelete is true", async () => {
    const server = createMockServer();
    const client = { delete: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio(true) });

    const tool = server.tools.get("delete_entity_key")!;
    expect(tool.description).not.toContain("currently disabled");

    const result = await tool.handler({
      entity_logical_name: "contoso_record",
      key_logical_name: "contoso_k",
    });
    expect(client.delete).toHaveBeenCalledWith(
      "/EntityDefinitions(LogicalName='contoso_record')/Keys(LogicalName='contoso_k')",
    );
    expect(result.content[0].text).toContain("deleted");
  });

  // A quote cannot reach the path: the names are checked before anything.
  it("refuses entity/key names with a single quote before any request", async () => {
    const server = createMockServer();
    const client = { delete: vi.fn().mockResolvedValue({}) } as any;
    registerAllTools(server, { client, ...stdio(true) });

    await expect(
      server.tools.get("delete_entity_key")!.handler({
        entity_logical_name: "weird'name",
        key_logical_name: "odd'key",
      }),
    ).rejects.toMatchObject({ check: "logical-name" });
    expect(client.delete).not.toHaveBeenCalled();
  });
});
