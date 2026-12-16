import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "~/components/ui/menu";
import { AudioLinesIcon, EllipsisIcon, PinIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  type CoordinatorCallSnapshot,
  type StandupMember,
  standupCommand,
} from "./coordinatorCallStore";
const colors = [
  "bg-sky-500/15",
  "bg-violet-500/15",
  "bg-amber-500/15",
  "bg-teal-500/15",
  "bg-rose-500/15",
];
export function SpeakerTile({
  member,
  index,
  snapshot,
  onChange,
}: {
  member: StandupMember;
  index: number;
  snapshot: CoordinatorCallSnapshot;
  onChange: (solo: boolean) => void;
}) {
  const gt = useGT();
  const {
    hubRef: { environmentId, projectId },
    hubName,
    goal,
  } = member;
  const {
    target,
    call: { playback, lifecycle },
  } = snapshot;
  const live = lifecycle.kind === "live";
  const speaking = live && playback.kind === "playing" && playback.speaker.projectId === projectId;
  const muted = target?.excluded?.includes(projectId);
  const pinned = target?.pinned === projectId;
  return (
    <section className="flex min-w-0 flex-col items-center justify-center gap-2 border-b px-4 py-6 text-center">
      <div
        className={`relative grid size-16 place-items-center rounded-full text-xl font-semibold ${colors[index]} ${speaking ? "ring-2 ring-primary ring-offset-4 ring-offset-background" : ""}`}
      >
        {Array.from(hubName)[0]?.toUpperCase()}
        {pinned ? <PinIcon className="absolute -left-1 top-0 size-4" /> : null}
        {speaking ? (
          <AudioLinesIcon className="absolute -right-1 bottom-0 size-5 rounded-full bg-background" />
        ) : null}
      </div>
      <h2 className="mt-1 max-w-full truncate font-semibold">
        <Link
          to="/project-hub/$environmentId/$projectId"
          params={{ environmentId, projectId }}
          className="hover:underline"
        >
          {hubName}
        </Link>
      </h2>
      <p className="max-w-full truncate text-sm text-muted-foreground">{goal.split("\n")[0]}</p>
      <div className="min-h-10 max-w-full text-sm">
        {live
          ? snapshot.captions
              .filter((c) => c.projectId === projectId)
              .slice(-2)
              .map((c) => (
                <p key={c.id} className="line-clamp-2">
                  {c.text}
                </p>
              ))
          : null}
      </div>
      <div className="flex flex-wrap justify-center gap-1">
        <Button
          size="xs"
          variant={target?.addressed === projectId ? "secondary" : "ghost"}
          disabled={!live || muted}
          onClick={() => standupCommand({ type: "talk", projectId })}
        >{gt`Talk to`}</Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={!live}
          onClick={() => standupCommand({ type: muted ? "unmute" : "mute", projectId })}
        >
          {muted ? gt`Unmute` : gt`Mute`}
        </Button>
        <Menu>
          <MenuTrigger aria-label={gt`More`} render={<Button variant="ghost" size="icon-xs" />}>
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup>
            <MenuItem
              disabled={!live}
              onClick={() => standupCommand({ type: pinned ? "unpin" : "pin", projectId })}
            >
              {pinned ? gt`Unpin` : gt`Pin`}
            </MenuItem>
            <MenuItem onClick={() => onChange(true)}>{gt`One-to-one`}</MenuItem>
            <MenuItem onClick={() => onChange(false)}>{gt`Remove`}</MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </section>
  );
}
