import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_COORDINATOR_THREAD_VIEW_MODE,
  type CoordinatorThreadViewMode,
} from "@t3tools/client-runtime/project-hub-coordinator-thread";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { useAtomCommand } from "./use-atom-command";

export function useCoordinatorThreadViewMode(): [
  CoordinatorThreadViewMode,
  (mode: CoordinatorThreadViewMode) => void,
] {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const mode = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.coordinatorThreadViewMode ?? DEFAULT_COORDINATOR_THREAD_VIEW_MODE)
    : DEFAULT_COORDINATOR_THREAD_VIEW_MODE;

  const setMode = (nextMode: CoordinatorThreadViewMode) => {
    if (nextMode === mode) return;
    void savePreferences({ coordinatorThreadViewMode: nextMode });
  };

  return [mode, setMode];
}
