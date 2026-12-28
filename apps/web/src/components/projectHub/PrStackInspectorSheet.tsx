import type { ScopedPrStack } from "@t3tools/client-runtime/project-hub-pr-stacks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectHubPrStackItem } from "@t3tools/contracts/projectHub";
import { Link } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import {
  ArrowDownUpIcon,
  CheckIcon,
  CircleDotIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";

interface PrStackInspectorSheetProps {
  selected: {
    readonly scoped: ScopedPrStack;
    readonly groupLabel: string;
    readonly hubRef: ScopedProjectRef | null;
  } | null;
  onClose: () => void;
}

function PrStackRowLinkedThreads({
  environmentId,
  pr,
}: {
  environmentId: EnvironmentId;
  pr: ProjectHubPrStackItem;
}) {
  const query = useEnvironmentQuery(
    pullRequestEnvironment.linkedThreads({
      environmentId,
      input: {
        projectId: pr.primaryProjectId,
        host: pr.host,
        repository: pr.repository,
        number: pr.number,
      },
    }),
  );
  const threads = query.data?.threads ?? [];
  if (threads.length === 0) return null;

  return (
    <>
      {threads.slice(0, 2).map((thread) => (
        <Link
          key={thread.id}
          to="/$environmentId/$threadId"
          params={{ environmentId, threadId: thread.id }}
          className="inline-flex max-w-52 items-center gap-1 rounded-sm border px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <MessageSquareIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{thread.title || thread.id}</span>
        </Link>
      ))}
    </>
  );
}

export function PrStackInspectorSheet({ selected, onClose }: PrStackInspectorSheetProps) {
  const gt = useGT();
  const [order, setOrder] = useState<"tip-first" | "base-first">("tip-first");

  const stack = selected?.scoped.stack ?? null;
  const tip = stack?.prs[0] ?? null;
  const base = stack ? stack.prs[stack.prs.length - 1] : null;
  const orderedPrs = stack ? (order === "tip-first" ? stack.prs : stack.prs.toReversed()) : [];

  return (
    <Sheet
      open={selected !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetPopup side="right">
        {selected && stack && tip && base ? (
          <>
            <SheetHeader>
              <div className="flex items-center gap-2 pr-8">
                <Badge variant="secondary" size="sm">
                  {selected.groupLabel}
                </Badge>
                {selected.scoped.environmentLabel ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {selected.scoped.environmentLabel}
                  </span>
                ) : null}
              </div>
              <SheetTitle>
                {stack.size > 1 ? (
                  <T>
                    <Var>{stack.size}</Var>-PR Stack · #<Var>{base.number}</Var> → #
                    <Var>{tip.number}</Var>
                  </T>
                ) : (
                  <T>
                    PR #<Var>{tip.number}</Var>
                  </T>
                )}
              </SheetTitle>
              <SheetDescription>
                <span className="font-mono text-xs">{stack.repository}</span>
                {" · "}
                <T>
                  targeting{" "}
                  <code className="font-mono text-xs">
                    <Var>{stack.trunkBranch}</Var>
                  </code>
                </T>
                {stack.isBranching ? (
                  <>
                    {" · "}
                    <T>branching stack</T>
                  </>
                ) : null}
              </SheetDescription>
            </SheetHeader>

            <div className="flex flex-wrap items-center justify-between gap-2 border-y bg-muted/40 px-6 py-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {tip.graphiteUrl ? (
                  <Button
                    size="xs"
                    render={<a href={tip.graphiteUrl} target="_blank" rel="noreferrer" />}
                  >
                    <T>Open tip in Graphite</T>
                    <ExternalLinkIcon aria-hidden />
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  size="xs"
                  render={<a href={tip.url} target="_blank" rel="noreferrer" />}
                >
                  <span>GitHub</span>
                  <ExternalLinkIcon aria-hidden />
                </Button>
                {selected.hubRef ? (
                  <Button
                    variant="outline"
                    size="xs"
                    render={
                      <Link
                        to="/project-hub/$environmentId/$projectId"
                        params={selected.hubRef}
                        search={{ tab: "inbox" }}
                      />
                    }
                  >
                    <T>Open Hub</T>
                  </Button>
                ) : null}
              </div>
              {stack.size > 1 ? (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setOrder(order === "tip-first" ? "base-first" : "tip-first")}
                  title={gt`Toggle stack display order`}
                >
                  <ArrowDownUpIcon aria-hidden />
                  {order === "tip-first" ? <T>Tip first</T> : <T>Base first</T>}
                </Button>
              ) : null}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              {order === "base-first" ? (
                <div className="mb-3 flex items-center gap-2.5 text-xs text-muted-foreground">
                  <span className="flex w-5 justify-center">↳</span>
                  <code className="rounded border bg-muted/50 px-2 py-0.5 font-mono text-2xs text-foreground">
                    {stack.trunkBranch}
                  </code>
                  <span>
                    <T>trunk branch</T>
                  </span>
                </div>
              ) : null}

              <ol className="space-y-0">
                {orderedPrs.map((pr, index) => {
                  const total = stack.prs.length;
                  const stackPos = order === "tip-first" ? total - index : index + 1;
                  const isTip = stackPos === total && total > 1;
                  const isBase = stackPos === 1 && total > 1;
                  const dotTone = pr.isDraft
                    ? "bg-muted-foreground"
                    : pr.checksState === "failing"
                      ? "bg-destructive"
                      : pr.checksState === "pending"
                        ? "bg-warning"
                        : pr.checksState === "passing"
                          ? "bg-success"
                          : "bg-muted-foreground";

                  return (
                    <li
                      key={pr.number}
                      className={cn(
                        "relative grid grid-cols-[20px_minmax(0,1fr)] gap-2.5 pb-3.5",
                        pr.isForkBranch && "pl-3.5",
                      )}
                    >
                      <div className="relative flex flex-col items-center">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "z-10 mt-1.5 size-2.5 shrink-0 rounded-full ring-2 ring-popover",
                            dotTone,
                          )}
                        />
                        <span
                          aria-hidden="true"
                          className="absolute top-4 -bottom-2 w-px bg-border"
                        />
                      </div>

                      <div className="min-w-0 border-b pb-3">
                        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                            <span className="font-medium tabular-nums">
                              {stackPos}/{total}
                            </span>
                            {isTip ? (
                              <Badge variant="secondary" size="sm">
                                <T>Tip</T>
                              </Badge>
                            ) : null}
                            {isBase ? (
                              <Badge variant="info" size="sm">
                                <T>Base · merges first</T>
                              </Badge>
                            ) : null}
                            {pr.isForkBranch ? (
                              <Badge variant="outline" size="sm">
                                <T>Branch fork</T>
                              </Badge>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-1">
                            {pr.graphiteUrl ? (
                              <Button
                                variant="outline"
                                size="micro"
                                render={
                                  <a href={pr.graphiteUrl} target="_blank" rel="noreferrer" />
                                }
                              >
                                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Brand name stays English per 14_i18n.md */}
                                <span>Graphite</span>
                                <ExternalLinkIcon aria-hidden />
                              </Button>
                            ) : null}
                            <Button
                              variant="ghost"
                              size="micro"
                              render={<a href={pr.url} target="_blank" rel="noreferrer" />}
                            >
                              <span>GitHub</span>
                              <ExternalLinkIcon aria-hidden />
                            </Button>
                          </div>
                        </div>

                        <p className="mb-1 text-sm font-medium text-foreground">
                          <span className="mr-1.5 font-mono text-xs font-normal text-muted-foreground">
                            #{pr.number}
                          </span>
                          {pr.title}
                        </p>

                        <p className="mb-2 break-all font-mono text-2xs text-muted-foreground">
                          {pr.headBranch} → {pr.baseBranch}
                        </p>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {pr.checksState === "passing" ? (
                            <Badge variant="success" size="sm">
                              <CheckIcon aria-hidden />
                              <T>CI passing</T>
                            </Badge>
                          ) : pr.checksState === "failing" ? (
                            <Badge variant="error" size="sm">
                              <XIcon aria-hidden />
                              <T>CI failing</T>
                            </Badge>
                          ) : pr.checksState === "pending" ? (
                            <Badge variant="warning" size="sm">
                              <CircleDotIcon aria-hidden />
                              <T>CI running</T>
                            </Badge>
                          ) : null}

                          {pr.isDraft ? (
                            <Badge variant="secondary" size="sm">
                              <T>Draft</T>
                            </Badge>
                          ) : pr.reviewDecision === "approved" ? (
                            <Badge variant="success" size="sm">
                              <T>Approved</T>
                            </Badge>
                          ) : pr.reviewDecision === "changes-requested" ? (
                            <Badge variant="warning" size="sm">
                              <T>Changes requested</T>
                            </Badge>
                          ) : (
                            <Badge variant="secondary" size="sm">
                              <T>Needs review</T>
                            </Badge>
                          )}

                          {pr.mergeability === "conflicting" || pr.rebaseRequired ? (
                            <Badge variant="warning" size="sm">
                              <T>Needs restack</T>
                            </Badge>
                          ) : null}

                          <PrStackRowLinkedThreads
                            environmentId={selected.scoped.environmentId}
                            pr={pr}
                          />
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>

              {order === "tip-first" ? (
                <div className="mt-1 flex items-center gap-2.5 text-xs text-muted-foreground">
                  <span className="flex w-5 justify-center">↳</span>
                  <code className="rounded border bg-muted/50 px-2 py-0.5 font-mono text-2xs text-foreground">
                    {stack.trunkBranch}
                  </code>
                  <span>
                    <T>trunk branch</T>
                  </span>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}
