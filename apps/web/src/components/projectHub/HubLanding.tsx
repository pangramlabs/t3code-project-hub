import type { ProjectHubShell } from "@t3tools/client-runtime/project-hub-shell";
import { useLocation, useRouter } from "@tanstack/react-router";
import { createContext, use, useEffect, useRef, useState, type ReactNode } from "react";

import { AllHubsPage, HubDiscoveryStatus } from "./AllHubsPage";
import { useHubDiscovery, useRetryHubDiscovery } from "./hubDiscovery";

const FreshIndex = createContext(true);

export function HubLandingSession({ children }: { children: ReactNode }) {
  const onIndex = useLocation({ select: (location) => location.pathname === "/" });
  const [fresh, setFresh] = useState(onIndex);
  if (!onIndex && fresh) setFresh(false);
  return <FreshIndex value={fresh}>{children}</FreshIndex>;
}

export function HubLanding({ children }: { children: ReactNode }) {
  const { shell } = useHubDiscovery();
  const retry = useRetryHubDiscovery();
  return (
    <HubLandingGate shell={shell} onRetry={retry}>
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
  const requestedThreads = useLocation({
    select: (location) => location.state.showThreads === true,
  });
  const [threads, setThreads] = useState(requestedThreads);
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
  if (fresh && (shell.kind === "resolving" || shell.kind === "unavailable")) {
    return (
      <HubDiscoveryStatus kind={shell.kind} onRetry={onRetry} onThreads={() => setThreads(true)} />
    );
  }
  return fresh ? null : <AllHubsPage />;
}
