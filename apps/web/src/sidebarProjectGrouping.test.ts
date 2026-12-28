import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPhysicalToLogicalProjectKeyMap,
  buildSidebarHubEntries,
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "./sidebarProjectGrouping";
import { resolvePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import type { Project } from "./types";

const laptop = EnvironmentId.make("laptop");
const vps = EnvironmentId.make("vps");

function group(name: string, members: ReadonlyArray<[EnvironmentId, string]>) {
  return {
    displayName: name,
    memberProjects: members.map(([environmentId, id]) => ({
      environmentId,
      id: ProjectId.make(id),
      environmentLabel: null,
    })),
  } as unknown as SidebarProjectSnapshot;
}

function summaryFor(enabled: ReadonlySet<string>, unread: ReadonlySet<string> = new Set()) {
  return (ref: { environmentId: EnvironmentId; projectId: ProjectId }) => {
    const key = `${ref.environmentId}:${ref.projectId}`;
    return {
      enabled: enabled.has(key),
      unreadOutboxCount: unread.has(key) ? 3 : 0,
      urgentUnreadCount: unread.has(key) ? 1 : 0,
      coordinatorThreadId: null,
    } as unknown as ProjectHubSummary;
  };
}

describe("buildSidebarHubEntries", () => {
  it("follows the saved order, ignores unread and gone Hubs, and appends new Hubs by name", () => {
    const entries = buildSidebarHubEntries({
      groups: [
        group("alpha", [[laptop, "alpha"]]),
        group("zeta", [[laptop, "zeta"]]),
        group("site", [[laptop, "site"]]),
        group("site", [[vps, "site"]]),
        group("beta", [[vps, "beta"]]),
      ],
      order: ["vps:site", "laptop:gone", "laptop:zeta", "laptop:site"],
      getSummary: summaryFor(
        new Set(["laptop:alpha", "laptop:zeta", "laptop:site", "vps:site", "vps:beta"]),
        new Set(["vps:beta"]),
      ),
      resolveEnvironmentLabel: (environmentId) => (environmentId === laptop ? "Laptop" : "VPS"),
    });

    expect(entries.map((entry) => entry.key)).toEqual([
      "vps:site",
      "laptop:zeta",
      "laptop:site",
      "laptop:alpha",
      "vps:beta",
    ]);
  });

  it("names the environment only for Hubs that share a name", () => {
    const enabled = new Set(["laptop:site", "vps:site-vps", "vps:api"]);
    const entries = buildSidebarHubEntries({
      order: [],
      groups: [
        group("site", [[laptop, "site"]]),
        group("site", [[vps, "site-vps"]]),
        group("api", [[vps, "api"]]),
      ],
      getSummary: (ref) =>
        ({
          enabled: enabled.has(`${ref.environmentId}:${ref.projectId}`),
          unreadOutboxCount: 0,
          urgentUnreadCount: 0,
          coordinatorThreadId: null,
        }) as unknown as ProjectHubSummary,
      resolveEnvironmentLabel: (environmentId) => (environmentId === laptop ? "Laptop" : "VPS"),
    });

    expect(entries.map((entry) => [entry.group.displayName, entry.environmentLabel])).toEqual([
      ["api", null],
      ["site", "Laptop"],
      ["site", "VPS"],
    ]);
  });

  it("lists both enabled Hubs with distinct titles when two projects share a repository on one environment", () => {
    const repoIdentity = {
      canonicalKey: "github.com/org/pangram",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/org/pangram.git",
      },
      rootPath: "/home/ben/pangram",
      displayName: "org/pangram",
      name: "pangram",
      owner: "org",
    };
    const makeProject = (id: string, title: string): Project => ({
      environmentId: laptop,
      id: ProjectId.make(id),
      title,
      workspaceRoot: "/home/ben/pangram",
      repositoryIdentity: repoIdentity,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const internal = makeProject("pangram-internal", "Pangram Internal");
    const verify = makeProject("pangram-verify", "Pangram Verify");
    const projects = [internal, verify];
    const groupingSettings = {
      sidebarProjectGroupingMode: "repository" as const,
      sidebarProjectGroupingOverrides: {},
    };

    const groups = buildSidebarProjectSnapshots({
      projects,
      settings: groupingSettings,
      primaryEnvironmentId: laptop,
      resolveEnvironmentLabel: () => "Laptop",
    });
    expect(groups.map((entry) => entry.displayName)).toEqual([
      "Pangram Internal",
      "Pangram Verify",
    ]);

    const keyMap = buildPhysicalToLogicalProjectKeyMap({
      projects,
      settings: groupingSettings,
      primaryEnvironmentId: laptop,
    });
    expect(keyMap.get(resolvePhysicalProjectKey(internal, projects))).toBe(groups[0]?.projectKey);
    expect(keyMap.get(resolvePhysicalProjectKey(verify, projects))).toBe(groups[1]?.projectKey);
    expect(groups[0]?.projectKey).not.toBe(groups[1]?.projectKey);

    const entries = buildSidebarHubEntries({
      groups,
      order: [],
      getSummary: summaryFor(new Set(["laptop:pangram-internal", "laptop:pangram-verify"])),
      resolveEnvironmentLabel: () => "Laptop",
    });
    expect(
      entries.map((entry) => [entry.key, entry.group.displayName, entry.environmentLabel]),
    ).toEqual([
      ["laptop:pangram-internal", "Pangram Internal", null],
      ["laptop:pangram-verify", "Pangram Verify", null],
    ]);
  });
});
