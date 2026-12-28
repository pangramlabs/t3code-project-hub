import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { buildProjectCreateCommand } from "./projects.ts";

describe("add project shared logic", () => {
  it("uses an explicit title in buildProjectCreateCommand when provided", () => {
    const command = buildProjectCreateCommand({
      commandId: CommandId.make("cmd-1"),
      projectId: ProjectId.make("proj-1"),
      workspaceRoot: "/home/ben/pangram",
      title: "  Pangram Verify  ",
    });
    expect(command.title).toBe("Pangram Verify");

    const fallback = buildProjectCreateCommand({
      commandId: CommandId.make("cmd-2"),
      projectId: ProjectId.make("proj-2"),
      workspaceRoot: "/home/ben/pangram",
      title: "   ",
    });
    expect(fallback.title).toBe("pangram");
  });
});
