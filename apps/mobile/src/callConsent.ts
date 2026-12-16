import { createCallConsentStore } from "@t3tools/client-runtime/project-hub-call";
import { useSyncExternalStore } from "react";
import { File, Paths } from "expo-file-system";
export const callConsent = createCallConsentStore(
  (key) => new File(Paths.document, key).textSync(),
  (key, value) => new File(Paths.document, key).writeSync(value),
);

export function useCallConsent(id: string | null) {
  return useSyncExternalStore(callConsent.subscribe, () =>
    id === null ? null : callConsent.get(id),
  );
}
