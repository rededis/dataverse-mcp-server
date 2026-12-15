import type { McpServer } from "@modelcontextprotocol/server";
import type { DataverseClient } from "../client.js";
import type { PageSizeSettings } from "../config.js";
import type { DocumentsDeps } from "./documents-download.js";
import type { Permissions } from "./permissions.js";
import type { LegacyClientCapabilities } from "./shared/confirm.js";
import type { EntitySetCatalog } from "./shared/paths.js";

/**
 * Tools grouped by purpose (ADR-0001 §4). The names are the vocabulary of role
 * configuration, so they are part of the contract, not just labels.
 */
export type ToolGroup =
  | "metadata-read"
  | "data-read"
  | "data-write"
  | "actions"
  | "functions"
  | "documents-read"
  | "documents-download"
  | "development";

export interface ToolDeps {
  client: DataverseClient;
  /** Default for list_entities' prefix filter (DATAVERSE_ENTITY_PREFIX). */
  entityPrefix?: string;
  /** Default for list_entities' solution filter (DATAVERSE_SOLUTION_NAME). */
  solutionName?: string;
  /**
   * query_records' page sizes (DATAVERSE_DEFAULT_PAGE_SIZE,
   * DATAVERSE_MAX_PAGE_SIZE). Absent means the stdio package's.
   */
  pageSize?: PageSizeSettings;
  /**
   * The HMAC key of query_records' cursors: DATAVERSE_CURSOR_KEY on the
   * server, a random one per process on stdio.
   */
  cursorKey?: string;
  /**
   * What the data-write, actions and functions tools may do. Absent means
   * nothing: a tool whose list is empty is not registered.
   */
  permissions?: Permissions;
  /**
   * stdio: when deleting is not permitted, register stubs that tell the user
   * how to enable it (DATAVERSE_ALLOW_DELETE) instead of leaving the tools out.
   */
  deleteStubs?: boolean;
  /**
   * stdio: the client's capabilities from a 2025-era `initialize`, so a
   * delete can tell whether it may ask for confirmation (#204). The server
   * serves only the 2026-07-28 era, whose requests carry their own.
   */
  legacyClientCapabilities?: LegacyClientCapabilities;
  /**
   * The server: refuse entity sets that do not exist, so a data tool cannot
   * reach an unbound function or action by its name.
   */
  entitySets?: EntitySetCatalog;
  /**
   * Graph and how a file is delivered, for download_record_document. Absent
   * means the tool is not registered.
   */
  documents?: DocumentsDeps;
}

/**
 * What a tool group needs of the server: only registerTool. The HTTP server
 * passes a wrapper that writes the audit line of each call (#78).
 */
export type ToolRegistrar = Pick<McpServer, "registerTool">;

export type RegisterTools = (server: ToolRegistrar, deps: ToolDeps) => void;
