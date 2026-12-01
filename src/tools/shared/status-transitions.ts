import { DOMParser, onWarningStopParsing } from "@xmldom/xmldom";
import { buildODataQuery, escapeODataString } from "./odata.js";
import type { RawOption } from "./optionset.js";

// The status reason transition matrix of a table (#217). With the table's
// EnforceStateTransitions on, each Status Reason option lists in TransitionData
// the status reasons a record may move to from it:
//
//   <allowedtransitions xmlns="http://schemas.microsoft.com/crm/2009/WebServices">
//     <allowedtransition sourcestatusid="1" tostatusid="2" />
//   </allowedtransitions>
//
// Verified in the dev org: with enforcement on, an option with no transitions
// allows no move at all — a PATCH from it is refused with 0x8004f00e, also when
// it changes statecode only. With enforcement off the options carry null.

// Fails rather than returning [] on anything it does not recognise: [] means
// "no move from here", so a format change read as [] would be a wrong answer
// given with confidence.
function parseXml(xml: string) {
  try {
    // With onWarningStopParsing, a warning or an error stops parsing with a
    // ParseError, as a fatal error does anyway: xmldom recovers some malformed
    // input with only a warning (an unquoted attribute value is read as if
    // quoted). Passing any onError also keeps xmldom from writing to
    // console.error.
    return new DOMParser({ onError: onWarningStopParsing }).parseFromString(
      xml,
      "text/xml",
    ).documentElement;
  } catch (err) {
    throw new Error(
      `TransitionData is not valid XML: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function parseTransitionData(xml: string): number[] {
  const root = parseXml(xml);
  if (root?.localName !== "allowedtransitions") {
    throw new Error(
      `TransitionData has root element '${root?.localName ?? ""}', expected 'allowedtransitions'`,
    );
  }
  // Only the root's own children, and every one of them: an element of another
  // name, or text, skipped here would turn a changed format into [] ("no move").
  // Whitespace between elements and comments carry nothing and are skipped.
  const targets: number[] = [];
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === node.COMMENT_NODE) continue;
    if (node.nodeType === node.TEXT_NODE && !node.nodeValue?.trim()) continue;
    if (node.nodeType !== node.ELEMENT_NODE) {
      throw new Error(
        "TransitionData has text or other content under allowedtransitions, expected only 'allowedtransition' elements",
      );
    }
    const element = node as typeof root;
    if (element.localName !== "allowedtransition") {
      throw new Error(
        `TransitionData has an element '${element.localName}' under allowedtransitions, expected only 'allowedtransition'`,
      );
    }
    const target = element.getAttribute("tostatusid");
    if (target === null || !/^\d+$/.test(target)) {
      throw new Error(
        `TransitionData has an allowedtransition without a numeric tostatusid: '${target ?? ""}'`,
      );
    }
    targets.push(Number(target));
  }
  return targets;
}

// state and transitions of one Status Reason option. [] is "no move from this
// status reason", null is "the matrix does not apply" (enforcement off).
// Targets listed in TransitionData are returned whatever enforcement is.
//
// A property that did not arrive at all fails, unlike an explicit null: read as
// null, a missing TransitionData would report "no move from here" for every
// option of an enforced table.
export function statusOptionFields(
  option: Pick<RawOption, "Value" | "State" | "TransitionData">,
  enforceStateTransitions: boolean,
): { state: number; transitions: number[] | null } {
  if (typeof option.State !== "number") {
    throw new Error(
      `Status option ${option.Value}: State missing — cannot tell which statecode it belongs to`,
    );
  }
  if (option.TransitionData === undefined) {
    throw new Error(
      `Status option ${option.Value}: TransitionData missing — cannot tell its transitions`,
    );
  }
  return {
    state: option.State,
    transitions: transitionsOf(
      option.Value,
      option.TransitionData,
      enforceStateTransitions,
    ),
  };
}

function transitionsOf(
  value: number,
  data: string | null,
  enforceStateTransitions: boolean,
): number[] | null {
  let targets: number[] = [];
  if (data !== null && data !== "") {
    try {
      targets = parseTransitionData(data);
    } catch (err) {
      throw new Error(
        `Status option ${value}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (targets.length > 0) return targets;
  return enforceStateTransitions ? [] : null;
}

// A property of the table, not of the column, so it takes a request of its own.
// A missing or non-boolean answer fails: guessing it would turn [] into null or
// the other way round.
export async function fetchEnforceStateTransitions(
  client: { get(path: string): Promise<unknown> },
  entityLogicalName: string,
): Promise<boolean> {
  const row = (await client.get(
    `/EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')${buildODataQuery({ $select: "EnforceStateTransitions" })}`,
  )) as { EnforceStateTransitions?: unknown };
  if (typeof row.EnforceStateTransitions !== "boolean") {
    throw new Error(
      `EnforceStateTransitions missing for ${entityLogicalName} — cannot tell whether its status transitions are enforced`,
    );
  }
  return row.EnforceStateTransitions;
}
