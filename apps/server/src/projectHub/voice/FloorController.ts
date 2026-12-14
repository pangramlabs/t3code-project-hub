import type { ProjectHubVoiceHubRef, ProjectId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectHubDb } from "../ProjectHubDb.ts";
import { ProjectHubStorageError } from "../ProjectHubErrors.ts";
import { sanitizeSpokenText } from "./ServerSpeechEngine.ts";

export interface FloorSpokenClause {
  readonly speaker: ProjectHubVoiceHubRef;
  readonly text: string;
}

export type FloorState =
  | {
      readonly kind: "open";
      readonly nextGeneration: number;
      readonly lastSpoken: FloorSpokenClause | null;
    }
  | {
      readonly kind: "answering";
      readonly speaker: ProjectHubVoiceHubRef;
      readonly turnId: string;
      readonly generation: number;
      readonly nextGeneration: number;
      readonly lastSpoken: FloorSpokenClause | null;
    };

export const INITIAL_FLOOR_STATE: FloorState = {
  kind: "open",
  nextGeneration: 1,
  lastSpoken: null,
};

export type FloorInput =
  | {
      readonly type: "user_utterance";
      readonly utteranceId: string;
      readonly text: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
    }
  | {
      readonly type: "repeat";
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
    }
  | {
      readonly type: "clause_spoken";
      readonly generation: number;
      readonly speaker: ProjectHubVoiceHubRef;
      readonly text: string;
    }
  | {
      readonly type: "turn_ended";
      readonly turnId: string;
      readonly generation: number;
      readonly reason: "done" | "interrupted" | "failed";
    }
  | {
      readonly type: "interrupt";
      readonly generation?: number | undefined;
    };

export type FloorEffect =
  | { readonly type: "cancel"; readonly generation: number }
  | {
      readonly type: "fetch_hub_status";
      readonly speaker: ProjectHubVoiceHubRef;
      readonly turnId: string;
      readonly generation: number;
      readonly utteranceText: string;
      readonly includeOutboxTitles: boolean;
    }
  | {
      readonly type: "speak_text";
      readonly speaker: ProjectHubVoiceHubRef;
      readonly turnId: string;
      readonly generation: number;
      readonly text: string;
    };

export interface FloorTransition {
  readonly state: FloorState;
  readonly effects: ReadonlyArray<FloorEffect>;
}

const NO_EFFECTS: ReadonlyArray<FloorEffect> = [];
const REPEAT_COMMAND_RE =
  /^(?:please\s+)?(?:repeat(?:\s+(?:that|the\s+last|last|please))?|say\s+that\s+again|could\s+you\s+repeat\s+that|what\s+did\s+you\s+say)[.?!,\s]*$/i;
const INBOX_ASK_RE =
  /\b(?:inbox|outbox|unread|questions?|notifications?|alerts?|waiting\s+on\s+me|needs?\s+(?:me|my|attention))\b/i;

function isRepeatUtterance(text: string): boolean {
  return REPEAT_COMMAND_RE.test(text.trim());
}

function asksAboutOutbox(text: string): boolean {
  return INBOX_ASK_RE.test(text);
}

function startAnswering(
  state: FloorState,
  speaker: ProjectHubVoiceHubRef,
  buildEffect: (turnId: string, generation: number) => FloorEffect,
): FloorTransition {
  const effects: Array<FloorEffect> = [];
  if (state.kind === "answering") {
    effects.push({ type: "cancel", generation: state.generation });
  }
  const generation = state.nextGeneration;
  const turnId = `turn-${generation}`;
  effects.push(buildEffect(turnId, generation));
  return {
    state: {
      kind: "answering",
      speaker,
      turnId,
      generation,
      nextGeneration: generation + 1,
      lastSpoken: state.lastSpoken,
    },
    effects,
  };
}

/**
 * Authoritative single-Hub (`open | answering`) floor reducer.
 * Extended in B7 with multi-Hub `round` scheduling without changing single-Hub transitions.
 */
export function reduceFloorState(state: FloorState, input: FloorInput): FloorTransition {
  switch (input.type) {
    case "repeat": {
      if (state.lastSpoken !== null) {
        const last = state.lastSpoken;
        return startAnswering(state, last.speaker, (turnId, generation) => ({
          type: "speak_text",
          speaker: last.speaker,
          turnId,
          generation,
          text: last.text,
        }));
      }
      const fallbackSpeaker = input.roster[0];
      if (fallbackSpeaker === undefined) {
        return { state, effects: NO_EFFECTS };
      }
      return startAnswering(state, fallbackSpeaker, (turnId, generation) => ({
        type: "speak_text",
        speaker: fallbackSpeaker,
        turnId,
        generation,
        text: "There is nothing to repeat yet.",
      }));
    }

    case "user_utterance": {
      const trimmed = input.text.trim();
      if (trimmed.length === 0) {
        return { state, effects: NO_EFFECTS };
      }
      if (isRepeatUtterance(trimmed)) {
        return reduceFloorState(state, { type: "repeat", roster: input.roster });
      }
      const target = input.roster[0];
      if (target === undefined) {
        return { state, effects: NO_EFFECTS };
      }
      const includeOutboxTitles = asksAboutOutbox(trimmed);
      return startAnswering(state, target, (turnId, generation) => ({
        type: "fetch_hub_status",
        speaker: target,
        turnId,
        generation,
        utteranceText: trimmed,
        includeOutboxTitles,
      }));
    }

    case "clause_spoken": {
      if (state.kind !== "answering" || state.generation !== input.generation) {
        return { state, effects: NO_EFFECTS };
      }
      const trimmed = input.text.trim();
      if (trimmed.length === 0) {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          ...state,
          lastSpoken: { speaker: input.speaker, text: trimmed },
        },
        effects: NO_EFFECTS,
      };
    }

    case "turn_ended": {
      if (
        state.kind !== "answering" ||
        state.generation !== input.generation ||
        state.turnId !== input.turnId
      ) {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          kind: "open",
          nextGeneration: state.nextGeneration,
          lastSpoken: state.lastSpoken,
        },
        effects: NO_EFFECTS,
      };
    }

    case "interrupt": {
      if (state.kind !== "answering") {
        return { state, effects: NO_EFFECTS };
      }
      if (input.generation !== undefined && input.generation < state.generation) {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          kind: "open",
          nextGeneration: state.nextGeneration,
          lastSpoken: state.lastSpoken,
        },
        effects: [{ type: "cancel", generation: state.generation }],
      };
    }
  }
}

export interface VoiceHubReadOnlyStatus {
  readonly hubName: string;
  readonly asOfIso: string;
  readonly inProgressCount: number;
  readonly inProgressTitles: ReadonlyArray<string>;
  readonly readyCount: number;
  readonly readyTitles: ReadonlyArray<string>;
  readonly unreadOutboxCount: number;
  /** Populated ONLY when the user explicitly asked about Inbox/Outbox items (never unsolicited). */
  readonly unreadOutboxTitles: ReadonlyArray<string>;
}

const MAX_SPOKEN_TITLES = 3;
const MAX_SPOKEN_TITLE_CHARS = 96;

function compactTitle(raw: string): string | null {
  const sanitized = sanitizeSpokenText(raw);
  if (sanitized.length === 0) return null;
  if (sanitized.length <= MAX_SPOKEN_TITLE_CHARS) return sanitized;
  return `${sanitized.slice(0, MAX_SPOKEN_TITLE_CHARS - 1).trimEnd()}…`;
}

function formatSpokenTimeUtc(iso: string): string {
  const parsed = DateTime.make(iso);
  if (Option.isNone(parsed)) return "now";
  const parts = DateTime.toPartsUtc(parsed.value);
  const hh = String(parts.hour).padStart(2, "0");
  const mm = String(parts.minute).padStart(2, "0");
  return `${hh}:${mm} UTC`;
}

function formatTitleList(titles: ReadonlyArray<string>): string {
  const clean = titles.map(compactTitle).filter((item): item is string => item !== null);
  if (clean.length === 0) return "";
  if (clean.length === 1) return clean[0]!;
  if (clean.length === 2) return `${clean[0]} and ${clean[1]}`;
  return `${clean.slice(0, -1).join(", ")}, and ${clean[clean.length - 1]}`;
}

export function formatReadOnlyHubStatusReply(status: VoiceHubReadOnlyStatus): string {
  const hubLabel = sanitizeSpokenText(status.hubName) || "This Hub";
  const timeLabel = formatSpokenTimeUtc(status.asOfIso);
  const parts: Array<string> = [];

  if (status.inProgressCount === 0) {
    parts.push(`As of ${timeLabel}, ${hubLabel} has no tasks in progress.`);
  } else {
    const noun = status.inProgressCount === 1 ? "task" : "tasks";
    const list = formatTitleList(status.inProgressTitles);
    parts.push(
      list.length > 0
        ? `As of ${timeLabel}, ${hubLabel} has ${status.inProgressCount} ${noun} in progress: ${list}.`
        : `As of ${timeLabel}, ${hubLabel} has ${status.inProgressCount} ${noun} in progress.`,
    );
  }

  if (status.readyCount > 0) {
    const noun = status.readyCount === 1 ? "task is" : "tasks are";
    const list = formatTitleList(status.readyTitles);
    parts.push(
      list.length > 0
        ? `${status.readyCount} ${noun} ready: ${list}.`
        : `${status.readyCount} ${noun} ready.`,
    );
  } else {
    parts.push("No tasks are waiting in ready.");
  }

  if (status.unreadOutboxCount > 0) {
    const noun = status.unreadOutboxCount === 1 ? "unread inbox item" : "unread inbox items";
    const outboxList = formatTitleList(status.unreadOutboxTitles);
    parts.push(
      outboxList.length > 0
        ? `You have ${status.unreadOutboxCount} ${noun}: ${outboxList}.`
        : `You have ${status.unreadOutboxCount} ${noun}.`,
    );
  } else {
    parts.push("Your inbox is clear.");
  }

  return parts.join(" ");
}

/**
 * Bounded, indexed, strictly read-only Hub status snapshot for voice replies.
 * Never mutates Hub state, never wakes the Coordinator, and never returns Outbox bodies or
 * unsolicited Outbox titles.
 */
export const readVoiceHubReadOnlyStatus = Effect.fn("FloorController.readVoiceHubReadOnlyStatus")(
  function* (
    sql: ProjectHubDb["Service"]["sql"],
    input: {
      readonly projectId: ProjectId;
      readonly hubName: string;
      readonly asOfIso: string;
      readonly includeOutboxTitles: boolean;
    },
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const enabled = yield* sql<{ readonly enabled: number }>`
            SELECT enabled FROM hub_projects
            WHERE project_id = ${input.projectId}
              AND enabled = 1
              AND handoff_tombstone_json IS NULL
            LIMIT 1
          `;
          if (enabled.length === 0) {
            return null;
          }

          const inProgressCountRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM hub_tasks INDEXED BY idx_hub_tasks_project_status
            WHERE project_id = ${input.projectId}
              AND status = 'claimed'
              AND lease_expires_at > ${input.asOfIso}
          `;
          const inProgressRows = yield* sql<{ readonly title: string }>`
            SELECT substr(title, 1, 160) AS title
            FROM hub_tasks INDEXED BY idx_hub_tasks_project_status
            WHERE project_id = ${input.projectId}
              AND status = 'claimed'
              AND lease_expires_at > ${input.asOfIso}
            ORDER BY priority ASC, seq ASC
            LIMIT ${MAX_SPOKEN_TITLES}
          `;

          const readyCountRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM hub_tasks INDEXED BY idx_hub_tasks_project_status
            WHERE project_id = ${input.projectId}
              AND status = 'ready'
          `;
          const readyRows = yield* sql<{ readonly title: string }>`
            SELECT substr(title, 1, 160) AS title
            FROM hub_tasks INDEXED BY idx_hub_tasks_project_status
            WHERE project_id = ${input.projectId}
              AND status = 'ready'
            ORDER BY priority ASC, seq ASC
            LIMIT ${MAX_SPOKEN_TITLES}
          `;

          const unreadCountRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM hub_outbox_messages INDEXED BY idx_hub_outbox_project_status
            WHERE project_id = ${input.projectId}
              AND status IN ('pending', 'delivered')
              AND answer_option_id IS NULL
              AND answered_at IS NULL
          `;

          const unreadTitleRows = input.includeOutboxTitles
            ? yield* sql<{ readonly title: string }>`
                SELECT substr(title, 1, 160) AS title
                FROM hub_outbox_messages INDEXED BY idx_hub_outbox_project_status
                WHERE project_id = ${input.projectId}
                  AND status IN ('pending', 'delivered')
                  AND answer_option_id IS NULL
                  AND answered_at IS NULL
                ORDER BY created_at DESC, id DESC
                LIMIT ${MAX_SPOKEN_TITLES}
              `
            : [];

          return {
            hubName: input.hubName,
            asOfIso: input.asOfIso,
            inProgressCount: Number(inProgressCountRows[0]?.count ?? 0),
            inProgressTitles: inProgressRows.map((row) => row.title),
            readyCount: Number(readyCountRows[0]?.count ?? 0),
            readyTitles: readyRows.map((row) => row.title),
            unreadOutboxCount: Number(unreadCountRows[0]?.count ?? 0),
            unreadOutboxTitles: unreadTitleRows.map((row) => row.title),
          } satisfies VoiceHubReadOnlyStatus;
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "voice.readHubStatus", cause }),
        ),
      );
  },
);
