import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { useGT } from "gt-react";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { setActivePreviewTab, useThreadPreviewState } from "~/previewStateStore";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { PreviewPanel } from "../preview/PreviewPanel";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import { Button } from "../ui/button";

export default function HubPreview(threadRef: ScopedThreadRef) {
  const gt = useGT();
  const settings = useEnvironmentSettings(threadRef.environmentId);
  const thread = useQuietThreadShell(threadRef);
  const project = useProject(
    thread ? scopeProjectRef(threadRef.environmentId, thread.projectId) : null,
  );
  const state = useThreadPreviewState(threadRef);
  const tabs = Object.values(state.sessions);
  return (
    <>
      {tabs.length > 1 ? (
        <div className="flex shrink-0 gap-1 overflow-x-auto border-b p-1">
          {tabs.map(({ tabId, navStatus }) => {
            const nav = state.desktopByTabId[tabId]?.navStatus ?? navStatus;
            const label = nav._tag === "Idle" ? gt`Browser` : nav.title || nav.url;
            return (
              <Button
                key={tabId}
                size="xs"
                variant={state.activeTabId === tabId ? "secondary" : "ghost"}
                aria-pressed={state.activeTabId === tabId}
                title={label}
                onClick={() => setActivePreviewTab(threadRef, tabId)}
              >
                <span className="max-w-36 truncate">{label}</span>
              </Button>
            );
          })}
        </div>
      ) : null}
      <PreviewPanel
        mode="embedded"
        threadRef={threadRef}
        configuredUrls={getConfiguredPreviewUrls(
          project ? resolveProjectScripts(settings, project) : undefined,
        )}
        visible
      />
    </>
  );
}
