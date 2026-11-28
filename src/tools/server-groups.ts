import { registerActionTools } from "./actions.js";
import { registerDataReadTools } from "./data-read.js";
import { registerDataWriteTools } from "./data-write.js";
import { registerDocumentsDownloadTools } from "./documents-download.js";
import { registerDocumentsReadTools } from "./documents-read.js";
import { registerFunctionTools } from "./functions.js";
import { registerMetadataReadTools } from "./metadata-read.js";
import type { RegisterTools, ToolGroup } from "./types.js";

/**
 * The groups a remote server may expose. `development` is deliberately absent:
 * nothing reachable from this module imports ./development/, so a bundle built
 * from a server entry point cannot contain schema-changing tools.
 */
export type ServerToolGroup = Exclude<ToolGroup, "development">;

/**
 * The key order is the order of `tools/list` (ADR-0001 §9): a new group goes
 * last, so the tools existing roles see keep their places.
 *
 * A new group is also listed in: `ToolGroup` (./types.ts), `ROLE_GROUPS`
 * (src/server/config.ts), ADR-0001 §4, ADR-0002 §4 when its tools take an
 * entity set, and the README's tool tables. The tests that pin the groups
 * (tests/tool-groups.test.ts, tests/server/config.test.ts,
 * tests/server/app.test.ts) fail until they list it too.
 */
export const SERVER_TOOL_GROUPS: Readonly<
  Record<ServerToolGroup, RegisterTools>
> = {
  "metadata-read": registerMetadataReadTools,
  "data-read": registerDataReadTools,
  "data-write": registerDataWriteTools,
  actions: registerActionTools,
  functions: registerFunctionTools,
  "documents-read": registerDocumentsReadTools,
  "documents-download": registerDocumentsDownloadTools,
};
