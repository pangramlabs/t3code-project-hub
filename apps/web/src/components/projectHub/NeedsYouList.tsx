import type {
  ProjectHubHomePage,
  ProjectHubHomeQuestion,
  ScopedProjectRef,
} from "@t3tools/contracts";
import { T } from "gt-react";
import { Button } from "../ui/button";
import { HubHomeQuestion, type HubHome } from "./HubHomeQuestion";

export interface HomeRow {
  key: string;
  name: string;
  projectRef: ScopedProjectRef;
  hub: ProjectHubHomePage["hubs"][number] | undefined;
  retained: ProjectHubHomeQuestion[];
  ready: boolean;
}

export interface LaneProps {
  rows: HomeRow[];
  emptyScope: "none" | "all" | "window";
  more: (row: HomeRow, lane: "needs" | "motion") => void;
}

export function NeedsYouList({
  rows,
  home,
  emptyScope,
  more,
  retain,
}: LaneProps & {
  home: HubHome;
  retain: (row: HomeRow, question: ProjectHubHomeQuestion) => void;
}) {
  return (
    <section className="min-w-0">
      <h2 className="border-b pb-2 text-base font-semibold">
        <T>Needs you</T>
      </h2>
      <div className="divide-y">
        {rows.map((row) => {
          const questions = [...(row.hub?.needs ?? []), ...row.retained];
          if (!questions.length && !row.hub?.nextQ) return null;
          return (
            <div key={row.key} className="divide-y">
              {questions.map((question) => (
                <HubHomeQuestion
                  key={question.id}
                  home={home}
                  name={row.name}
                  projectRef={row.projectRef}
                  question={question}
                  missing={row.retained.includes(question)}
                  retain={() => retain(row, question)}
                />
              ))}
              {row.hub?.nextQ ? (
                <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs text-muted-foreground">
                  {row.name}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!row.ready}
                    onClick={() => more(row, "needs")}
                  >
                    <T>Older questions</T>
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {emptyScope !== "none" &&
      rows.every((row) => !row.hub?.needs.length && !row.retained.length) ? (
        <p className="py-3 text-sm text-muted-foreground">
          {emptyScope === "all" ? <T>No open questions</T> : <T>No open questions in these Hubs</T>}
        </p>
      ) : null}
    </section>
  );
}
