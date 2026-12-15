import {
  type CallToolResult,
  type InputRequiredResult,
  isInputRequiredResult,
  McpServer,
  type McpServerFactory,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { DataverseClient } from "../client.js";
import { HTTP_PAGE_SIZE } from "../config.js";
import type { GraphClient } from "../graph.js";
import {
  SERVER_TOOL_GROUPS,
  type ServerToolGroup,
} from "../tools/server-groups.js";
import { EntitySetCatalog } from "../tools/shared/paths.js";
import type { ToolDeps, ToolRegistrar } from "../tools/types.js";
import {
  type AuditLog,
  CallMetrics,
  callFields,
  fingerprint,
  outcomeOf,
  requestFactsOf,
  resultFields,
} from "./audit.js";
import {
  DocumentBudgetError,
  DocumentReadBudget,
  documentRequestOf,
  linkDelivery,
  readDocumentResource,
  registerDocumentResource,
} from "./documents.js";
import { callerOf } from "./tokens.js";

export interface ServerFactoryDeps
  extends Pick<ToolDeps, "entityPrefix" | "solutionName" | "pageSize"> {
  /** The application user's client, shared by every request. */
  client: DataverseClient;
  version: string;
  audit: AuditLog;
  /** DATAVERSE_CURSOR_KEY. */
  cursorKey: string;
  /**
   * Graph, the size limit and the budget of reads at once, when a role has
   * the documents-download group.
   */
  documents?: {
    graph: GraphClient;
    maxBytes: number;
    maxBytesInFlight: number;
  };
}

// A tool name as MCP allows it; anything else in the body is fingerprinted.
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

// The SDK calls a tool's handler with (args, ctx), or with (ctx) alone when
// the tool declares no input schema.
type ToolHandler = (
  ...params: unknown[]
) =>
  | CallToolResult
  | InputRequiredResult
  | Promise<CallToolResult | InputRequiredResult>;

/**
 * Builds the MCP server for one HTTP request, with the tools the caller's role
 * allows (ADR-0001 §8, §9). `createMcpHandler` calls it per request, for
 * `subscriptions/listen` and unknown methods too, so the Dataverse client is
 * built once by the caller, and a token that acts as a user gets a view of
 * it, sharing its token cache and throttling state.
 *
 * A request carries one JSON-RPC message (batches are refused), so what is
 * built here serves at most one tool call: its metrics need no other key.
 * Each tool is registered through a wrapper that writes the call's audit
 * line; the tools themselves know nothing of it.
 *
 * Groups are taken in `SERVER_TOOL_GROUPS` order, not the role's, which fixes
 * the order of `tools/list`. The list varies by caller, which the SDK's
 * default cache hint (`cacheScope: "private"`) allows for.
 */
export function createServerFactory(deps: ServerFactoryDeps): McpServerFactory {
  const { client, version, entityPrefix, solutionName, audit, documents } =
    deps;
  const pageSize = deps.pageSize ?? HTTP_PAGE_SIZE;
  // One budget for the process: every request's reads draw on it.
  const budget =
    documents && new DocumentReadBudget(documents.maxBytesInFlight);
  // The entity sets found so far, for the life of the process, per Dataverse
  // user: one set per actAs object id, and one for the application user,
  // shared by the tokens without actAs. A name one user found does not pass
  // for another, who may not read that table's metadata (ADR-0002 §4). The
  // actAs ids come from the config, so the sets are as many as its users.
  const knownToApplication = new Set<string>();
  const knownToUser = new Map<string, Set<string>>();
  const knownTo = (objectId: string | undefined): Set<string> => {
    if (objectId === undefined) return knownToApplication;
    // The config takes the GUID in either case; the user is the same.
    const user = objectId.toLowerCase();
    let known = knownToUser.get(user);
    if (!known) {
      known = new Set();
      knownToUser.set(user, known);
    }
    return known;
  };
  const groups = Object.keys(SERVER_TOOL_GROUPS) as ServerToolGroup[];

  return (ctx) => {
    const caller = callerOf(ctx.authInfo);
    const facts = requestFactsOf(ctx.authInfo);
    const metrics = new CallMetrics();
    const actingAs = caller.actAs
      ? { name: caller.name, objectId: caller.actAs }
      : undefined;
    // A client as the user the call goes as: with actAs, that user.
    const asCaller = (view: DataverseClient) =>
      actingAs ? view.onBehalfOf(actingAs) : view;
    // The call's own lookups, counted as requests but not as records: as the
    // call's user for the entity-set catalog (asCaller), and as the
    // application user for the document check that only refuses
    // (LocateDeps).
    const lookups = client.observed(metrics.lookups);
    const toolDeps: ToolDeps = {
      client: asCaller(client.observed(metrics.data)),
      entityPrefix,
      solutionName,
      pageSize,
      cursorKey: deps.cursorKey,
      permissions: caller.role.permissions,
      // Looked up as the user the call goes as, like the rest of the call:
      // with actAs, every request goes as that user, and one who may not
      // read the table's metadata is refused here already.
      entitySets: new EntitySetCatalog(
        asCaller(lookups),
        knownTo(actingAs?.objectId),
      ),
      ...(documents && {
        documents: {
          graph: documents.graph,
          maxBytes: documents.maxBytes,
          delivery: linkDelivery,
          applicationClient: lookups,
        },
      }),
    };
    const who = {
      token: caller.name,
      role: caller.roleName,
      ...(caller.actAs && { actAs: caller.actAs }),
      ...(facts.requestId !== undefined && { requestId: facts.requestId }),
    };

    const audited =
      (tool: string, handler: ToolHandler, takesArgs: boolean): ToolHandler =>
      async (...params) => {
        const args = (takesArgs ? params[0] : {}) as Record<string, unknown>;
        const callCtx = params[takesArgs ? 1 : 0] as ServerContext;
        const start = new Date();
        const end = audit.begin();
        const line = (ending: Record<string, unknown>) =>
          audit.write(
            {
              durationMs: Date.now() - start.getTime(),
              rpcId: audit.id(callCtx.mcpReq.id),
              ...who,
              tool,
              ...callFields(tool, args, audit.key),
              ...ending,
              ...metrics.summary(),
            },
            start,
          );
        try {
          const result = await handler(...params);
          // The round that asks the user to confirm a delete (#204) did
          // nothing yet: the retry with the answer writes its own line.
          line(
            isInputRequiredResult(result)
              ? { outcome: "input-required" }
              : result.isError
                ? { outcome: "error" }
                : { outcome: "ok", ...resultFields(tool, result, metrics) },
          );
          return result;
        } catch (error) {
          line(outcomeOf(error, audit.key));
          throw error;
        } finally {
          end();
        }
      };

    const server = new McpServer({ name: "dataverse-mcp-server", version });
    const registered = new Set<string>();
    const registrar: ToolRegistrar = {
      // The overloads of registerTool are not worth restating: the wrapper
      // passes the tool's name and config through untouched.
      registerTool: ((
        name: string,
        config: { inputSchema?: unknown },
        handler: ToolHandler,
      ) => {
        registered.add(name);
        return server.registerTool(
          name,
          config as never,
          audited(name, handler, config.inputSchema !== undefined) as never,
        );
      }) as McpServer["registerTool"],
    };
    for (const group of groups) {
      if (caller.role.groups.includes(group)) {
        SERVER_TOOL_GROUPS[group](registrar, toolDeps);
      }
    }

    // The file behind download_record_document's link. The audit wrapper
    // covers only tools, so the read writes its own line, with the tool's
    // fields: it is the second half of the same call.
    const readDeps = caller.role.groups.includes("documents-download")
      ? documents
      : undefined;
    if (readDeps && budget) {
      registerDocumentResource(server, async (uri, variables, readCtx) => {
        const start = new Date();
        const end = audit.begin();
        let fields: Record<string, unknown> = {};
        let inFlightBytes: number | undefined;
        const line = (ending: Record<string, unknown>) =>
          audit.write(
            {
              durationMs: Date.now() - start.getTime(),
              rpcId: audit.id(readCtx.mcpReq.id),
              ...who,
              resource: "record-document",
              ...fields,
              ...ending,
              ...(inFlightBytes !== undefined && { inFlightBytes }),
              // What the read cost the process, base64 and response included.
              rssBytes: process.memoryUsage().rss,
              ...metrics.summary(),
            },
            start,
          );
        try {
          const request = documentRequestOf(variables);
          fields = callFields(
            "download_record_document",
            { ...request },
            audit.key,
          );
          const { result, size, reservation } = await readDocumentResource(
            {
              client: toolDeps.client,
              applicationClient: lookups,
              entitySets: toolDeps.entitySets,
              graph: readDeps.graph,
              maxBytes: readDeps.maxBytes,
              budget,
              signal: readCtx.mcpReq.signal,
            },
            uri,
            request,
            readCtx,
            (taken) => {
              inFlightBytes = taken;
            },
          );
          // The result is held until its response is written: the budget
          // is given back then, or now when nothing will say so.
          if (facts.read) facts.read.afterResponse.add(reservation.release);
          else reservation.release();
          line({ outcome: "ok", size });
          return result;
        } catch (error) {
          // A read refused at admission logs what the others held; one
          // refused while growing keeps what it logged at admission.
          if (error instanceof DocumentBudgetError) {
            inFlightBytes ??= error.inFlightBytes;
          }
          line(outcomeOf(error, audit.key));
          throw error;
        } finally {
          end();
        }
      });
    }

    // A read of a document the handler never sees, so the line is written
    // here: from a role without the group, where no resource is registered,
    // or with a URI the template does not match. The SDK refuses both.
    if (facts.read && (!readDeps || !facts.read.matched)) {
      audit.write({
        durationMs: 0,
        rpcId: facts.read.rpcId,
        ...who,
        resource: "record-document",
        outcome: "refused",
        check: readDeps ? "resource-not-found" : "resource-not-in-role",
      });
    }

    // A call to a tool the role does not have: the SDK answers "not found"
    // before any handler runs, so the line is written here.
    const call = facts.call;
    if (call && !registered.has(call.tool)) {
      const named = TOOL_NAME.test(call.tool);
      audit.write({
        durationMs: 0,
        rpcId: call.rpcId,
        ...who,
        ...(named && { tool: call.tool }),
        outcome: "refused",
        check: "tool-not-in-role",
        ...(!named && { got: fingerprint(call.tool, audit.key) }),
      });
    }
    return server;
  };
}
