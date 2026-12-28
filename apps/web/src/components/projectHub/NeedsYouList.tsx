import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectHubHomePage, ProjectHubHomeQuestion } from "@t3tools/contracts/projectHub";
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

function NeedsYouPlaceholder() {
  return (
    <div aria-hidden="true" data-testid="needs-you-cold-placeholder" className="divide-y">
      {[0, 1].map((index) => (
        <div key={index} className="flex flex-col gap-2 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="h-3 w-28 rounded bg-muted-foreground/15" />
            <div className="h-3 w-16 rounded bg-muted-foreground/10" />
          </div>
          <div className="space-y-1.5">
            <div
              className={
                index === 0
                  ? "h-4 w-3/4 rounded bg-muted-foreground/15"
                  : "h-4 w-2/3 rounded bg-muted-foreground/15"
              }
            />
            <div
              className={
                index === 0
                  ? "h-3.5 w-11/12 rounded bg-muted-foreground/10"
                  : "h-3.5 w-5/6 rounded bg-muted-foreground/10"
              }
            />
          </div>
          <div className="flex gap-1.5 pt-0.5">
            <div className="h-7 w-20 rounded-md bg-muted-foreground/10" />
            <div className="h-7 w-16 rounded-md bg-muted-foreground/10" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function NeedsYouList({
  rows,
  home,
  emptyScope,
  coldLoading = false,
  more,
  retain,
}: LaneProps & {
  home: HubHome;
  coldLoading?: boolean;
  retain: (row: HomeRow, question: ProjectHubHomeQuestion) => void;
}) {
  const hasQuestions = rows.some((row) =>
    Boolean(row.hub?.needs.length || row.hub?.nextQ || row.retained.length),
  );
  return (
    <section className="min-w-0">
      <h2 className="border-b pb-2 text-base font-semibold">
        <T>Needs you</T>
      </h2>
      {coldLoading && !hasQuestions ? <NeedsYouPlaceholder /> : null}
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
