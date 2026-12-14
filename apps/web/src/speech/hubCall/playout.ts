const DUCKED_GAIN = 0.15;
const FULL_GAIN = 1;

export interface HubCallPlayoutChunk {
  readonly turnId: string;
  readonly generation: number;
  readonly seq: number;
  readonly audio: Uint8Array;
}

export interface PlayoutScheduledSource {
  readonly stop: () => void;
  readonly durationSeconds: number;
  readonly startTimeSeconds: number;
}

export interface HubCallPlayoutBackend {
  readonly currentTimeSeconds: () => number;
  readonly setGain: (gain: number) => void;
  readonly decodeAndSchedule: (
    audio: Uint8Array,
    startTimeSeconds: number,
    onEnded: () => void,
  ) => Promise<PlayoutScheduledSource>;
  readonly suspend: () => Promise<void>;
  readonly resume: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface HubCallPlayoutOptions {
  readonly onPlayoutStateChange?: ((playing: boolean) => void) | undefined;
  readonly onPlayoutDrained?:
    | ((
        turnId: string,
        generation: number,
        clauseSeq?: number,
        meta?: { readonly decodeFailed?: boolean },
      ) => void)
    | undefined;
  readonly backend?: HubCallPlayoutBackend | undefined;
}

export interface HubCallPlayoutFlushResult {
  readonly playedMs: number;
  readonly clauseSeq?: number | undefined;
}

export interface HubCallPlayout {
  readonly enqueue: (chunk: HubCallPlayoutChunk) => Promise<void>;
  readonly appendChunk?: ((chunk: HubCallPlayoutChunk) => void) | undefined;
  readonly commitClause?:
    | ((clause: {
        readonly turnId: string;
        readonly generation: number;
        readonly clauseSeq: number;
      }) => Promise<void>)
    | undefined;
  readonly duck: () => void;
  readonly restore: () => void;
  readonly flush: (cancelGeneration?: number) => HubCallPlayoutFlushResult;
  readonly isPlaying: () => boolean;
  readonly getActiveTurn: () => { readonly turnId: string; readonly generation: number } | null;
  readonly getPlayedMs: () => number;
  readonly getGain: () => number;
  readonly suspend: () => Promise<void>;
  readonly resume: () => Promise<void>;
  readonly close: () => Promise<void>;
}

function createWebAudioPlayoutBackend(): HubCallPlayoutBackend {
  let context: AudioContext | null = null;
  let gainNode: GainNode | null = null;
  let currentGain = FULL_GAIN;

  const ensureContext = () => {
    if (context === null) {
      context = new AudioContext();
      gainNode = context.createGain();
      gainNode.gain.value = currentGain;
      gainNode.connect(context.destination);
    }
    return { context, gainNode: gainNode! };
  };

  return {
    currentTimeSeconds: () => context?.currentTime ?? 0,
    setGain: (gain) => {
      currentGain = gain;
      if (gainNode && context) {
        gainNode.gain.setValueAtTime(gain, context.currentTime);
      }
    },
    decodeAndSchedule: async (audio, startTimeSeconds, onEnded) => {
      const { context: ctx, gainNode: gain } = ensureContext();
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      // Copy into a standalone ArrayBuffer because decodeAudioData detaches its input.
      const copy = audio.slice().buffer;
      const decoded = await ctx.decodeAudioData(copy);
      const source = ctx.createBufferSource();
      source.buffer = decoded;
      source.connect(gain);
      const actualStart = Math.max(ctx.currentTime, startTimeSeconds);
      source.onended = () => {
        source.disconnect();
        onEnded();
      };
      source.start(actualStart);
      return {
        stop: () => {
          source.onended = null;
          try {
            source.stop();
          } catch {
            // Source may have already finished.
          }
          source.disconnect();
        },
        durationSeconds: decoded.duration,
        startTimeSeconds: actualStart,
      };
    },
    suspend: async () => {
      if (context && context.state === "running") {
        await context.suspend();
      }
    },
    resume: async () => {
      if (context && context.state === "suspended") {
        await context.resume();
      }
    },
    close: async () => {
      const closing = context;
      context = null;
      gainNode = null;
      if (closing && closing.state !== "closed") {
        await closing.close();
      }
    },
  };
}

function concatManyUint8(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export function createHubCallPlayout(options: HubCallPlayoutOptions = {}): HubCallPlayout {
  const backend = options.backend ?? createWebAudioPlayoutBackend();

  let closed = false;
  let gain = FULL_GAIN;
  let cancelledGeneration = 0;
  let activeTurn: { readonly turnId: string; readonly generation: number } | null = null;
  let nextStartTimeSeconds = 0;
  let inFlightDecodes = 0;
  let playing = false;
  let decodeSerial: Promise<void> = Promise.resolve();
  interface ScheduledPlayoutEntry {
    readonly source: PlayoutScheduledSource;
    readonly clauseSeq?: number | undefined;
  }
  const activeSources = new Set<ScheduledPlayoutEntry>();
  const bufferedClauseChunks = new Map<number, Array<Uint8Array>>();
  const deferredFailedClauses: Array<{
    readonly turnId: string;
    readonly generation: number;
    readonly clauseSeq?: number | undefined;
  }> = [];

  const setPlaying = (next: boolean) => {
    if (playing === next) return;
    playing = next;
    options.onPlayoutStateChange?.(next);
  };

  const computeActivePlayback = (): HubCallPlayoutFlushResult => {
    const now = backend.currentTimeSeconds();
    let active: ScheduledPlayoutEntry | null = null;
    for (const entry of activeSources) {
      if (now > entry.source.startTimeSeconds) {
        active = entry;
      }
    }
    if (active === null) {
      return { playedMs: 0, clauseSeq: undefined };
    }
    const playedMs = Math.round((now - active.source.startTimeSeconds) * 1_000);
    if (playedMs <= 0) {
      return { playedMs: 0, clauseSeq: undefined };
    }
    return {
      playedMs,
      clauseSeq: active.clauseSeq,
    };
  };

  const stopAllSources = () => {
    for (const entry of Array.from(activeSources)) {
      entry.source.stop();
    }
    activeSources.clear();
    bufferedClauseChunks.clear();
    deferredFailedClauses.length = 0;
    nextStartTimeSeconds = 0;
  };

  const setGain = (next: number) => {
    gain = next;
    backend.setGain(next);
  };

  const flush = (cancelGeneration?: number): HubCallPlayoutFlushResult => {
    const result = computeActivePlayback();
    if (cancelGeneration !== undefined) {
      cancelledGeneration = Math.max(cancelledGeneration, cancelGeneration);
    } else if (activeTurn !== null) {
      cancelledGeneration = Math.max(cancelledGeneration, activeTurn.generation);
    }
    stopAllSources();
    activeTurn = null;
    setGain(FULL_GAIN);
    setPlaying(false);
    return result;
  };

  const drainDeferredFailedClauses = (turnId: string, generation: number) => {
    while (deferredFailedClauses.length > 0) {
      const failed = deferredFailedClauses.shift()!;
      if (
        !closed &&
        failed.generation === generation &&
        failed.turnId === turnId &&
        failed.generation > cancelledGeneration
      ) {
        options.onPlayoutDrained?.(failed.turnId, failed.generation, failed.clauseSeq, {
          decodeFailed: true,
        });
      }
    }
  };

  const decodeAndScheduleSegment = (segment: {
    readonly turnId: string;
    readonly generation: number;
    readonly clauseSeq?: number | undefined;
    readonly audio: Uint8Array;
  }): Promise<void> => {
    if (closed || segment.audio.byteLength === 0 || segment.generation <= cancelledGeneration) {
      return Promise.resolve();
    }
    const run = async () => {
      if (closed || segment.generation <= cancelledGeneration) return;
      if (
        activeTurn !== null &&
        (activeTurn.generation !== segment.generation || activeTurn.turnId !== segment.turnId)
      ) {
        if (segment.generation < activeTurn.generation) return;
        stopAllSources();
      }
      activeTurn = { turnId: segment.turnId, generation: segment.generation };
      inFlightDecodes += 1;
      let decodeFailed = false;
      try {
        const scheduledAt = Math.max(backend.currentTimeSeconds(), nextStartTimeSeconds);
        let entry: ScheduledPlayoutEntry | undefined;
        let endedBeforeAdd = false;
        const source = await backend.decodeAndSchedule(segment.audio, scheduledAt, () => {
          if (entry !== undefined) {
            activeSources.delete(entry);
          } else {
            endedBeforeAdd = true;
          }
          if (
            closed ||
            activeTurn === null ||
            activeTurn.generation !== segment.generation ||
            activeTurn.turnId !== segment.turnId ||
            segment.generation <= cancelledGeneration
          ) {
            return;
          }
          if (segment.clauseSeq !== undefined) {
            options.onPlayoutDrained?.(segment.turnId, segment.generation, segment.clauseSeq);
          }
          if (activeSources.size === 0 && inFlightDecodes === 0) {
            const drainedTurnId = activeTurn.turnId;
            const drainedGeneration = activeTurn.generation;
            setPlaying(false);
            if (segment.clauseSeq === undefined) {
              options.onPlayoutDrained?.(drainedTurnId, drainedGeneration);
            }
            drainDeferredFailedClauses(drainedTurnId, drainedGeneration);
          }
        });
        if (
          closed ||
          segment.generation <= cancelledGeneration ||
          activeTurn?.generation !== segment.generation
        ) {
          source.stop();
          return;
        }
        entry = { source, clauseSeq: segment.clauseSeq };
        if (!endedBeforeAdd) {
          activeSources.add(entry);
        }
        nextStartTimeSeconds = source.startTimeSeconds + source.durationSeconds;
        if (!endedBeforeAdd) {
          setPlaying(true);
        }
      } catch {
        decodeFailed = true;
      } finally {
        inFlightDecodes = Math.max(0, inFlightDecodes - 1);
        if (
          decodeFailed &&
          !closed &&
          segment.generation > cancelledGeneration &&
          activeTurn?.generation === segment.generation &&
          activeTurn.turnId === segment.turnId
        ) {
          if (activeSources.size === 0 && inFlightDecodes === 0) {
            setPlaying(false);
            options.onPlayoutDrained?.(segment.turnId, segment.generation, segment.clauseSeq, {
              decodeFailed: true,
            });
            drainDeferredFailedClauses(segment.turnId, segment.generation);
          } else {
            deferredFailedClauses.push({
              turnId: segment.turnId,
              generation: segment.generation,
              clauseSeq: segment.clauseSeq,
            });
          }
        }
      }
    };
    decodeSerial = decodeSerial.then(run, run);
    return decodeSerial;
  };

  const enqueue = (chunk: HubCallPlayoutChunk): Promise<void> =>
    decodeAndScheduleSegment({
      turnId: chunk.turnId,
      generation: chunk.generation,
      audio: chunk.audio,
    });

  const appendChunk = (chunk: HubCallPlayoutChunk): void => {
    if (closed || chunk.audio.byteLength === 0 || chunk.generation <= cancelledGeneration) {
      return;
    }
    const existing = bufferedClauseChunks.get(chunk.generation);
    if (existing !== undefined) {
      existing.push(chunk.audio);
    } else {
      bufferedClauseChunks.set(chunk.generation, [chunk.audio]);
    }
  };

  const commitClause = (clause: {
    readonly turnId: string;
    readonly generation: number;
    readonly clauseSeq: number;
  }): Promise<void> => {
    const chunks = bufferedClauseChunks.get(clause.generation);
    bufferedClauseChunks.delete(clause.generation);
    if (closed || clause.generation <= cancelledGeneration) {
      return Promise.resolve();
    }
    if (chunks === undefined || chunks.length === 0) {
      options.onPlayoutDrained?.(clause.turnId, clause.generation, clause.clauseSeq);
      return Promise.resolve();
    }
    return decodeAndScheduleSegment({
      turnId: clause.turnId,
      generation: clause.generation,
      clauseSeq: clause.clauseSeq,
      audio: concatManyUint8(chunks),
    });
  };

  return {
    enqueue,
    appendChunk,
    commitClause,
    duck: () => {
      if (!closed && playing) {
        setGain(DUCKED_GAIN);
      }
    },
    restore: () => {
      if (!closed) {
        setGain(FULL_GAIN);
      }
    },
    flush,
    isPlaying: () => playing,
    getActiveTurn: () => activeTurn,
    getPlayedMs: () => computeActivePlayback().playedMs,
    getGain: () => gain,
    suspend: async () => {
      flush();
      await backend.suspend();
    },
    resume: async () => {
      if (!closed) {
        await backend.resume();
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      flush();
      await backend.close();
    },
  };
}
