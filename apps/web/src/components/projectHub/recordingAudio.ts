declare class AudioWorkletProcessor {
  port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;
registerProcessor(
  "feedback-pcm",
  class extends AudioWorkletProcessor {
    process(inputs: Float32Array[][]) {
      const channel = inputs[0]?.[0];
      if (channel) {
        const pcm = Int16Array.from(channel, (x) =>
          Math.round(Math.max(-1, Math.min(1, x)) * 32767),
        );
        this.port.postMessage(pcm, [pcm.buffer]);
      }
      return true;
    }
  },
);
