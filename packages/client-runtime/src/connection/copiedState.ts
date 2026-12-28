import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export interface CopiedStateNotice {
  readonly title: string;
  readonly description: string;
}

/**
 * Says that a host runs on a database copied from another server, so it starts no automatic work.
 * Web shows it as a composer banner, mobile in the environment's connection row.
 */
export function copiedStateNotice(
  hostLabel: string,
  copiedFrom: EnvironmentId | undefined,
  resolve: M = mSource,
): CopiedStateNotice | null {
  if (copiedFrom === undefined) return null;
  return {
    title: resolve(
      msg`${{ host: hostLabel }} is running on copied state; automatic work is paused`,
    ),
    description: resolve(
      msg`Its database came from another server, so it resumes nothing it inherited. If this is the real server, restart it with ${{ variable: "T3CODE_ADOPT_COPIED_STATE=1" }} to adopt the state.`,
    ),
  };
}
