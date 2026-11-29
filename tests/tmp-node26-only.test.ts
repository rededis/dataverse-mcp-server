import { expect, it } from "vitest";

it("temporary: fails on Node 26 only (#197)", () => {
  expect(process.versions.node.startsWith("26.")).toBe(false);
});
