import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";

import { openCodePermissionRules } from "./adapter.ts";

type Rules = ReturnType<typeof openCodePermissionRules>;

const permissionAction = (rules: Rules, permission: string): string | undefined => {
  let matched: string | undefined;
  for (const rule of rules) {
    if (rule.permission === "*" || rule.permission === permission) {
      matched = rule.action;
    }
  }
  return matched;
};

describe("OpenCodeAdapterV2 Project Hub dream read-only policy", () => {
  it("allows only read and scoped project_memory MCP tool in dream readOnly never-approval mode", () => {
    const dreamReadOnly = openCodePermissionRules(
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      }),
      [],
      new Set(["project_memory"]),
    );

    assert.equal(permissionAction(dreamReadOnly, "read"), "allow");
    assert.equal(permissionAction(dreamReadOnly, "t3-code_project_memory"), "allow");
    assert.equal(permissionAction(dreamReadOnly, "t3-code_project_board"), "deny");
    assert.equal(permissionAction(dreamReadOnly, "edit"), "deny");
    assert.equal(permissionAction(dreamReadOnly, "bash"), "deny");
  });
});
