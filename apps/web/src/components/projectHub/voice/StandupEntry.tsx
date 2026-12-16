import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import { standupChoicesAtom } from "./standupChoices";
export function StandupEntry() {
  const gt = useGT();
  return useAtomValue(standupChoicesAtom).length ? (
    <Link
      to="/standup"
      className="flex h-8 shrink-0 items-center gap-2 px-3 text-sm hover:bg-accent"
      activeProps={{ className: "bg-accent" }}
    >
      <AudioLinesIcon className="size-4" />
      {gt`Standup`}
    </Link>
  ) : null;
}
