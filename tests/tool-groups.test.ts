import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { DataverseClient } from "../src/client.js";
import { registerAllTools } from "../src/tools/all.js";
import { registerDevelopmentTools } from "../src/tools/development/index.js";
import { SERVER_TOOL_GROUPS } from "../src/tools/server-groups.js";
import type { RegisterTools } from "../src/tools/types.js";
import { createMockServer, documentsDeps, stdio } from "./helpers.js";

const client = {} as DataverseClient;
// Built once: the schemas test below compares two registrations.
const documents = documentsDeps();

function captureTools(register: RegisterTools, allowDelete = false) {
  const server = createMockServer();
  register(server, { client, ...stdio(allowDelete), documents });
  return server.tools;
}

// ADR-0001 §4. The group names are the vocabulary of role configuration, so
// moving a tool between groups is a contract change, not a refactor.
const EXPECTED_GROUPS = {
  "metadata-read": [
    "list_entities",
    "get_entity_metadata",
    "get_picklist_options",
    "list_entity_keys",
    "get_attribute_metadata",
  ],
  "data-read": ["query_records", "get_record", "aggregate_records"],
  "data-write": ["create_record", "update_record", "delete_record"],
  actions: ["invoke_action"],
  functions: ["invoke_function"],
  "documents-read": ["list_record_documents"],
  "documents-download": ["download_record_document"],
  development: [
    "list_solutions",
    "get_attribute_dependencies",
    "create_entity",
    "add_attribute",
    "update_attribute",
    "delete_attribute",
    "create_relationship",
    "add_entity_key",
    "delete_entity_key",
    "add_picklist_option",
    "update_picklist_option",
    "delete_picklist_option",
  ],
};

describe("tool groups", () => {
  it("the server-safe groups are exactly the non-development groups", () => {
    expect(Object.keys(SERVER_TOOL_GROUPS).sort()).toEqual(
      Object.keys(EXPECTED_GROUPS)
        .filter((g) => g !== "development")
        .sort(),
    );
  });

  for (const [group, register] of Object.entries(SERVER_TOOL_GROUPS)) {
    it(`${group} registers its tools`, () => {
      expect([...captureTools(register).keys()].sort()).toEqual(
        [...EXPECTED_GROUPS[group as keyof typeof EXPECTED_GROUPS]].sort(),
      );
    });
  }

  // An installation without Graph permissions: nothing to register.
  it("documents-download registers nothing without its dependencies", () => {
    const server = createMockServer();
    SERVER_TOOL_GROUPS["documents-download"](server, { client, ...stdio() });
    expect(server.tools.size).toBe(0);
  });

  it("development registers its tools", () => {
    expect([...captureTools(registerDevelopmentTools).keys()].sort()).toEqual(
      [...EXPECTED_GROUPS.development].sort(),
    );
  });

  it("registerAllTools registers every group", () => {
    expect([...captureTools(registerAllTools).keys()].sort()).toEqual(
      Object.values(EXPECTED_GROUPS).flat().sort(),
    );
  });

  // SDK v2 builds a server instance per HTTP request. Input schemas built
  // inside the register functions would be rebuilt every time; module-level
  // schemas are built once and shared.
  // Both modes: the enabled delete tools and their disabled stubs use
  // different schemas.
  for (const allowDelete of [false, true]) {
    it(`input schemas are shared between registrations, not rebuilt (allowDelete: ${allowDelete})`, () => {
      const first = captureTools(registerAllTools, allowDelete);
      const second = captureTools(registerAllTools, allowDelete);
      for (const [name, tool] of first) {
        expect(tool.inputSchema, name).toBeDefined();
        expect(second.get(name)?.inputSchema, name).toBe(tool.inputSchema);
      }
    });
  }
});

// A server entry point may import src/tools/server-groups.ts. Nothing reachable from it
// may import src/tools/development/, or the development tools end up in the
// server bundle (ADR-0001 §1). The only way in is src/index.ts (stdio) →
// src/tools/all.ts → development/. The bundle-level check is
// tests/server/bundle.test.ts.
describe("import boundary", () => {
  const root = resolve(__dirname, "..");

  function localImports(file: string): string[] {
    const source = readFileSync(file, "utf-8");
    const specifiers = [
      // `from "./x.js"`, side-effect `import "./x.js"`, dynamic `import("./x.js")`.
      ...source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*"(\.[^"]+)"/g),
    ].map((m) => m[1]!);
    return specifiers.map((spec) => {
      const ts = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
      if (!existsSync(ts))
        throw new Error(`Unresolved import ${spec} in ${file}`);
      return ts;
    });
  }

  function reachableFrom(entry: string): string[] {
    const seen = new Set<string>();
    const queue = [resolve(root, entry)];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      queue.push(...localImports(file));
    }
    return [...seen].map((f) => relative(root, f));
  }

  it("nothing reachable from src/tools/server-groups.ts imports development/", () => {
    const reached = reachableFrom("src/tools/server-groups.ts");
    expect(reached).toContain("src/tools/metadata-read.ts");
    expect(reached.filter((f) => f.includes("/development/"))).toEqual([]);
  });

  // The server entry point is a root of its own: it also imports modules
  // outside src/tools/, and none of them may bring in the stdio package's
  // setup tool or every group.
  it("the server entry point reaches neither development/ nor the stdio-only modules", () => {
    const reached = reachableFrom("src/server/index.ts");
    expect(reached).toContain("src/tools/server-groups.ts");
    expect(reached).toContain("src/dataverse.ts");
    expect(
      reached.filter(
        (f) =>
          f.includes("/development/") ||
          f === "src/tools/all.ts" ||
          f === "src/setup.ts" ||
          f === "src/index.ts",
      ),
    ).toEqual([]);
    // Packages are invisible to the walk; the bundle check covers them.
    // dotenv is named here because the stdio entry uses it and the server
    // must not read a .env file.
    for (const file of reached) {
      expect(readFileSync(resolve(root, file), "utf-8"), file).not.toMatch(
        // `from`, side-effect `import`, dynamic `import()` and `require()`,
        // subpaths such as dotenv/config included.
        /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']dotenv(?:\/[^"']*)?["']/,
      );
    }
  });

  /** Every .ts file under src/, as an absolute path. */
  function sourceFiles(): string[] {
    return readdirSync(resolve(root, "src"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => resolve(root, "src", f));
  }

  function importersOf(): Map<string, string[]> {
    const files = sourceFiles();
    const importers = new Map<string, string[]>();
    for (const file of files) {
      for (const target of localImports(file)) {
        const key = relative(root, target);
        importers.set(key, [
          ...(importers.get(key) ?? []),
          relative(root, file),
        ]);
      }
    }
    return importers;
  }

  // Guards the entry points themselves, which the reachability check above
  // cannot see: a server entry point importing all.ts or development/ directly
  // fails here.
  it("only src/tools/all.ts imports development/, and only src/index.ts imports all.ts", () => {
    const importers = importersOf();
    const isDevelopment = (f: string) => f.startsWith("src/tools/development/");
    const outsideImporters = new Set(
      [...importers]
        .filter(([target]) => isDevelopment(target))
        .flatMap(([, from]) => from)
        .filter((from) => !isDevelopment(from)),
    );
    expect([...outsideImporters]).toEqual(["src/tools/all.ts"]);
    expect(importers.get("src/tools/all.ts")).toEqual(["src/index.ts"]);
  });

  // The server keeps a file in memory and never writes one (#94): the module
  // that saves documents to disk belongs to the stdio package.
  it("only src/index.ts imports src/document-files.ts", () => {
    expect(importersOf().get("src/document-files.ts")).toEqual([
      "src/index.ts",
    ]);
    expect(reachableFrom("src/server/index.ts")).not.toContain(
      "src/document-files.ts",
    );
  });

  // The other direction (#126): src/server builds on the rest of src/, never
  // the reverse. Biome's noRestrictedImports in biome.json reports it at the
  // import; this test holds the rule if that configuration is overridden, and
  // sees some of what the lint rule does not: require(), import() in a type,
  // and a template literal without substitutions. Neither sees a specifier
  // built at run time, `declare module` or a triple-slash reference.
  // The scan reads the text, not the syntax: a path to src/server after
  // `import` or `from` in a comment or a string fails it too.
  it("nothing in src/ outside src/server imports src/server", () => {
    // "src/server" itself is what a specifier such as "./server" resolves to.
    const isServer = (f: string) =>
      f === "src/server" || f.startsWith("src/server/");
    const serverImports = (files: string[]) =>
      files.flatMap((file) =>
        [
          ...readFileSync(file, "utf-8").matchAll(
            /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`](\.[^"'`]+)["'`]/g,
          ),
        ]
          .map((m) => relative(root, resolve(dirname(file), m[1]!)))
          .filter(isServer)
          .map((target) => `${relative(root, file)} -> ${target}`),
      );
    const inServer = (file: string) => isServer(relative(root, file));

    // The scan does find such imports where they are allowed: without this,
    // a scan that matches nothing would pass for ever.
    expect(serverImports(sourceFiles().filter(inServer))).toContain(
      "src/server/index.ts -> src/server/app.js",
    );
    expect(serverImports(sourceFiles().filter((f) => !inServer(f)))).toEqual(
      [],
    );
  });
});
