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

it("hides remote Hub-owned threads from Direct threads while their originating Hub is active and restores them when inactive", () => {
  const coordinator = ThreadId.make("coord");
  const remoteWorker = ThreadId.make("remote-worker-1");
  const delegatedWorker = ThreadId.make("delegated-worker-2");
  const independentRemote = ThreadId.make("direct-mac-thread");
  const macProject = ProjectId.make("mac-project");

  const activeDirect = directThreadFilter([
    {
      projectRef: ref,
      coordinatorThreadId: coordinator,
      remoteThreads: [{ remoteEnvironmentId: remote, remoteThreadId: remoteWorker }],
    },
  ]);

  expect(
    activeDirect({
      environmentId: remote,
      projectId: macProject,
      id: remoteWorker,
    }),
  ).toBe(false);
  expect(
    activeDirect({
      environmentId: remote,
      projectId: macProject,
      id: delegatedWorker,
      delegatedFrom: { environmentId: local, threadId: coordinator },
    }),
  ).toBe(false);
  expect(
    activeDirect({
      environmentId: remote,
      projectId: macProject,
      id: independentRemote,
    }),
  ).toBe(true);

  // When the originating Hub is disabled or archived it is omitted from active hubs,
  // so those remote threads reappear normally in Direct threads.
  const inactiveDirect = directThreadFilter([]);
  expect(
    inactiveDirect({
      environmentId: remote,
      projectId: macProject,
      id: remoteWorker,
    }),
  ).toBe(true);
  expect(
    inactiveDirect({
      environmentId: remote,
      projectId: macProject,
      id: delegatedWorker,
      delegatedFrom: { environmentId: local, threadId: coordinator },
    }),
  ).toBe(true);
});
