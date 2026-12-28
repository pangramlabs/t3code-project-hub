import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { ThreadToolkit } from "./tools.ts";

it("documents t3_thread_search query length, limit cap, and projectId defaults", () => {
  const tool = ThreadToolkit.tools.t3_thread_search;
  const schema = Tool.getJsonSchema(tool) as {
    readonly properties: Readonly<Record<string, { readonly description?: string }>>;
  };

  expect(tool.description).toContain("2–200");
  expect(schema.properties["query"]?.description).toContain("2–200");
  expect(schema.properties["limit"]?.description).toContain("50");
  expect(schema.properties["projectId"]?.description).toContain("project");
});

it("clamps oversized t3_thread_search limits and enforces query length bounds", () => {
  const decode = Schema.decodeUnknownExit(ThreadToolkit.tools.t3_thread_search.parametersSchema);

  const clamped = decode({ query: "release notes", limit: 100 });
  expect(Exit.isSuccess(clamped)).toBe(true);
  if (Exit.isSuccess(clamped)) {
    expect(clamped.value.limit).toBe(50);
  }

  expect(Exit.isSuccess(decode({ query: "ab" }))).toBe(true);
  expect(Exit.isFailure(decode({ query: "a" }))).toBe(true);
  expect(Exit.isFailure(decode({ query: "   " }))).toBe(true);
  expect(Exit.isFailure(decode({ query: "release notes", limit: 0 }))).toBe(true);
});
