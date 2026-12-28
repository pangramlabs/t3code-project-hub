import { callEngineDetail } from "@t3tools/client-runtime/project-hub-call";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { Button } from "~/components/ui/button";
import {
  type CoordinatorCallSnapshot,
  type StandupMember,
  endCoordinatorCall,
  resumeCoordinatorCall,
  toggleCoordinatorCallMute,
} from "./coordinatorCallStore";
export function CallControls({ snapshot }: { snapshot: CoordinatorCallSnapshot }) {
  const gt = useGT();
  return (
    <>
      <span className="text-xs">{callEngineDetail(snapshot.call, useMessages())}</span>
      {snapshot.target?.members ? (
        <StandupAutoRunControls members={snapshot.target.members} />
      ) : null}
      {snapshot.call.lifecycle.kind === "suspended" ? (
        <Button size="sm" onClick={() => void resumeCoordinatorCall()}>{gt`Resume`}</Button>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          aria-pressed={snapshot.call.localMuted}
          onClick={toggleCoordinatorCallMute}
        >
          {snapshot.call.localMuted ? gt`Unmute microphone` : gt`Mute microphone`}
        </Button>
      )}
      <Button
        size="sm"
        variant="destructive"
        onClick={() => void endCoordinatorCall()}
      >{gt`End voice call`}</Button>
    </>
  );
}
export function CallDock({ snapshot }: { snapshot: CoordinatorCallSnapshot }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { playback, lifecycle } = snapshot.call;
  const speaker =
    playback.kind === "playing"
      ? snapshot.target?.members?.find((m) => m.hubRef.projectId === playback.speaker.projectId)
      : null;
  return (
    <aside
      aria-label={gt`Active voice call dock`}
      className="fixed right-3 bottom-3 z-40 flex flex-wrap max-w-[calc(100vw-1.5rem)] items-center gap-2 rounded-lg border bg-background p-2 text-sm shadow-sm"
    >
      <span className="truncate">
        {lifecycle.kind === "suspended" ? gt`Paused` : (speaker?.hubName ?? gt`Standup`)}
      </span>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => void navigate({ to: "/standup" })}
      >{gt`Return`}</Button>
      <CallControls snapshot={snapshot} />
    </aside>
  );
}

export function VoiceAutoRunControl({
  environmentId,
  projectId,
  hubName,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  hubName?: string;
}) {
  const canUpdate = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const update = useAtomCommand(serverEnvironment.projectHubUpdateConfig);

  return (
    <Button
      size="xs"
      variant="outline"
      disabled={!canUpdate}
      onClick={() => void update({ environmentId, input: { projectId, voiceAutoRun: false } })}
    >
      {hubName && <span className="max-w-32 truncate">{hubName}</span>}
      <T>Auto-run on</T> · <T>Turn off</T>
    </Button>
  );
}

function StandupAutoRunControl({ member }: { member: StandupMember }) {
  const { environmentId, projectId } = member.hubRef;
  const live = useEnvironmentQuery(
    serverEnvironment.projectHubLive({ environmentId, input: { projectId } }),
  );
  return live.data?.status === "supported" && live.data.snapshot.config?.voiceAutoRun ? (
    <VoiceAutoRunControl {...member.hubRef} hubName={member.hubName} />
  ) : null;
}

export function StandupAutoRunControls({ members }: { members: readonly StandupMember[] }) {
  return members.map((member) => (
    <StandupAutoRunControl key={member.hubRef.projectId} member={member} />
  ));
}
