import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";
import { Button } from "~/components/ui/button";
import { CallControls } from "./CallDock";
import { SpeakerTile } from "./SpeakerTile";
import { standupChoicesAtom } from "./standupChoices";
import {
  type StandupMember,
  subscribeCoordinatorCall,
  getCoordinatorCallSnapshot,
  isCoordinatorCallActive,
  requestCoordinatorCall,
  standupCommand,
  interruptCoordinatorCallSpeaking,
} from "./coordinatorCallStore";
export function StandupRoom() {
  const gt = useGT();
  const choices = useAtomValue(standupChoicesAtom);
  const snapshot = useSyncExternalStore(subscribeCoordinatorCall, getCoordinatorCallSnapshot);
  const { target, call } = snapshot;
  const members = isCoordinatorCallActive(call) ? target?.members : undefined;
  const [selection, setSelection] = useState<readonly StandupMember[] | null>(null);
  const start = (group: readonly StandupMember[]) => {
    const first = group[0];
    if (!first) return;
    requestCoordinatorCall({
      hubRef: first.hubRef,
      hubName: first.hubName,
      environmentLabel:
        choices.find((c) => c.hubRef.environmentId === first.hubRef.environmentId)
          ?.environmentLabel ?? first.hubRef.environmentId,
      ...(group.length > 1 ? { members: group } : {}),
    });
    setSelection(null);
  };
  const playback = call.playback;
  return (
    <main className="flex h-full min-h-0 flex-1 flex-col overflow-auto scrollbar-gutter-both">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
        <h1 className="font-semibold">{gt`Standup`}</h1>
        {members ? <CallControls snapshot={snapshot} /> : null}
      </header>
      {selection ? (
        <div className="mx-auto my-auto w-full max-w-lg p-6">
          <h2 className="mb-4 font-medium">{gt`Choose 2–5 Hubs on one server`}</h2>
          {choices.map((c) => {
            const { environmentId, projectId } = c.hubRef;
            const checked = selection.some(
              (m) => m.hubRef.projectId === projectId && m.hubRef.environmentId === environmentId,
            );
            return (
              <label
                key={environmentId + projectId}
                className="flex items-center gap-3 border-b py-3 text-sm"
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={
                    !checked &&
                    (selection.length >= 5 ||
                      (!!selection[0] && selection[0].hubRef.environmentId !== environmentId))
                  }
                  onChange={() =>
                    setSelection(
                      checked
                        ? selection.filter((m) => m.hubRef.projectId !== projectId)
                        : [...selection, c],
                    )
                  }
                />
                {c.hubName}
                <span className="ml-auto truncate text-muted-foreground">{c.environmentLabel}</span>
              </label>
            );
          })}
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setSelection(null)}>{gt`Cancel`}</Button>
            <Button
              disabled={selection.length < 2}
              onClick={() => start(selection)}
            >{gt`Continue`}</Button>
          </div>
        </div>
      ) : members ? (
        <>
          <div className="grid flex-1 grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))]">
            {members.map((member, index) => (
              <SpeakerTile
                key={member.hubRef.projectId}
                member={member}
                index={index}
                snapshot={snapshot}
                onChange={(solo) => start(solo ? [member] : members.filter((m) => m !== member))}
              />
            ))}
          </div>
          <footer className="flex flex-wrap items-center justify-center gap-2 p-4">
            {call.lifecycle.kind === "suspended" ? (
              gt`Paused`
            ) : (
              <>
                <Button
                  disabled={
                    call.lifecycle.kind !== "live" || target?.excluded?.length === members.length
                  }
                  onClick={() => standupCommand({ type: "round" })}
                >{gt`All of you`}</Button>
                {playback.kind === "playing" ? (
                  <>
                    <Button
                      variant="secondary"
                      onClick={() =>
                        standupCommand({ type: "skip", generation: playback.generation })
                      }
                    >{gt`Skip`}</Button>
                    <Button
                      variant="secondary"
                      onClick={interruptCoordinatorCallSpeaking}
                    >{gt`Interrupt`}</Button>
                  </>
                ) : null}
              </>
            )}
            <Button variant="ghost" onClick={() => setSelection(members)}>{gt`Edit roster`}</Button>
          </footer>
        </>
      ) : (
        <div className="m-auto p-6">
          {choices.length ? (
            <Button onClick={() => setSelection([])}>{gt`Choose Hubs`}</Button>
          ) : (
            gt`Choose 2–5 Hubs on one server`
          )}
        </div>
      )}
    </main>
  );
}
