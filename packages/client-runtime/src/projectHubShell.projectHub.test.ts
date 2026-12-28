import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { directThreadFilter, resolveProjectHubShell } from "./projectHubShell.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const ref = { environmentId: local, projectId: ProjectId.make("shared") };

it("waits for discovery, skips intermittent machines and never treats failure as zero", () => {
  expect(resolveProjectHubShell(["ready", "pending"], [ref]).kind).toBe("resolving");
  expect(resolveProjectHubShell(["ready", "intermittent"], []).kind).toBe("none");
  expect(resolveProjectHubShell(["intermittent"], []).kind).toBe("unavailable");
  expect(resolveProjectHubShell(["ready", "hub-failed"], [ref, ref])).toEqual({ kind: "one", ref });
});

it("keeps equal project ids on distinct machines and filters exact ownership only", () => {
  const other = { ...ref, environmentId: remote };
  expect(resolveProjectHubShell(["ready", "ready"], [ref, other, ref])).toEqual({
    kind: "many",
    refs: [ref, other],
  });
  const coordinator = ThreadId.make("coord");
  const direct = directThreadFilter([{ projectRef: ref, coordinatorThreadId: coordinator }]);
  const loose = {
    environmentId: local,
    projectId: ProjectId.make("unknown"),
    id: ThreadId.make("worker"),
  };
  expect(direct(loose)).toBe(true);
  expect(direct({ ...loose, ...ref })).toBe(false);
  expect(direct({ ...loose, id: coordinator })).toBe(false);
  expect(direct({ ...other, id: coordinator })).toBe(true);
});

it("lets a ready classic host ignore an unrelated offline machine but preserves Hub failures", () => {
  expect(resolveProjectHubShell(["ready", "failed"], []).kind).toBe("none");
  expect(resolveProjectHubShell(["failed"], []).kind).toBe("unavailable");
  expect(resolveProjectHubShell(["ready", "hub-failed"], []).kind).toBe("unavailable");
});
