// The user's confirmation before a delete (#204), asked through form
// elicitation. One handler serves both protocol eras: on 2026-07-28 the
// handler returns an input-required result and the client retries the call
// with the answer; on 2025-11-25 the SDK's legacy shim sends
// `elicitation/create` itself and calls the handler again with the answer.
// Either way the handler runs from the top on the second round.

import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { NotConfirmedError } from "../../errors.js";

const CONFIRM = "confirm";

/**
 * Where confirmingDelete reads the client's capabilities as the 2025-era
 * `initialize` declared them. A 2026-07-28 request carries its own in its
 * envelope. Absent on the HTTP server, which serves only the 2026-07-28 era.
 */
export type LegacyClientCapabilities = () => ClientCapabilities | undefined;

/**
 * The capabilities the client declared for this request, read where the SDK
 * reads them before it sends an input request: the envelope on a 2026-07-28
 * request, the `initialize` capabilities otherwise.
 */
function declaredCapabilities(
  ctx: ServerContext,
  legacy: LegacyClientCapabilities | undefined,
): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  if (envelope !== undefined) {
    return envelope[CLIENT_CAPABILITIES_META_KEY] as
      | ClientCapabilities
      | undefined;
  }
  return legacy?.();
}

/**
 * True when the client can show a form: the SDK's own rule, so a question is
 * never sent where the SDK would refuse it. `elicitation.form` counts, and so
 * does a bare `elicitation: {}`; `elicitation: { url: {} }` alone does not.
 *
 * @internal Exported for its tests: a pure function, checked shape by shape.
 */
export function supportsFormElicitation(
  capabilities: ClientCapabilities | undefined,
): boolean {
  const declared = (capabilities as Record<string, unknown> | undefined)
    ?.elicitation;
  if (declared === undefined) return false;
  if (declared === null || typeof declared !== "object") return true;
  const modes = declared as Record<string, unknown>;
  return modes.form !== undefined || modes.url === undefined;
}

const LABEL_MAX = 100;

/**
 * ` ("<label>")` for a question, or nothing when there is no label. The
 * label is Dataverse data, so it is kept on one line, without double quotes,
 * control or format characters (bidi overrides, zero-width marks) and to
 * LABEL_MAX characters, cut between code points: a name cannot write its own
 * text into what the user confirms, nor reorder it.
 */
export function quoted(label: string | null | undefined): string {
  const flat = (label ?? "")
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replaceAll('"', "'")
    .trim();
  if (flat === "") return "";
  const chars = Array.from(flat);
  const short =
    chars.length > LABEL_MAX
      ? `${chars.slice(0, LABEL_MAX - 1).join("")}…`
      : flat;
  return ` ("${short}")`;
}

interface DeleteSteps {
  /** What is deleted, from the arguments alone: for the decline and cancel errors. */
  target: string;
  /**
   * The question, naming the target in human terms. It reads the target, so
   * it runs only when the question is asked, and a target that does not
   * exist fails here, before anything is asked.
   */
  ask: () => Promise<string>;
  /** The delete itself and the tool's result, once it may go ahead. */
  run: () => Promise<CallToolResult>;
}

/** A delete tool's sequence after its own checks: ask, then delete. */
export type DeleteAfterConfirm = (
  ctx: ServerContext | undefined,
  steps: DeleteSteps,
) => Promise<CallToolResult | InputRequiredResult>;

/**
 * The one place where a delete is asked about and run, for all four delete
 * tools, bound to where the client's capabilities come from. A tool group
 * builds it once from its deps.
 *
 * The delete runs on accept, and at once in a client that cannot show a
 * form: there the permission check is the only guard. Otherwise the call
 * returns the input-required result, or throws a NotConfirmedError on
 * decline and cancel. `ctx` is absent only when a test calls the handler
 * directly.
 */
export function confirmingDelete(deps: {
  legacyClientCapabilities?: LegacyClientCapabilities;
}): DeleteAfterConfirm {
  const legacy = deps.legacyClientCapabilities;
  return async (ctx, { target, ask, run }) => {
    if (!ctx || !supportsFormElicitation(declaredCapabilities(ctx, legacy))) {
      return run();
    }
    const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM);
    if (answer.kind === "elicit") {
      if (answer.action === "accept") return run();
      throw new NotConfirmedError(answer.action, target);
    }
    // Accept alone confirms, so the form has no fields: the message says
    // what goes, and Accept / Decline is the whole answer.
    return inputRequired({
      inputRequests: {
        [CONFIRM]: inputRequired.elicit({
          message: await ask(),
          requestedSchema: { type: "object", properties: {} },
        }),
      },
    });
  };
}
