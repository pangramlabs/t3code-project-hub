import type { ProjectHubVoiceFallbackReason } from "@t3tools/contracts/projectHub";
import type * as Effect from "effect/Effect";

export interface CallLimits {
  minutes: number;
  usd: number;
}
type BudgetState =
  | { kind: "active"; spent: number; reserved: number }
  | { kind: "stopped"; reason: ProjectHubVoiceFallbackReason };

export class RealtimeBudget {
  private state: BudgetState = { kind: "active", spent: 0, reserved: 0 };
  private readonly started: number;
  constructor(started: number) {
    this.started = started;
  }
  reconnect() {
    if (this.state.kind === "active" && this.state.reserved > 1e-9) this.stop("metering");
  }
  get reason() {
    return this.state.kind === "stopped" ? this.state.reason : undefined;
  }
  stop(reason: ProjectHubVoiceFallbackReason) {
    this.state = { kind: "stopped", reason };
  }
  reserve(limit: CallLimits, amount: number, durationMs: number, now: number) {
    const s = this.state;
    if (s.kind === "stopped") return;
    if (
      now - this.started + durationMs > limit.minutes * 60000 ||
      s.spent + s.reserved + amount > limit.usd
    ) {
      this.stop("budget");
      return;
    }
    s.reserved += amount;
    let outstanding = true;
    return (cost = amount) => {
      if (!outstanding || s.kind !== "active" || this.state !== s) return;
      outstanding = false;
      s.reserved -= amount;
      s.spent += cost;
      if (!Number.isFinite(cost) || cost < 0 || cost > amount) this.stop("metering");
      else if (s.spent >= limit.usd) this.stop("budget");
    };
  }
}
export interface RealtimePlan {
  budget: RealtimeBudget;
  limits: Effect.Effect<CallLimits>;
}
export const realtimeCapabilities = {
  nativeTurnDetection: false,
  nativeBargeIn: true,
  voices: "single",
  engine: "openai-realtime",
} as const;
