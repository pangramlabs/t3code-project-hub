// oxlint-disable effecttsgo/global-timers -- One trailing invalidation per visible environment outside Effect.
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import {
  MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  ProjectHubHomeInput,
  type ProjectHubHomePage,
  type ProjectHubOutboxAnswerInput,
  ProjectHubRequestError,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { outboxAnswerStaleCode } from "./projectHubOutboxQuestions.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

type Ref = { environmentId: EnvironmentId; projectId: ProjectId };
type Target = Ref & { messageId: string; answerRevision: number };
type Lane = "needs" | "motion";
type Page = ProjectHubHomePage;
type Grant = { kind: "granted"; epoch: string; online: boolean; operate: boolean };
export type ProjectHubHomeAccess = Grant | { kind: "unknown" } | { kind: "revoked" };
type Draft = { revision: number; draft: string };
type Answer = ProjectHubOutboxAnswerInput & { expectedRevision: number };
type PageState =
  | { kind: "idle" }
  | { kind: "loading"; requestKey: string; page?: Page }
  | { kind: "ready"; page: Page }
  | { kind: "stale"; page: Page; reason: "changed" | "offline" | "failed" }
  | { kind: "failed"; reason: "offline" | "failed" };
type AnswerState =
  | { kind: "idle" }
  | ({ kind: "editing" | "stale" | "uncertain" } & Draft)
  | { kind: "sending"; input: Answer; draft: string }
  | { kind: "acknowledged"; receipt: ProjectOutboxMessage };

interface Bindings {
  watchAccess(id: EnvironmentId, update: (access: ProjectHubHomeAccess) => void): () => void;
  watchSummaries(id: EnvironmentId, invalidate: () => void): () => void;
  read(id: EnvironmentId, input: ProjectHubHomeInput): Promise<AtomCommandResult<Page, unknown>>;
  answer(
    id: EnvironmentId,
    input: Answer,
  ): Promise<AtomCommandResult<ProjectOutboxMessage, unknown>>;
}

export function supportsProjectHubHome(caps?: ExecutionEnvironmentCapabilities) {
  return caps?.projectHub === true && caps.projectHubHomeV1 === true;
}

const FENCE_LINE = /^\s*(?:`{3,}|~{3,})/;
const HR_LINE = /^\s*(?:[-*_]\s*){3,}$/;
const BLOCK_PREFIX = /^\s{0,3}(?:>\s*)+|^\s{0,3}#{1,6}\s+|^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/;
const TRAILING_HEADING_HASHES = /\s+#+\s*$/;

export function formatHomeBodyPreview(text: string): string {
  if (!text) return "";
  const lines: string[] = [];
  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (FENCE_LINE.test(rawLine) || HR_LINE.test(rawLine)) continue;
    let line = rawLine.replace(/\u0000/g, "");
    let prev: string;
    do {
      prev = line;
      line = line.replace(BLOCK_PREFIX, "");
    } while (line !== prev);
    const codeSpans: string[] = [];
    const stashCode = (_match: string, code: string) => {
      const index = codeSpans.push(code) - 1;
      return `\u0000${index}\u0000`;
    };
    line = line
      .replace(TRAILING_HEADING_HASHES, "")
      .replace(/`{2,}([^`\n]+)`{2,}/g, stashCode)
      .replace(/`([^`\n]+)`/g, stashCode)
      .replace(/`([^`\n]+)$/g, stashCode)
      .replace(/!\[([^\]]*)\]\((?:[^()\n]|\([^)\n]*\))*(?:\)|$)/g, "$1")
      .replace(/\[([^\]]+)\]\((?:[^()\n]|\([^)\n]*\))*(?:\)|$)/g, "$1")
      .replace(/\*\*([^\n]+?)\*\*/g, "$1")
      .replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, "$1")
      .replace(/~~([^~\n]+)~~/g, "$1")
      .replace(/\*([^\s*](?:[^*\n]*[^\s*])?)\*/g, "$1")
      .replace(/(?<!\w)_([^\s_](?:[^_\n]*[^\s_])?)_(?!\w)/g, "$1")
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .replace(/\u0000(\d+)\u0000/g, (_match, index) => codeSpans[Number(index)] ?? "")
      .replace(/[ \t]+/g, " ")
      .trim();
    if (line) lines.push(line);
  }
  return lines.join("\n");
}

const key = ({ projectId, messageId }: Target) => JSON.stringify([projectId, messageId]);
const isDenied = Schema.is(EnvironmentAuthorizationError);
const isRejected = Schema.is(ProjectHubRequestError);
const isInput = Schema.is(ProjectHubHomeInput);
const idle = { kind: "idle" } as const;

function replaceLane(page: Page, reply: Page, projectId: ProjectId, lane: Lane): Page {
  const row = reply.hubs.find((h) => h.projectId === projectId);
  return {
    ...page,
    hubs: page.hubs.flatMap((h) => {
      if (h.projectId !== projectId) return [h];
      if (!row) return [];
      return [
        lane === "needs"
          ? { ...h, needs: row.needs, nextQ: row.nextQ }
          : { ...h, motion: row.motion, nextT: row.nextT },
      ];
    }),
  };
}

function retainPageForProjects(
  prevPage: Page | undefined,
  prevRequestedProjects: ReadonlySet<ProjectId>,
  nextProjects: readonly ProjectId[],
): Page | undefined {
  if (!prevPage) return undefined;
  const nextSet = new Set(nextProjects);
  let overlaps = false;
  for (const projectId of nextSet) {
    if (prevRequestedProjects.has(projectId)) {
      overlaps = true;
      break;
    }
  }
  if (!overlaps) return undefined;
  return {
    ...prevPage,
    hubs: prevPage.hubs.filter((h) => nextSet.has(h.projectId)),
  };
}

export function createProjectHubHome(bindings: Bindings) {
  const hosts = new Map<EnvironmentId, ReturnType<typeof mount>>();
  const answerStores = new Map<
    EnvironmentId,
    { epoch: string | undefined; entries: Map<string, AnswerState> }
  >();
  const pageCache = new Map<
    EnvironmentId,
    { epoch: string; requestedProjects: ReadonlySet<ProjectId>; page: Page }
  >();
  function answersFor(id: EnvironmentId) {
    let store = answerStores.get(id);
    if (!store) {
      store = { epoch: undefined, entries: new Map() };
      answerStores.set(id, store);
    }
    return store;
  }
  const listeners = new Set<() => void>();
  let version = 0;
  function changed() {
    version++;
    for (const listener of listeners) listener();
  }

  let active = 0;
  const queue = new Map<EnvironmentId, () => Promise<void>>();
  function drain() {
    for (const [id, run] of queue) {
      if (active === 2) return;
      queue.delete(id);
      active++;
      void run().finally(() => {
        active--;
        drain();
      });
    }
  }

  function mount(id: EnvironmentId, projects: ProjectId[]) {
    const head = () => ({ hubs: projects.map((projectId) => ({ projectId })) });
    const answerStore = answersFor(id);
    const answers = answerStore.entries;
    let access: Grant | undefined;
    let state: PageState = idle;
    let loadedProjects = new Set<ProjectId>();
    let depth: "head" | "more" = "head";
    let stopSummaries: (() => void) | undefined;
    let trailing: ReturnType<typeof setTimeout> | "afterRead" | "afterSend" | undefined;
    let refreshAfter = 0;
    const page = () => ("page" in state ? state.page : undefined);
    function update(next: PageState) {
      state = next;
      changed();
    }
    function cancel() {
      if (trailing !== "afterRead" && trailing !== "afterSend") clearTimeout(trailing);
      trailing = undefined;
      queue.delete(id);
    }
    function reset(clearSession = true) {
      cancel();
      stopSummaries?.();
      stopSummaries = undefined;
      access = undefined;
      loadedProjects = new Set();
      if (clearSession) {
        answers.clear();
        answerStore.epoch = undefined;
        pageCache.delete(id);
      }
      update(idle);
    }
    function stale(reason: "offline" | "changed" | "failed") {
      const current = page();
      if (current) update({ kind: "stale", page: current, reason });
      else if (reason !== "changed") update({ kind: "failed", reason });
    }

    const sendingAnswer = () => Array.from(answers.values()).some((a) => a.kind === "sending");
    function load(input: ProjectHubHomeInput = head(), lane?: Lane) {
      if (!access?.online) return;
      cancel();
      if (sendingAnswer()) {
        trailing = "afterSend";
        return;
      }
      const epoch = access.epoch;
      depth = lane ? "more" : "head";
      const previous = page();
      const loading: PageState = {
        kind: "loading",
        requestKey: JSON.stringify([id, epoch, input]),
        ...(previous && { page: previous }),
      };
      update(loading);
      queue.set(id, async () => {
        if (!lane) refreshAfter = performance.now() + 2000;
        const result = await bindings.read(id, { ...input, inlineTruncated: true });
        if (state !== loading) return;
        const invalidated = trailing === "afterRead";
        if (invalidated) trailing = undefined;
        if (result._tag === "Failure") {
          if (isDenied(Cause.squash(result.cause))) reset();
          else stale("failed");
          return;
        }
        if (!lane) {
          for (const [k, v] of answers) if (v.kind === "acknowledged") answers.delete(k);
        }
        const nextPage =
          lane && previous
            ? replaceLane(previous, result.value, input.hubs[0]!.projectId, lane)
            : result.value;
        if (!lane) {
          loadedProjects = new Set(input.hubs.map((h) => h.projectId));
        }
        pageCache.set(id, {
          epoch,
          requestedProjects: new Set(loadedProjects),
          page: nextPage,
        });
        update({
          kind: "ready",
          page: nextPage,
        });
        if (invalidated) invalidate();
      });
      drain();
    }

    function invalidate() {
      if (!access?.online || trailing !== undefined || queue.has(id)) return;
      if (state.kind === "loading") {
        trailing = "afterRead";
        return;
      }
      if (depth === "more") return stale("changed");
      const delay = refreshAfter - performance.now();
      if (delay <= 0) load();
      else trailing = setTimeout(() => load(), delay);
    }

    const stopAccess = bindings.watchAccess(id, (next) => {
      if (next.kind === "revoked") return reset(true);
      if (next.kind === "unknown") {
        if (access) access = { ...access, online: false };
        cancel();
        return stale("offline");
      }
      if (answerStore.epoch !== undefined && answerStore.epoch !== next.epoch) reset(true);
      const cached = pageCache.get(id);
      if (cached && cached.epoch !== next.epoch) pageCache.delete(id);
      answerStore.epoch = next.epoch;
      const reconnect = !access?.online;
      if (!next.operate) answers.clear();
      access = next;
      let hydrated = false;
      if (!page()) {
        const entry = pageCache.get(id);
        if (entry && entry.epoch === next.epoch) {
          const retained = retainPageForProjects(entry.page, entry.requestedProjects, projects);
          if (retained) {
            loadedProjects = new Set(
              projects.filter((projectId) => entry.requestedProjects.has(projectId)),
            );
            state = {
              kind: "stale",
              page: retained,
              reason: next.online ? "changed" : "offline",
            };
            hydrated = true;
          }
        }
      }
      if (!next.online) {
        cancel();
        stale("offline");
      } else if (reconnect) {
        stopSummaries ??= bindings.watchSummaries(id, invalidate);
        if (depth === "more" && page()) stale("changed");
        else {
          const prev = state;
          load();
          if (hydrated && state === prev) changed();
        }
      } else if (trailing === "afterSend" && !sendingAnswer()) load();
      else changed();
    });

    function more(projectId: ProjectId, lane: Lane) {
      if (state.kind !== "ready" || sendingAnswer()) return;
      const hub = state.page.hubs.find((h) => h.projectId === projectId);
      if (lane === "needs" && hub?.nextQ) load({ hubs: [{ projectId, afterQ: hub.nextQ }] }, lane);
      if (lane === "motion" && hub?.nextT) load({ hubs: [{ projectId, afterT: hub.nextT }] }, lane);
    }

    function editable(target: Target) {
      if (!access?.operate || !projects.includes(target.projectId)) return;
      const current = answers.get(key(target));
      if (current && (current.kind !== "editing" || current.revision !== target.answerRevision))
        return;
      const question = page()
        ?.hubs.find((h) => h.projectId === target.projectId)
        ?.needs.find((q) => q.id === target.messageId);
      if (question?.action.kind !== "inline" || question.answerRevision !== target.answerRevision)
        return;
      return {
        revision: question.answerRevision,
        draft: current?.draft ?? "",
        options: question.action.options,
      };
    }
    function edit(target: Target, draft: string) {
      const row = editable(target);
      if (!row) return;
      answers.set(key(target), { kind: "editing", revision: row.revision, draft });
      changed();
    }

    function sendable(target: Target) {
      if (access?.online && state.kind === "ready") return editable(target);
    }
    async function send(target: Target, optionId: string) {
      const row = sendable(target);
      if (!row) return;
      const { revision, draft, options } = row;
      const k = key(target);
      const custom = optionId === PROJECT_OUTBOX_OTHER_OPTION_ID;
      const customText = draft.trim();
      if (
        custom
          ? !customText || customText.length > MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS
          : !options.some((o) => o.id === optionId)
      )
        return;
      const input = Object.freeze({
        projectId: target.projectId,
        messageId: target.messageId,
        optionId,
        expectedRevision: revision,
        answerChannel: "in_app" as const,
        ...(custom && { customText }),
      });
      const sending = { kind: "sending", input, draft } as const;
      answers.set(k, sending);
      changed();
      const result = await bindings.answer(id, input);
      if (answers.get(k) !== sending) return;
      const liveHost = hosts.get(id);
      if (result._tag === "Success") {
        answers.set(k, { kind: "acknowledged", receipt: result.value });
        liveHost?.refresh();
      } else if (outboxAnswerStaleCode(result.cause)) {
        answers.set(k, { kind: "stale", revision, draft });
        liveHost?.refresh();
      } else {
        const error = Cause.squash(result.cause);
        const rejected = isRejected(error) || isDenied(error);
        answers.set(k, { kind: rejected ? "editing" : "uncertain", revision, draft });
        if (trailing === "afterSend") liveHost?.refresh();
      }
      changed();
    }
    return {
      setProjects(next: ProjectId[]) {
        if (JSON.stringify(next) === JSON.stringify(projects)) return;
        const retained = retainPageForProjects(page(), loadedProjects, next);
        loadedProjects = retained
          ? new Set(next.filter((projectId) => loadedProjects.has(projectId)))
          : new Set();
        projects = next;
        depth = "head";
        cancel();
        if (!access?.online) {
          if (retained) update({ kind: "stale", page: retained, reason: "offline" });
          else update(access ? { kind: "failed", reason: "offline" } : idle);
          return;
        }
        state = retained ? { kind: "stale", page: retained, reason: "changed" } : idle;
        const prev = state;
        load();
        if (state === prev) changed();
      },
      answers,
      state: () => state,
      editable,
      sendable,
      edit,
      send,
      more,
      refresh: () => load(),
      focus: invalidate,
      dispose() {
        stopAccess();
        reset(false);
      },
    };
  }

  function show(refs: readonly Ref[], offset = 0) {
    const groups = new Map<EnvironmentId, ProjectId[]>();
    for (const { environmentId, projectId } of refs.slice(offset, offset + 8)) {
      if (!isInput({ hubs: [{ projectId }] })) continue;
      const ids = groups.get(environmentId) ?? [];
      if (!ids.includes(projectId)) ids.push(projectId);
      groups.set(environmentId, ids);
    }
    for (const [id, host] of hosts) {
      if (groups.has(id)) continue;
      hosts.delete(id);
      host.dispose();
    }
    for (const [id, ids] of groups) {
      const host = hosts.get(id);
      if (host) host.setProjects(ids);
      else {
        hosts.set(id, mount(id, ids));
        changed();
      }
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => version,
    show,
    page: (id: EnvironmentId): PageState => hosts.get(id)?.state() ?? idle,
    focus: () => hosts.forEach((host) => host.focus()),
    refresh: (id: EnvironmentId) => hosts.get(id)?.refresh(),
    more: (ref: Ref, lane: Lane) => hosts.get(ref.environmentId)?.more(ref.projectId, lane),
    canEdit: (target: Target) => hosts.get(target.environmentId)?.editable(target) !== undefined,
    canAnswer: (target: Target) => hosts.get(target.environmentId)?.sendable(target) !== undefined,
    answer: (target: Target): AnswerState =>
      answerStores.get(target.environmentId)?.entries.get(key(target)) ?? idle,
    edit: (target: Target, draft: string) => hosts.get(target.environmentId)?.edit(target, draft),
    send: (target: Target, optionId: string) =>
      hosts.get(target.environmentId)?.send(target, optionId),
    discardAfterReview(target: Target) {
      const answers = answerStores.get(target.environmentId)?.entries;
      if (answers?.get(key(target))?.kind !== "sending" && answers?.delete(key(target))) changed();
    },
    dispose() {
      show([]);
      pageCache.clear();
      answerStores.clear();
    },
  };
}
