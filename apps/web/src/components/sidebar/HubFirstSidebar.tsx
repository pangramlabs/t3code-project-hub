import { directThreadFilter } from "@t3tools/client-runtime/project-hub-shell";
import { useLocation } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, SearchIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { openCommandPalette } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import { useHubNavigation } from "../../hooks/useHubNavigation";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { useQuietThreadShell } from "../../state/entities";
import { Button } from "../ui/button";
import { useSidebarMobile } from "../ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "./SidebarChrome";
import { StandupEntry } from "../projectHub/voice/StandupEntry";
import { SidebarHubSection } from "./SidebarHubSection";

const DIRECT_OPEN_KEY = "t3code:project-hub:direct-open:v1";
const drawerState = Schema.Literals(["closed", "open"]);
type ThreadList = (direct?: ReturnType<typeof directThreadFilter>) => ReactNode;

export function HubFirstSidebar({ children }: { children: ThreadList }) {
  const navigation = useHubNavigation();
  if (!navigation.hubFirst) return children();
  return <HubSidebar navigation={navigation}>{children}</HubSidebar>;
}

function HubSidebar({
  navigation,
  children,
}: {
  navigation: ReturnType<typeof useHubNavigation>;
  children: ThreadList;
}) {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const trigger = useRef<HTMLButtonElement>(null);
  const [saved, save] = useLocalStorage(DIRECT_OPEN_KEY, "closed", drawerState);
  const route = useThreadRouteTarget();
  const thread = useQuietThreadShell(route?.kind === "server" ? route.threadRef : null);
  const draft = useComposerDraftStore((store) =>
    route?.kind === "draft" ? store.getDraftSession(route.draftId) : null,
  );
  const isDirect = directThreadFilter(navigation.entries);
  const path = useLocation({ select: (location) => location.pathname });
  const [closedPath, setClosedPath] = useState<string | null>(null);
  if (closedPath !== null && closedPath !== path) setClosedPath(null);
  const reveal =
    navigation.entries.length > 0 &&
    ((draft !== null && isDirect({ ...draft, id: draft.threadId })) ||
      (thread !== null && isDirect(thread)));
  const open = saved === "open" || (reveal && closedPath !== path);
  const toggle = () => {
    save(open ? "closed" : "open");
    setClosedPath(open ? path : null);
    trigger.current?.focus();
  };
  const Chevron = open ? ChevronDownIcon : ChevronUpIcon;
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <StandupEntry />
      <SidebarHubSection navigation={navigation} />
      <div
        className={
          open ? "flex min-h-0 flex-[2] flex-col border-t border-sidebar-border" : "shrink-0"
        }
        onKeyDown={(event) => {
          if (
            open &&
            event.key === "Escape" &&
            !event.defaultPrevented &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            toggle();
          }
        }}
      >
        {open ? children(isDirect) : null}
        <div className="flex h-8 shrink-0 items-center border-y border-sidebar-border px-2">
          <button
            type="button"
            ref={trigger}
            aria-expanded={open}
            onClick={toggle}
            className="flex h-full min-w-0 flex-1 items-center gap-2 px-1 text-sm font-medium hover:text-sidebar-foreground"
          >
            <Chevron aria-hidden className="size-3.5" />
            <T>Direct threads</T>
          </button>
          {open ? (
            <Button
              variant="ghost-muted"
              size="xs"
              title={gt`Search all threads`}
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                openCommandPalette({ query: "" });
              }}
            >
              <SearchIcon aria-hidden />
              <T>All threads</T>
            </Button>
          ) : null}
        </div>
      </div>
      <SidebarChromeFooter isElectron={isElectron} />
    </>
  );
}
