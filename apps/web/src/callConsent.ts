import { createCallConsentStore } from "@t3tools/client-runtime/project-hub-call";
import { useSyncExternalStore } from "react";
export const callConsent = createCallConsentStore(
  (key) => localStorage.getItem(key),
  (key, value) => localStorage.setItem(key, value),
);

function subscribe(listener: () => void) {
  const unsubscribe = callConsent.subscribe(listener);
  window.addEventListener("storage", listener);
  return () => {
    unsubscribe();
    window.removeEventListener("storage", listener);
  };
}
export function useCallConsent(id: string | null) {
  return useSyncExternalStore(subscribe, () => (id === null ? null : callConsent.get(id)));
}
