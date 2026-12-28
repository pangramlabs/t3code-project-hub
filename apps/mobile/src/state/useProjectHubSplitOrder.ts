import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import {
  DEFAULT_PROJECT_HUB_SPLIT_ORDER,
  type ProjectHubSplitOrder,
} from "../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { useAtomCommand } from "./use-atom-command";

export function useProjectHubSplitOrder(): [
  ProjectHubSplitOrder,
  (order: ProjectHubSplitOrder) => void,
] {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const order = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.projectHubSplitOrder ?? DEFAULT_PROJECT_HUB_SPLIT_ORDER)
    : DEFAULT_PROJECT_HUB_SPLIT_ORDER;

  const setOrder = (nextOrder: ProjectHubSplitOrder) => {
    if (nextOrder === order) return;
    void savePreferences({ projectHubSplitOrder: nextOrder });
  };

  return [order, setOrder];
}
