import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectHubVoiceConfirmAction,
  type ProjectHubVoiceHubRef,
  type ProjectOutboxMessage,
  type ProjectOutboxOption,
} from "@t3tools/contracts/projectHub";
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
      readonly kind: "round";
      readonly speaker: ProjectHubVoiceHubRef;
      readonly remaining: readonly ProjectHubVoiceHubRef[];
      readonly roundId: number;
      readonly turnId: string;
      readonly generation: number;
      readonly nextGeneration: number;
      readonly lastSpoken: FloorSpokenClause | null;
    }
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

export type VoiceUtteranceIntent = "repeat" | "status" | "confirm_attempt" | "action";

export type FloorInput =
  | { readonly type: "request_repeat"; readonly speaker: ProjectHubVoiceHubRef }
  | { readonly type: "skip"; readonly generation: number }
  | { readonly type: "exclude"; readonly projectId: ProjectId }
  | { readonly type: "round"; readonly roster: readonly ProjectHubVoiceHubRef[] }
  | {
      readonly type: "user_utterance";
      readonly utteranceId: string;
      readonly text: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly names?: ReadonlyMap<ProjectId, string>;
      readonly addressed?: ProjectId | undefined;
      readonly realtime?: boolean;
      readonly statusUnavailable?: boolean;
      readonly actionsEnabled?: boolean | undefined;
    }
  | {
      readonly type: "repeat";
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
    }
  | {
      readonly type: "confirmed_run_reply";
      readonly speaker: ProjectHubVoiceHubRef;
      readonly runId: string;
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
      readonly playedMs?: number;
      readonly clauseSeq?: number | undefined;
      readonly generation?: number | undefined;
    };

export type FloorEffect =
  | {
      readonly type: "round_line";
      readonly roundId: number;
      readonly generation: number;
      readonly turnId: string;
      readonly speaker: ProjectHubVoiceHubRef;
      readonly roster: readonly ProjectHubVoiceHubRef[];
    }
  | {
      readonly type: "cancel";
      readonly generation: number;
      readonly playedMs?: number;
      readonly clauseSeq?: number | undefined;
    }
  | {
      readonly type: "fetch_hub_status";
      readonly question?: string;
      readonly utteranceId?: string;
      readonly speaker: ProjectHubVoiceHubRef;
      readonly turnId: string;
      readonly generation: number;
    }
  | {
      readonly type: "propose_action";
      readonly speaker: ProjectHubVoiceHubRef;
      readonly utteranceId: string;
      readonly text: string;
      readonly turnId: string;
      readonly generation: number;
    }
  | {
      readonly type: "reject_spoken_confirm";
      readonly speaker: ProjectHubVoiceHubRef;
      readonly turnId: string;
      readonly generation: number;
    }
  | {
      readonly type: "follow_confirmed_run";
      readonly speaker: ProjectHubVoiceHubRef;
      readonly runId: string;
      readonly turnId: string;
      readonly generation: number;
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
const SPOKEN_CONFIRM_RE =
  /^(?:please\s+)?(?:yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|approve|approved|go\s+ahead|do\s+it|send\s+it|proceed|ship\s+it|sounds\s+good)(?:\s+(?:please|now|it|that))?[.?!,\s]*$/i;
const READ_ONLY_STATUS_RE =
  /^(?:(?:give\s+me\s+(?:a\s+)?|check\s+(?:the\s+)?|show\s+(?:me\s+)?(?:the\s+)?)?(?:quick\s+|current\s+)?(?:status(?:\s+update)?|standup|summary|catch\s*up|inbox(?:\s+count)?)|catch\s+me\s+up|how(?:'s|\s+is|\s+are)\s+(?:it|things|everything|the\s+hub|the\s+board|work|progress)(?:\s+(?:going|looking|doing))?|(?:what(?:'s|\s+is|\s+are)|any|do\s+i\s+have(?:\s+any)?|how\s+many)\s+(?:(?:the\s+)?(?:current\s+)?status|in\s+progress|running|active|ready|blocking|blockers?|shipped|happening|going\s+on|unread(?:\s+inbox|\s+outbox|\s+items?|\s+messages?)?|in\s+(?:my\s+|the\s+)?(?:inbox|outbox|queue|board)|tasks?(?:\s+(?:are\s+)?(?:ready|in\s+progress|running|claimed|blocked|waiting))?|inbox\s+items?))[.?!,\s]*$/i;

const OUTBOX_BARE_DIRECTIVE_RE =
  /^(?:please\s+)?(?:(?:answer|reply\s+to)(?:\s+(?:the\s+)?(?:(?:waiting|open|pending|hub|inbox|outbox)\s+)?(?:question|inbox\s+item|outbox\s+item|inbox|outbox|prompt))?(?:\s+(?:with|by\s+saying|saying|as|:))?|(?:pick|choose|select)\s+(?:an?\s+)?(?:option|choice|number)(?:\s*:)?)(?:\s+please)?[.?!,\s]*$/i;
const OUTBOX_EXPLICIT_QUESTION_RE =
  /^(?:please\s+)?(?:answer|reply\s+to)\s+(?:the\s+)?(?:(?:waiting|open|pending|hub|inbox|outbox)\s+)?(?:question|inbox\s+item|outbox\s+item|inbox|outbox|prompt)(?:\s+(?:with|by\s+saying|saying|as|:))?\s+(.+)$/i;
const OUTBOX_PICK_OPTION_RE =
  /^(?:please\s+)?(?:pick|choose|select)\s+(?:(?:option|choice|number)\s+(.+)|(?:the\s+)?([a-z]|\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(?:\s+(?:option|choice))?)[.?!,\s]*$/i;
const OUTBOX_SHORT_ANSWER_RE = /^(?:please\s+)?answer(?:\s+(?:with|as|:))?\s+(.+)$/i;

const OUTBOX_ORDINAL_TO_INDEX: Readonly<Record<string, number>> = {
  "1": 0,
  one: 0,
  first: 0,
  "2": 1,
  two: 1,
  second: 1,
  "3": 2,
  three: 2,
  third: 2,
  "4": 3,
  four: 3,
  fourth: 3,
  "5": 4,
  five: 4,
  fifth: 4,
  "6": 5,
  six: 5,
  sixth: 5,
};

const OUTBOX_NUMBER_WORD_SET = new Set<string>([
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
]);

export interface ParsedSpokenOutboxAnswer {
  readonly answerText: string;
  readonly allowFreeform: boolean;
}

export function parseSpokenOutboxAnswerDirective(text: string): ParsedSpokenOutboxAnswer | null {
  const trimmed = text.trim();
  if (OUTBOX_BARE_DIRECTIVE_RE.test(trimmed)) {
    return { answerText: "", allowFreeform: false };
  }
  const explicitMatch = OUTBOX_EXPLICIT_QUESTION_RE.exec(trimmed);
  if (explicitMatch !== null) {
    const answerText = explicitMatch[1]!.replace(/[.?!]+$/, "").trim();
    return answerText.length > 0
      ? { answerText, allowFreeform: true }
      : { answerText: "", allowFreeform: false };
  }
  const pickMatch = OUTBOX_PICK_OPTION_RE.exec(trimmed);
  if (pickMatch !== null) {
    const raw = (pickMatch[1] ?? pickMatch[2] ?? "").replace(/[.?!]+$/, "").trim();
    return raw.length > 0
      ? { answerText: raw, allowFreeform: false }
      : { answerText: "", allowFreeform: false };
  }
  const shortMatch = OUTBOX_SHORT_ANSWER_RE.exec(trimmed);
  if (shortMatch !== null) {
    const answerText = shortMatch[1]!.replace(/[.?!]+$/, "").trim();
    if (answerText.length > 0 && !/^me\b/i.test(answerText)) {
      return { answerText, allowFreeform: true };
    }
  }
  return null;
}

export function resolveSpokenOutboxAnswer(
  parsed: ParsedSpokenOutboxAnswer,
  item: Pick<ProjectOutboxMessage, "id" | "title" | "options" | "answerRevision">,
): {
  readonly action: Extract<ProjectHubVoiceConfirmAction, { readonly kind: "outbox_answer" }>;
  readonly summary: string;
  readonly answerLabel: string;
} | null {
  const options = item.options ?? [];
  if (options.length === 0) return null;
  const cleaned = parsed.answerText
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim();
  if (cleaned.length === 0) return null;

  const hasExplicitOptionQualifier =
    /^(?:the\s+)?(?:option|choice|number)\b/i.test(cleaned) ||
    /\b(?:option|choice)$/i.test(cleaned);
  const normalized = cleaned
    .replace(/^(?:the\s+)?(?:option|choice|number)\s+/i, "")
    .replace(/^the\s+/i, "")
    .replace(/\s+(?:option|choice)$/i, "")
    .replace(/[.?!,:;]+$/, "")
    .trim();
  if (normalized.length === 0) return null;
  const lower = normalized.toLowerCase();

  let matched: ProjectOutboxOption | undefined;
  const isSingleLetter = /^[a-z]$/.test(lower);
  const isIntegerOrWord = /^\d+$/.test(lower) || OUTBOX_NUMBER_WORD_SET.has(lower);
  if (isSingleLetter) {
    const idx = lower.charCodeAt(0) - 97;
    if (idx >= 0 && idx < options.length) {
      matched = options[idx];
    }
  }
  if (matched === undefined && Object.hasOwn(OUTBOX_ORDINAL_TO_INDEX, lower)) {
    const idx = OUTBOX_ORDINAL_TO_INDEX[lower]!;
    if (idx < options.length) {
      matched = options[idx];
    }
  }
  if (matched === undefined) {
    matched = options.find(
      (opt) => opt.id.trim().toLowerCase() === lower || opt.label.trim().toLowerCase() === lower,
    );
  }

  const expectedRevision = item.answerRevision ?? 0;
  const titlePrefix = item.title.trim();
  if (matched !== undefined) {
    return {
      action: {
        kind: "outbox_answer",
        messageId: item.id,
        optionId: matched.id,
        expectedRevision,
      },
      summary: titlePrefix ? `${titlePrefix}: ${matched.label}` : matched.label,
      answerLabel: matched.label,
    };
  }
  // Never fall back to free-form `__other__` for explicit option numbers, letters, or qualifiers.
  if (!parsed.allowFreeform || hasExplicitOptionQualifier || isSingleLetter || isIntegerOrWord) {
    return null;
  }
  return {
    action: {
      kind: "outbox_answer",
      messageId: item.id,
      optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
      expectedRevision,
      customText: cleaned,
    },
    summary: titlePrefix ? `${titlePrefix}: ${cleaned}` : cleaned,
    answerLabel: cleaned,
  };
}

function classifyVoiceUtterance(text: string): VoiceUtteranceIntent {
  const trimmed = text.trim();
  if (REPEAT_COMMAND_RE.test(trimmed)) return "repeat";
  if (SPOKEN_CONFIRM_RE.test(trimmed)) return "confirm_attempt";
  if (READ_ONLY_STATUS_RE.test(trimmed)) return "status";
  return "action";
}

function startAnswering(
  state: FloorState,
  speaker: ProjectHubVoiceHubRef,
  buildEffect: (turnId: string, generation: number) => FloorEffect,
): FloorTransition {
  const effects: Array<FloorEffect> = [];
  if (state.kind !== "open") {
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

function nextLine(
  state: FloorState,
  roster: readonly ProjectHubVoiceHubRef[],
  roundId: number,
  cancel: boolean,
): FloorTransition {
  const effects: FloorEffect[] =
    cancel && state.kind !== "open" ? [{ type: "cancel", generation: state.generation }] : [];
  const [speaker, ...remaining] = roster;
  const { nextGeneration: generation, lastSpoken } = state;
  if (!speaker) return { state: { kind: "open", nextGeneration: generation, lastSpoken }, effects };
  const turnId = `turn-${generation}`;
  effects.push({ type: "round_line", roundId, generation, turnId, speaker, roster });
  return {
    state: {
      kind: "round",
      speaker,
      remaining,
      roundId,
      generation,
      turnId,
      nextGeneration: generation + 1,
      lastSpoken,
    },
    effects,
  };
}

export function reduceFloorState(state: FloorState, input: FloorInput): FloorTransition {
  switch (input.type) {
    case "round":
      return nextLine(state, input.roster, state.nextGeneration, true);
    case "exclude": {
      if (state.kind === "open") return { state, effects: NO_EFFECTS };
      if (state.speaker.projectId === input.projectId)
        return state.kind === "round"
          ? nextLine(state, state.remaining, state.roundId, true)
          : reduceFloorState(state, { type: "interrupt" });
      return {
        state:
          state.kind === "round"
            ? {
                ...state,
                remaining: state.remaining.filter((h) => h.projectId !== input.projectId),
              }
            : state,
        effects: NO_EFFECTS,
      };
    }
    case "skip":
      if (state.kind === "answering" && state.generation === input.generation)
        return reduceFloorState(state, { type: "interrupt" });
      return state.kind === "round" && state.generation === input.generation
        ? nextLine(state, state.remaining, state.roundId, true)
        : { state, effects: NO_EFFECTS };
    case "request_repeat":
      return startAnswering(state, input.speaker, (turnId, generation) => ({
        type: "speak_text",
        speaker: input.speaker,
        turnId,
        generation,
        text: "Please repeat that request.",
      }));
    case "repeat": {
      if (
        state.lastSpoken !== null &&
        input.roster.some((h) => h.projectId === state.lastSpoken?.speaker.projectId)
      ) {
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
      let trimmed = input.text.trim();
      if (!trimmed) return { state, effects: NO_EFFECTS };
      if (/^all of you\b/i.test(trimmed))
        return reduceFloorState(state, { type: "round", roster: input.roster });
      const normalized = trimmed.toLowerCase();
      const matches = input.roster
        .flatMap((h) => {
          const name = input.names?.get(h.projectId)?.trim().toLowerCase();
          if (!name) return [];
          const first = name.split(/\s+/)[0]!;
          const aliases =
            /^(a|an|the|my|your|our|their|this|that|and|or|in|on|to|for|of|with)$/.test(first)
              ? [name]
              : [name, first];
          const alias = aliases.find(
            (a) => normalized.startsWith(a) && /^[\s,:.!?]|^$/.test(normalized.slice(a.length)),
          );
          return alias ? [{ h, alias }] : [];
        })
        .sort((a, b) => b.alias.length - a.alias.length);
      const match = matches[0];
      if (match) trimmed = trimmed.slice(match.alias.length).replace(/^[\s,:.!?]+/, "") || "status";
      const intent = classifyVoiceUtterance(trimmed);
      if (intent === "repeat") {
        return reduceFloorState(state, { type: "repeat", roster: input.roster });
      }
      const target =
        match?.h ?? input.roster.find((h) => h.projectId === input.addressed) ?? input.roster[0];
      if (target === undefined) {
        return { state, effects: NO_EFFECTS };
      }
      if (
        input.roster.length > 1 &&
        ((!match && !input.addressed) || (match && matches[1]?.alias === match.alias))
      )
        return startAnswering(state, target, (turnId, generation) => ({
          type: "speak_text",
          speaker: target,
          turnId,
          generation,
          text: "Which Hub? Say the full name or select a Hub.",
        }));
      const needsCoordinator =
        intent === "action" ||
        input.statusUnavailable ||
        (input.realtime && /block|shipped|waiting|queue/i.test(trimmed));
      if (
        input.realtime &&
        !input.actionsEnabled &&
        (needsCoordinator || intent === "confirm_attempt")
      )
        return startAnswering(state, target, (turnId, generation) => ({
          type: "speak_text",
          turnId,
          generation,
          speaker: target,
          text: "Please open this Hub to ask the Coordinator.",
        }));
      if (input.actionsEnabled === true) {
        if (intent === "confirm_attempt") {
          return startAnswering(state, target, (turnId, generation) => ({
            type: "reject_spoken_confirm",
            speaker: target,
            turnId,
            generation,
          }));
        }
        if (needsCoordinator) {
          return startAnswering(state, target, (turnId, generation) => ({
            type: "propose_action",
            speaker: target,
            utteranceId: input.utteranceId,
            text: trimmed,
            turnId,
            generation,
          }));
        }
      }
      return startAnswering(state, target, (turnId, generation) => ({
        type: "fetch_hub_status",
        ...(input.realtime ? { question: trimmed, utteranceId: input.utteranceId } : {}),
        speaker: target,
        turnId,
        generation,
      }));
    }

    case "confirmed_run_reply": {
      return startAnswering(state, input.speaker, (turnId, generation) => ({
        type: "follow_confirmed_run",
        speaker: input.speaker,
        runId: input.runId,
        turnId,
        generation,
      }));
    }

    case "clause_spoken": {
      if (state.kind === "open" || state.generation !== input.generation) {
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
        state.kind === "open" ||
        state.generation !== input.generation ||
        state.turnId !== input.turnId
      ) {
        return { state, effects: NO_EFFECTS };
      }
      if (state.kind === "round" && input.reason !== "interrupted")
        return nextLine(state, state.remaining, state.roundId, false);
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
      if (state.kind === "open") {
        if (input.generation !== undefined && input.playedMs !== undefined)
          return {
            state,
            effects: [
              {
                type: "cancel",
                generation: input.generation,
                playedMs: input.playedMs,
                clauseSeq: input.clauseSeq,
              },
            ],
          };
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
        effects: [
          {
            type: "cancel",
            generation: state.generation,
            ...(input.playedMs === undefined
              ? {}
              : { playedMs: input.playedMs, clauseSeq: input.clauseSeq }),
          },
        ],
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
}

const MAX_SPOKEN_TITLES = 3;
const MAX_SPOKEN_TITLE_CHARS = 96;

function compactTitle(raw: string): string | null {
  const sanitized = sanitizeSpokenText(raw);
  if (sanitized.length === 0) return null;
  if (sanitized.length <= MAX_SPOKEN_TITLE_CHARS) return sanitized;
  return `${sanitized.slice(0, MAX_SPOKEN_TITLE_CHARS - 1).trimEnd()}…`;
}

export const readRoundLines = Effect.fn("FloorController.readRoundLines")(function* (
  roster: readonly ProjectHubVoiceHubRef[],
  names: ReadonlyMap<ProjectId, string>,
  read: (speaker: ProjectHubVoiceHubRef) => Effect.Effect<VoiceHubReadOnlyStatus | null>,
) {
  const date = (yield* DateTime.now).pipe(DateTime.formatIso).slice(0, 10);
  const entries = yield* Effect.forEach(
    roster,
    (speaker) =>
      Effect.gen(function* () {
        const status = yield* read(speaker).pipe(
          Effect.timeout("2 seconds"),
          Effect.orElseSucceed(() => null),
        );
        const name =
          compactTitle(status?.hubName || names.get(speaker.projectId) || "Hub") ?? "Hub";
        const line = status
          ? `${name}, ${status.asOfIso.slice(0, 10)}: ${status.inProgressCount} in progress, ${status.readyCount} ready.`
          : `${name}, ${date}: unavailable.`;
        return [speaker.projectId, line] as const;
      }),
    { concurrency: 5 },
  );
  return new Map(entries);
});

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
    parts.push(
      `You have ${status.unreadOutboxCount} ${noun}. Open the Hub Inbox to review or answer.`,
    );
  } else {
    parts.push("Your inbox is clear.");
  }

  return parts.join(" ");
}

/**
 * Bounded, indexed, strictly read-only Hub status snapshot for voice replies.
 * Never mutates Hub state, never wakes the Coordinator, and speaks Outbox counts only
 * (never Outbox titles or bodies).
 */
export const readVoiceHubReadOnlyStatus = Effect.fn("FloorController.readVoiceHubReadOnlyStatus")(
  function* (
    sql: ProjectHubDb["Service"]["sql"],
    input: {
      readonly projectId: ProjectId;
      readonly hubName: string;
      readonly asOfIso: string;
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

          return {
            hubName: input.hubName,
            asOfIso: input.asOfIso,
            inProgressCount: Number(inProgressCountRows[0]?.count ?? 0),
            inProgressTitles: inProgressRows.map((row) => row.title),
            readyCount: Number(readyCountRows[0]?.count ?? 0),
            readyTitles: readyRows.map((row) => row.title),
            unreadOutboxCount: Number(unreadCountRows[0]?.count ?? 0),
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
