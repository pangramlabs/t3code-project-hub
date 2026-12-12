import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  resolveProjectHubShell,
  type HubDiscovery,
  type ProjectHubShell,
} from "@t3tools/client-runtime/project-hub-shell";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { useLocation, useRouter } from "@tanstack/react-router";
import { Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { T } from "gt-react";
import { createContext, use, useEffect, useRef, useState, type ReactNode } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { environmentProjects } from "../../state/projects";
import { projectHubSummaryKey } from "./projectHubUtils";
import { environmentPresentations } from "../../state/presentation";
import { environmentShell, expectsPrimaryEnvironment } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { AllHubsPage } from "./AllHubsPage";

const discoveryAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (
    !catalog.isReady ||
    (expectsPrimaryEnvironment() &&
      !Array.from(catalog.entries.values()).some(
        (entry) => entry.target._tag === "PrimaryConnectionTarget",
      ))
  ) {
    return { shell: { kind: "resolving" } as const, failed: [] };
  }
  const ids = [...enabledEnvironmentIds(catalog)];
  const enabled = new Set<string>();
  const hosts = ids.map((id): HubDiscovery => {
    const env = get(environmentPresentations.presentationAtom(id));
    if (!env) return "pending";
    const { connection, serverConfig } = env;
    if (
      serverConfig?.environment.alwaysOn === false &&
      !connection.awaitingApproval &&
      (connection.phase === "connecting" || connection.phase === "reconnecting")
    )
      return "intermittent";
    const state = AsyncResult.getOrElse(get(environmentCatalog.stateAtom(id)), () => null);
    if (
      state?.phase === "offline" ||
      state?.phase === "blocked" ||
      (state?.phase === "backoff" && state.attempt > 2)
    )
      return "failed";
    if (connection.phase !== "connected") return "pending";
    if (!serverConfig)
      return AsyncResult.isFailure(
        get(serverEnvironment.configProjection({ environmentId: id, input: {} })),
      )
        ? "failed"
        : "pending";
    const shell = get(environmentShell.stateValueAtom(id));
    if (shell.status !== "live" || Option.isNone(shell.snapshot)) {
      return Option.isSome(shell.error) ? "failed" : "pending";
    }
    if (!serverConfig.environment.capabilities.projectHub) return "ready";
    const result = get(serverEnvironment.projectHubSummariesLive({ environmentId: id, input: {} }));
    if (!AsyncResult.isSuccess(result)) return AsyncResult.isFailure(result) ? "failed" : "pending";
    for (const summary of result.value.summaries) {
      if (summary.enabled) enabled.add(projectHubSummaryKey(id, summary.projectId));
    }
    return "ready";
  });
  const refs = get(environmentProjects.projectsAtom).flatMap(({ environmentId, id, archivedAt }) =>
    archivedAt == null && enabled.has(projectHubSummaryKey(environmentId, id))
      ? [{ environmentId, projectId: id }]
      : [],
  );
  return {
    shell: resolveProjectHubShell(hosts, refs),
    failed: ids.filter((_, index) => hosts[index] === "failed" || hosts[index] === "intermittent"),
  };
});

const FreshIndex = createContext(true);

export function HubLandingSession({ children }: { children: ReactNode }) {
  const onIndex = useLocation({ select: (location) => location.pathname === "/" });
  const [fresh, setFresh] = useState(onIndex);
  if (!onIndex && fresh) setFresh(false);
  return <FreshIndex value={fresh}>{children}</FreshIndex>;
}

export function HubLanding({ children }: { children: ReactNode }) {
  const { shell, failed } = useAtomValue(discoveryAtom);
  const registry = use(RegistryContext);
  const retry = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  return (
    <HubLandingGate
      shell={shell}
      onRetry={() => {
        for (const environmentId of failed) {
          registry.refresh(serverEnvironment.projectHubSummariesLive({ environmentId, input: {} }));
          void retry(environmentId);
        }
      }}
    >
      {children}
    </HubLandingGate>
  );
}

export function HubLandingGate({
  children,
  shell,
  onRetry,
}: {
  children: ReactNode;
  shell: ProjectHubShell;
  onRetry: () => void;
}) {
  const fresh = use(FreshIndex);
  const router = useRouter();
  const [threads, setThreads] = useState(false);
  const replacing = useRef(false);
  if (!threads && shell.kind === "none") setThreads(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replace only the initial index while it still owns the router
  useEffect(() => {
    if (
      threads ||
      !fresh ||
      replacing.current ||
      router.state.location.pathname !== "/" ||
      router.latestLocation.pathname !== "/" ||
      (shell.kind !== "one" && shell.kind !== "many")
    )
      return;
    replacing.current = true;
    if (shell.kind === "one") {
      void router.navigate({
        to: "/project-hub/$environmentId/$projectId",
        params: shell.ref,
        search: { tab: "inbox" },
        replace: true,
      });
    } else {
      void router.navigate({ to: "/all-hubs", replace: true });
    }
  }, [fresh, router, shell, threads]);

  if (threads) return children;
  if (shell.kind === "resolving") return null;
  if (shell.kind !== "unavailable") return fresh ? null : <AllHubsPage />;
  return (
    <SidebarInset className="items-center justify-center">
      <p>
        <T>Could not load Hubs</T>
      </p>
      <div className="mt-3 flex gap-2">
        <Button size="sm" onClick={onRetry}>
          <T>Try again</T>
        </Button>
        <Button variant="outline" size="sm" onClick={() => setThreads(true)}>
          <T>Threads</T>
        </Button>
      </div>
    </SidebarInset>
  );
}
