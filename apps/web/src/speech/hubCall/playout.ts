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
  readonly onPlayoutDrained?: ((turnId: string, generation: number) => void) | undefined;
  readonly backend?: HubCallPlayoutBackend | undefined;
}

export interface HubCallPlayout {
  readonly enqueue: (chunk: HubCallPlayoutChunk) => Promise<void>;
  readonly duck: () => void;
  readonly restore: () => void;
  readonly flush: (cancelGeneration?: number) => number;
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

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
  const combined = new Uint8Array(a.byteLength + b.byteLength);
  combined.set(a, 0);
  combined.set(b, a.byteLength);
  return combined;
}

export function createHubCallPlayout(options: HubCallPlayoutOptions = {}): HubCallPlayout {
  const backend = options.backend ?? createWebAudioPlayoutBackend();

  let closed = false;
  let gain = FULL_GAIN;
  let cancelledGeneration = 0;
  let activeTurn: { readonly turnId: string; readonly generation: number } | null = null;
  let turnStartTimeSeconds: number | null = null;
  let nextStartTimeSeconds = 0;
  let inFlightDecodes = 0;
  let pendingPartialBytes: Uint8Array | null = null;
  let playing = false;
  let decodeSerial: Promise<void> = Promise.resolve();
  const activeSources = new Set<PlayoutScheduledSource>();

  const setPlaying = (next: boolean) => {
    if (playing === next) return;
    playing = next;
    options.onPlayoutStateChange?.(next);
  };

  const computePlayedMs = (): number => {
    if (turnStartTimeSeconds === null) return 0;
    const elapsedSeconds = Math.max(0, backend.currentTimeSeconds() - turnStartTimeSeconds);
    return Math.round(elapsedSeconds * 1_000);
  };

  const stopAllSources = () => {
    for (const source of Array.from(activeSources)) {
      source.stop();
    }
    activeSources.clear();
    pendingPartialBytes = null;
    nextStartTimeSeconds = 0;
  };

  const setGain = (next: number) => {
    gain = next;
    backend.setGain(next);
  };

  const flush = (cancelGeneration?: number): number => {
    const playedMs = computePlayedMs();
    if (cancelGeneration !== undefined) {
      cancelledGeneration = Math.max(cancelledGeneration, cancelGeneration);
    } else if (activeTurn !== null) {
      cancelledGeneration = Math.max(cancelledGeneration, activeTurn.generation);
    }
    stopAllSources();
    activeTurn = null;
    turnStartTimeSeconds = null;
    setGain(FULL_GAIN);
    setPlaying(false);
    return playedMs;
  };

  const enqueue = (chunk: HubCallPlayoutChunk): Promise<void> => {
    if (closed || chunk.audio.byteLength === 0 || chunk.generation <= cancelledGeneration) {
      return Promise.resolve();
    }
    const run = async () => {
      if (closed || chunk.generation <= cancelledGeneration) return;
      if (
        activeTurn !== null &&
        (activeTurn.generation !== chunk.generation || activeTurn.turnId !== chunk.turnId)
      ) {
        if (chunk.generation < activeTurn.generation) return;
        stopAllSources();
        turnStartTimeSeconds = null;
      }
      activeTurn = { turnId: chunk.turnId, generation: chunk.generation };
      const bytesToDecode =
        pendingPartialBytes !== null ? concatUint8(pendingPartialBytes, chunk.audio) : chunk.audio;
      inFlightDecodes += 1;
      try {
        const scheduledAt = Math.max(backend.currentTimeSeconds(), nextStartTimeSeconds);
        let source: PlayoutScheduledSource | undefined;
        source = await backend.decodeAndSchedule(bytesToDecode, scheduledAt, () => {
          if (source !== undefined) activeSources.delete(source);
          if (
            closed ||
            activeTurn === null ||
            activeTurn.generation !== chunk.generation ||
            activeTurn.turnId !== chunk.turnId ||
            chunk.generation <= cancelledGeneration
          ) {
            return;
          }
          if (activeSources.size === 0 && inFlightDecodes === 0) {
            const drainedTurnId = activeTurn.turnId;
            const drainedGeneration = activeTurn.generation;
            setPlaying(false);
            options.onPlayoutDrained?.(drainedTurnId, drainedGeneration);
          }
        });
        pendingPartialBytes = null;
        if (
          closed ||
          chunk.generation <= cancelledGeneration ||
          activeTurn?.generation !== chunk.generation
        ) {
          source.stop();
          return;
        }
        activeSources.add(source);
        if (turnStartTimeSeconds === null) {
          turnStartTimeSeconds = source.startTimeSeconds;
        }
        nextStartTimeSeconds = source.startTimeSeconds + source.durationSeconds;
        setPlaying(true);
      } catch {
        // Hold partial MP3 frame bytes until the next chunk of the same generation arrives.
        if (
          !closed &&
          chunk.generation > cancelledGeneration &&
          activeTurn?.generation === chunk.generation &&
          bytesToDecode.byteLength <= 128 * 1024
        ) {
          pendingPartialBytes = bytesToDecode;
        } else {
          pendingPartialBytes = null;
        }
      } finally {
        inFlightDecodes = Math.max(0, inFlightDecodes - 1);
      }
    };
    decodeSerial = decodeSerial.then(run, run);
    return decodeSerial;
  };

  return {
    enqueue,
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
    getPlayedMs: computePlayedMs,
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
