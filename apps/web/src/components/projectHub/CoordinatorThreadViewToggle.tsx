import {
  isCoordinatorThreadViewMode,
  type CoordinatorThreadViewMode,
} from "@t3tools/client-runtime/project-hub-coordinator-thread";
import { ActivityIcon, UserIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

export function CoordinatorThreadViewToggle(props: {
  readonly mode: CoordinatorThreadViewMode;
  readonly onChange: (mode: CoordinatorThreadViewMode) => void;
}) {
  const gt = useGT();
  const forMe = (
    <T context="Coordinator thread view filter option showing only user-facing activity">For me</T>
  );
  const allActivity = (
    <T context="Coordinator thread view filter option showing all activity">All activity</T>
  );
  return (
    <ToggleGroup
      aria-label={gt`Coordinator activity filter`}
      variant="segmented"
      value={[props.mode]}
      data-testid="coordinator-view-filter"
      data-coordinator-view-mode={props.mode}
      onValueChange={(next) => {
        const value = next[0];
        if (isCoordinatorThreadViewMode(value)) {
          props.onChange(value);
        }
      }}
    >
      <SharedTooltipTrigger render={<Toggle value="for_me" />} label={forMe}>
        <UserIcon aria-hidden="true" className="hidden @max-[29rem]/hub:block" />
        <span className="@max-[29rem]/hub:sr-only">{forMe}</span>
      </SharedTooltipTrigger>
      <SharedTooltipTrigger render={<Toggle value="all" />} label={allActivity}>
        <ActivityIcon aria-hidden="true" className="hidden @max-[29rem]/hub:block" />
        <span className="@max-[29rem]/hub:sr-only">{allActivity}</span>
      </SharedTooltipTrigger>
    </ToggleGroup>
  );
}
