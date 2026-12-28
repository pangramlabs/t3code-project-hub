import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { View } from "react-native";

import { ListChoiceRow } from "../../../../components/ui/ListChoiceRow";
import { cn } from "../../../../lib/cn";
import {
  DEFAULT_PROJECT_HUB_SPLIT_ORDER,
  type ProjectHubSplitOrder,
} from "../../../../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../../state/preferences";
import { useAtomCommand } from "../../../../state/use-atom-command";
import { SettingsSection } from "../../components/SettingsSection";

const SPLIT_ORDER_OPTIONS: ReadonlyArray<{
  readonly value: ProjectHubSplitOrder;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    value: "coordinator-left",
    label: msg("Coordinator on the left"),
    description: msg("Default · matches desktop"),
  },
  {
    value: "hub-left",
    label: msg("Hub on the left"),
    description: msg("Keeps the Coordinator and composer in right-thumb reach"),
  },
];

function SplitOrderPreview(props: {
  readonly order: ProjectHubSplitOrder;
  readonly selected: boolean;
}) {
  const coordinatorFirst = props.order === "coordinator-left";
  const coordinatorBlock = (
    <View
      className={cn(
        "flex-1 items-center justify-center rounded-[3px]",
        props.selected ? "bg-primary/25" : "bg-subtle-strong",
      )}
    >
      <View
        className={cn(
          "h-1 w-2.5 rounded-full",
          props.selected ? "bg-primary" : "bg-foreground-muted",
        )}
      />
    </View>
  );
  const hubBlock = (
    <View className="flex-1 justify-center gap-0.5 rounded-[3px] bg-subtle px-1">
      <View className="h-0.5 w-full rounded-full bg-foreground-muted/60" />
      <View className="h-0.5 w-2/3 rounded-full bg-foreground-muted/40" />
    </View>
  );

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className={cn(
        "h-7 w-10 flex-row gap-0.5 rounded-md border p-0.5",
        props.selected ? "border-primary bg-screen" : "border-border-subtle bg-screen",
      )}
    >
      {coordinatorFirst ? coordinatorBlock : hubBlock}
      <View className="w-px self-stretch bg-border-subtle" />
      {coordinatorFirst ? hubBlock : coordinatorBlock}
    </View>
  );
}

export function ProjectHubAppearanceSection() {
  const gt = useGT();
  const m = useMessages();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const selected = AsyncResult.isSuccess(preferences)
    ? (preferences.value.projectHubSplitOrder ?? DEFAULT_PROJECT_HUB_SPLIT_ORDER)
    : null;

  return (
    <SettingsSection title={gt`Project Hub`}>
      <View accessibilityRole="radiogroup">
        {SPLIT_ORDER_OPTIONS.map((option, index) => (
          <ListChoiceRow
            key={option.value}
            label={m(option.label)}
            description={m(option.description)}
            leading={
              <SplitOrderPreview order={option.value} selected={selected === option.value} />
            }
            selected={selected === option.value}
            separated={index > 0}
            disabled={selected === null}
            onPress={() => {
              void savePreferences({ projectHubSplitOrder: option.value });
            }}
          />
        ))}
      </View>
    </SettingsSection>
  );
}
