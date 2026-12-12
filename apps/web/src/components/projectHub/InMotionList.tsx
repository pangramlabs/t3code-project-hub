import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { Button } from "../ui/button";
import type { LaneProps } from "./NeedsYouList";

export function InMotionList({ rows, emptyScope, more }: LaneProps) {
  return (
    <section className="min-w-0">
      <h2 className="border-b pb-2 text-base font-semibold">
        <T>In motion</T>
      </h2>
      <div className="divide-y">
        {rows.map((row) => {
          const { hub, key, name, projectRef } = row;
          if (!hub?.motion.length && !hub?.nextT) return null;
          if (!hub.motion.length) {
            return (
              <div
                key={key}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs text-muted-foreground"
              >
                {name}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!row.ready}
                  onClick={() => more(row, "motion")}
                >
                  <T>Older tasks</T>
                </Button>
              </div>
            );
          }
          return (
            <div key={key} className="py-3">
              <h3 className="text-xs font-medium text-muted-foreground">{name}</h3>
              <ul className="divide-y">
                {hub.motion.map((task) => (
                  <li key={task.id}>
                    <Link
                      to="/project-hub/$environmentId/$projectId"
                      params={projectRef}
                      search={{ tab: "board" }}
                      className="flex items-center justify-between gap-2 py-2 text-sm hover:underline"
                    >
                      <span>
                        <span className="sr-only">{name} </span>
                        {task.title}
                        {task.truncated ? "…" : null}
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                    </Link>
                  </li>
                ))}
              </ul>
              {hub.nextT ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!row.ready}
                  onClick={() => more(row, "motion")}
                >
                  <T>Older tasks</T>
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>
      {emptyScope !== "none" && rows.every((row) => !row.hub?.motion.length) ? (
        <p className="py-3 text-sm text-muted-foreground">
          {emptyScope === "all" ? <T>No active tasks</T> : <T>No active tasks in these Hubs</T>}
        </p>
      ) : null}
    </section>
  );
}
