import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import {
  buildProjectGroups,
  buildSharedWorkspacePhysicalKeys,
  deriveLogicalProjectKeyFromSettings,
  deriveQualifiedPhysicalProjectKey,
  getProjectOrderKey,
  getProjectOrderPreferenceIds,
  resolveGroupDefaultProject,
  resolvePhysicalProjectKey,
  resolveProjectGroupingOverride,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";

const environmentId = EnvironmentId.make("environment");

const repositoryIdentity = {
  canonicalKey: "github.com/t3tools/t3code",
  locator: {
    source: "git-remote" as const,
    remoteName: "upstream",
    remoteUrl: "https://github.com/t3tools/t3code.git",
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "t3tools",
  name: "t3code",
  displayName: "T3 Code",
};

function makeProject(
  id: string,
  workspaceRoot: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function settings(
  mode: ProjectGroupingSettings["sidebarProjectGroupingMode"],
  overrides: ProjectGroupingSettings["sidebarProjectGroupingOverrides"] = {},
): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: mode,
    sidebarProjectGroupingOverrides: overrides,
  };
}

describe("buildProjectGroups", () => {
  // regression: #15049 a rename to the repository name snapped back to the display path

  it("keeps the oldest shared-workspace project on legacy keys while isolating additional registrations", () => {
    const internal = makeProject("pangram-internal", "/home/ben/pangram", {
      title: "Pangram Internal",
      createdAt: "2026-07-01T00:00:00.000Z",
    });
    const verify = makeProject("pangram-verify", "/home/ben/pangram/", {
      title: "Pangram Verify",
      createdAt: "2026-07-02T00:00:00.000Z",
    });
    const remoteEnv = EnvironmentId.make("remote");
    const remoteCopy = makeProject("pangram-remote", "/home/ben/pangram", {
      environmentId: remoteEnv,
      title: "Pangram",
      createdAt: "2026-07-01T00:00:00.000Z",
    });

    // Baseline before adding the second project on the same repo.
    const soloPhysicalKey = resolvePhysicalProjectKey(internal, [internal]);
    const soloLogicalKey = deriveLogicalProjectKeyFromSettings(internal, settings("repository"), {
      projects: [internal],
    });
    const soloOrderKey = getProjectOrderKey(internal, buildSharedWorkspacePhysicalKeys([internal]));
    const overrideSettings = settings("repository", {
      [soloPhysicalKey]: "separate",
    });
    const soloOverrideLogicalKey = deriveLogicalProjectKeyFromSettings(internal, overrideSettings, {
      projects: [internal],
    });

    const all = [internal, verify, remoteCopy];
    const sharedKeys = buildSharedWorkspacePhysicalKeys(all);

    // Adding a second project on the same workspace never changes the oldest/primary project's keys.
    expect(resolvePhysicalProjectKey(internal, sharedKeys)).toBe(soloPhysicalKey);
    expect(resolvePhysicalProjectKey(internal, sharedKeys)).toBe(
      `${environmentId}:/home/ben/pangram`,
    );
    expect(
      deriveLogicalProjectKeyFromSettings(internal, settings("repository"), { projects: all }),
    ).toBe(soloLogicalKey);
    expect(getProjectOrderKey(internal, sharedKeys)).toBe(soloOrderKey);
    expect(deriveLogicalProjectKeyFromSettings(internal, overrideSettings, { projects: all })).toBe(
      soloOverrideLogicalKey,
    );

    // Every additional project gets project-id-qualified physical, order, and logical keys.
    expect(resolvePhysicalProjectKey(verify, sharedKeys)).toBe(
      `${environmentId}:/home/ben/pangram::pangram-verify`,
    );
    expect(resolvePhysicalProjectKey(remoteCopy, sharedKeys)).toBe(
      `${remoteEnv}:/home/ben/pangram`,
    );
    expect(getProjectOrderKey(internal, sharedKeys)).not.toBe(
      getProjectOrderKey(verify, sharedKeys),
    );
    expect(
      deriveLogicalProjectKeyFromSettings(verify, settings("repository"), { projects: all }),
    ).toBe(`${environmentId}:/home/ben/pangram::pangram-verify`);
    expect(resolveGroupDefaultProject(verify, all, settings("repository")).id).toBe(verify.id);

    // In repository mode, the primary project keeps grouping with the remote checkout while
    // the secondary project stays in its own isolated group.
    const repoGroups = buildProjectGroups({
      projects: all,
      settings: settings("repository"),
    });
    expect(repoGroups).toHaveLength(2);
    const primaryGroup = repoGroups.find((group) =>
      group.members.some((member) => member.project.id === internal.id),
    )!;
    const secondaryGroup = repoGroups.find((group) =>
      group.members.some((member) => member.project.id === verify.id),
    )!;
    expect(primaryGroup.key).toBe(soloLogicalKey);
    expect(primaryGroup.memberProjectRefs).toEqual([
      { environmentId, projectId: internal.id },
      { environmentId: remoteEnv, projectId: remoteCopy.id },
    ]);
    expect(secondaryGroup.key).toBe(`${environmentId}:/home/ben/pangram::pangram-verify`);
    expect(secondaryGroup.label).toBe("Pangram Verify");
    expect(secondaryGroup.members.map((member) => member.physicalProjectKey)).toEqual([
      `${environmentId}:/home/ben/pangram::pangram-verify`,
    ]);
    expect(secondaryGroup.memberProjectRefs).toEqual([{ environmentId, projectId: verify.id }]);

    // In separate mode, all three remain distinct groups and primary keeps its unqualified key.
    const separateGroups = buildProjectGroups({
      projects: all,
      settings: settings("separate"),
    });
    expect(separateGroups).toHaveLength(3);
    expect(separateGroups.map((group) => group.key)).toEqual([
      `${environmentId}:/home/ben/pangram`,
      `${environmentId}:/home/ben/pangram::pangram-verify`,
      `${remoteEnv}:/home/ben/pangram`,
    ]);

    // Deleting the secondary project leaves the primary project's keys 100% unchanged.
    const afterDelete = [internal];
    expect(resolvePhysicalProjectKey(internal, afterDelete)).toBe(soloPhysicalKey);
    expect(
      deriveLogicalProjectKeyFromSettings(internal, settings("repository"), {
        projects: afterDelete,
      }),
    ).toBe(soloLogicalKey);
    expect(
      deriveLogicalProjectKeyFromSettings(internal, overrideSettings, {
        projects: afterDelete,
      }),
    ).toBe(soloOverrideLogicalKey);

    // Deleting the primary project leaves the surviving secondary's saved order and grouping override intact.
    const verifyQualifiedKey = deriveQualifiedPhysicalProjectKey(verify);
    const savedOrder = [soloPhysicalKey, `${environmentId}:/home/ben/other`, verifyQualifiedKey];
    const survivorSharedKeys = buildSharedWorkspacePhysicalKeys([verify]);
    expect(getProjectOrderPreferenceIds(verify, survivorSharedKeys, savedOrder)).toEqual([
      verifyQualifiedKey,
    ]);

    const survivorOverrides = {
      [soloPhysicalKey]: "repository" as const,
      [verifyQualifiedKey]: "separate" as const,
    };
    expect(
      resolveProjectGroupingOverride(
        verify,
        survivorOverrides,
        resolvePhysicalProjectKey(verify, survivorSharedKeys),
      ),
    ).toBe("separate");
    const survivorGroups = buildProjectGroups({
      projects: [verify, remoteCopy],
      settings: settings("repository", survivorOverrides),
    });
    expect(survivorGroups).toHaveLength(2);
    expect(
      survivorGroups.find((group) =>
        group.members.some((member) => member.project.id === verify.id),
      )?.key,
    ).toBe(soloPhysicalKey);
  });

  it("dedupes repeated entries for the exact same project id using the freshest copy", () => {
    const stale = makeProject("same-id", "/work/t3code", {
      repositoryIdentity: null,
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const fresh = makeProject("same-id", "/work/t3code/", {
      updatedAt: "2026-07-02T00:00:00.000Z",
    });

    const groups = buildProjectGroups({
      projects: [stale, fresh],
      settings: settings("repository"),
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members).toHaveLength(1);
    expect(groups[0]?.representative.updatedAt).toBe("2026-07-02T00:00:00.000Z");
    expect(groups[0]?.memberProjectRefs).toHaveLength(1);
  });
});
