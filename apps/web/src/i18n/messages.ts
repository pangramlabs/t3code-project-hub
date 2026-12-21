import { mSource, type M, type Msg } from "gt-react";

export type MessageResolver = M;
export let m: M = mSource;
export function setActiveMessages(messages: M) {
  m = messages;
}

/** `T` as a constant table holds it: its `label` is still a `msg()` message for `m()` to resolve. */
export type Unresolved<T> = T extends unknown
  ? Omit<T, "label"> & { readonly label: string | Msg }
  : never;
