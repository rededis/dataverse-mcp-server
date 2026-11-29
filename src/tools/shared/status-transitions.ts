import { DOMParser, onErrorStopParsing } from "@xmldom/xmldom";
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
    // With onErrorStopParsing, an error stops parsing with a ParseError, as a
    // fatal error does anyway; warnings are ignored. Passing any onError also
    // keeps xmldom from writing to console.error.
    return new DOMParser({ onError: onErrorStopParsing }).parseFromString(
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
  return Array.from(
    root.getElementsByTagNameNS("*", "allowedtransition"),
    (element) => {
      const target = element.getAttribute("tostatusid");
      if (target === null || !/^\d+$/.test(target)) {
        throw new Error(
          `TransitionData has an allowedtransition without a numeric tostatusid: '${target ?? ""}'`,
        );
      }
      return Number(target);
    },
  );
}

// [] is "no move from this status reason", null is "the matrix does not apply"
// (enforcement off). Targets listed in TransitionData are returned whatever
// enforcement is.
export function statusTransitions(
  option: Pick<RawOption, "Value" | "TransitionData">,
  enforceStateTransitions: boolean,
): number[] | null {
  const data = option.TransitionData;
  let targets: number[] = [];
  if (data !== null && data !== undefined && data !== "") {
    try {
      targets = parseTransitionData(data);
    } catch (err) {
      throw new Error(
        `Status option ${option.Value}: ${err instanceof Error ? err.message : String(err)}`,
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
