import type { ProjectHubPrStack } from "@t3tools/contracts";
import { Plural, T, Var, useGT, useMessages } from "gt-react";
import { CheckIcon, CircleDotIcon, LayersIcon, XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { formatRelativeTime } from "~/timestampFormat";
import { Badge } from "../ui/badge";

interface PrStackDeckCardProps {
  stack: ProjectHubPrStack;
  selected: boolean;
  onSelect: () => void;
}

export function PrStackDeckCard({ stack, selected, onSelect }: PrStackDeckCardProps) {
  const gt = useGT();
  const resolveMessages = useMessages();
  const tip = stack.prs[0];
  if (!tip) return null;

  const layers = Math.min(3, Math.max(0, stack.size - 1));
  const relative = formatRelativeTime(stack.updatedAt, undefined, resolveMessages);

  const actionable = stack.needsRestack
    ? ({ variant: "warning", label: gt`Needs restack` } as const)
    : stack.reviewState === "changes_requested"
      ? ({ variant: "warning", label: gt`Changes requested` } as const)
      : stack.reviewState === "draft"
        ? ({ variant: "secondary", label: gt`Draft` } as const)
        : stack.reviewState === "approved"
          ? ({ variant: "success", label: gt`Approved` } as const)
          : null;

  return (
    <button
      type="button"
      data-layers={layers}
      data-testid={`pr-stack-card-${stack.stackKey}`}
      onClick={onSelect}
      className={cn(
        "group relative block w-full cursor-pointer text-left outline-none",
        layers === 1 && "pb-1.5",
        layers === 2 && "pb-2.5",
        layers === 3 && "pb-4",
      )}
    >
      <div
        className={cn(
          "relative z-10 rounded-lg border bg-card px-3.5 py-3 transition-[transform,border-color] duration-150 ease-out group-hover:-translate-y-0.5 group-hover:border-foreground/25 group-focus-visible:-translate-y-0.5 group-focus-visible:border-ring group-focus-visible:ring-2 group-focus-visible:ring-ring/40 group-focus-visible:ring-inset",
          selected && "border-foreground/60",
        )}
      >
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="truncate font-mono text-2xs text-muted-foreground">
            {stack.repoShort}
          </span>
          {stack.size > 1 ? (
            <Badge variant="secondary" size="sm">
              <LayersIcon aria-hidden />
              <span>
                <T>
                  <Plural
                    n={stack.size}
                    one={
                      <>
                        <Var>{stack.size}</Var> PR
                      </>
                    }
                  >
                    <Var>{stack.size}</Var> PRs
                  </Plural>
                </T>
                {stack.isBranching ? (
                  <>
                    {" · "}
                    <T>fork</T>
                  </>
                ) : null}
              </span>
            </Badge>
          ) : (
            <span className="shrink-0 font-mono text-2xs text-muted-foreground">#{tip.number}</span>
          )}
        </div>

        <p className="mb-1 line-clamp-2 min-h-9 text-sm leading-snug font-medium text-foreground">
          {tip.title}
        </p>

        <p className="mb-2.5 truncate font-mono text-2xs text-muted-foreground">
          #{tip.number} · {tip.headBranch}
        </p>

        <div className="flex items-center justify-between gap-2 border-t pt-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {stack.ciStatus === "failing" ? (
              <Badge variant="error" size="sm">
                <XIcon aria-hidden />
                <T>
                  <Var>{stack.ciFailingCount}</Var> failing
                </T>
              </Badge>
            ) : stack.ciStatus === "pending" ? (
              <Badge variant="warning" size="sm">
                <CircleDotIcon aria-hidden />
                <T>Running</T>
              </Badge>
            ) : stack.ciStatus === "passing" ? (
              <Badge variant="success" size="sm">
                <CheckIcon aria-hidden />
                {stack.size > 1 ? (
                  <span>
                    {stack.ciPassingCount}/{stack.size}
                  </span>
                ) : (
                  <T>Passing</T>
                )}
              </Badge>
            ) : null}
            {actionable ? (
              <Badge variant={actionable.variant} size="sm">
                {actionable.label}
              </Badge>
            ) : null}
          </div>
          {relative ? (
            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
              {relative.value}
            </span>
          ) : null}
        </div>
      </div>

      {layers >= 1 ? (
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-x-1.5 z-[3] h-5 rounded-lg border bg-card/75 transition-[transform,border-color] duration-150 ease-out group-hover:translate-y-0.5 group-hover:border-foreground/20",
            layers === 1 && "bottom-0",
            layers === 2 && "bottom-[5px]",
            layers === 3 && "bottom-[10px]",
          )}
        />
      ) : null}
      {layers >= 2 ? (
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-x-3 z-[2] h-5 rounded-lg border bg-card/55 transition-transform duration-150 ease-out group-hover:translate-y-1",
            layers === 2 && "bottom-0",
            layers === 3 && "bottom-[5px]",
          )}
        />
      ) : null}
      {layers >= 3 ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-4.5 bottom-0 z-[1] h-5 rounded-lg border bg-card/35 transition-transform duration-150 ease-out group-hover:translate-y-1.5"
        />
      ) : null}
    </button>
  );
}
