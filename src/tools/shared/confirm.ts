// The user's confirmation before a delete (#204), asked through form
// elicitation. One handler serves both protocol eras: on 2026-07-28 the
// handler returns an input-required result and the client retries the call
// with the answer; on 2025-11-25 the SDK's legacy shim sends
// `elicitation/create` itself and calls the handler again with the answer.
// Either way the handler runs from the top on the second round.

import {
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
 * What a handler needs to ask: the client's capabilities as the 2025-era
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

/** A Dataverse Label as metadata returns it, for the user's language. */
export interface LocalizedName {
  UserLocalizedLabel?: { Label?: string } | null;
}

/** ` ("<label>")` for a question, or nothing when there is no label. */
export function quoted(name: LocalizedName | undefined): string {
  const label = name?.UserLocalizedLabel?.Label;
  return label ? ` ("${label}")` : "";
}

export interface ConfirmDelete {
  /** What is deleted, from the arguments alone: for the decline and cancel errors. */
  target: string;
  /**
   * The question, naming the target in human terms. It reads the target, so
   * it runs only when the question is asked, and a target that does not
   * exist fails here, before anything is asked.
   */
  ask: () => Promise<string>;
}

/**
 * Asks the user to confirm a delete. Returns the input-required result the
 * handler returns as it is, or undefined when the delete goes ahead: on
 * accept, and in a client that cannot show a form, which deletes without
 * asking as before (#204, Decision 1). Decline and cancel throw a
 * NotConfirmedError.
 *
 * `ctx` is absent only when a test calls the handler directly.
 */
export async function confirmDelete(
  ctx: ServerContext | undefined,
  legacy: LegacyClientCapabilities | undefined,
  { target, ask }: ConfirmDelete,
): Promise<InputRequiredResult | undefined> {
  if (!ctx || !supportsFormElicitation(declaredCapabilities(ctx, legacy))) {
    return undefined;
  }
  const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM);
  if (answer.kind === "elicit") {
    if (answer.action === "accept") return undefined;
    throw new NotConfirmedError(answer.action, target);
  }
  // Accept alone confirms: the form has no fields (#204, Decision 4).
  return inputRequired({
    inputRequests: {
      [CONFIRM]: inputRequired.elicit({
        message: await ask(),
        requestedSchema: { type: "object", properties: {} },
      }),
    },
  });
}
