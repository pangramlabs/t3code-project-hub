import { mSource, type M } from "gt-react-native";

import { DEFAULT_LOCALE } from "./locales";

export type MessageResolver = M;

let activeMessages: M = mSource;
export function setActiveMessages(messages: M) {
  activeMessages = messages;
}
let activeLocale = DEFAULT_LOCALE;

/** I18nProvider calls this once the locale's catalog is active. */
export function setActiveLocale(locale: string): void {
  activeLocale = locale;
}

export function getActiveLocale(): string {
  return activeLocale;
}

/**
 * Resolves a `msg()` message in the language on screen, at call time. For code outside React
 * (alerts, stores, notifications). Components use `useMessages()` so they re-render on a switch.
 * English when no I18nProvider is mounted, which is also all a unit test without one gets.
 */
export const m = ((message, values) => activeMessages(message, values)) as M;
