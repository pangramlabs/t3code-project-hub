import { changed } from "./recording";
let last: Uint8ClampedArray | undefined;
function reply(value: unknown) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Dedicated workers have no target origin.
  self.postMessage(value);
}
const thumb = new OffscreenCanvas(96, 54).getContext("2d", { willReadFrequently: true })!;
const canvas = new OffscreenCanvas(1, 1);
const ctx = canvas.getContext("2d")!;
self.onmessage = async ({ data: bitmap }: MessageEvent<ImageBitmap>) => {
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const width = Math.round(bitmap.width * scale),
      height = Math.round(bitmap.height * scale);
    thumb.drawImage(bitmap, 0, 0, 96, 54);
    const pixels = thumb.getImageData(0, 0, 96, 54).data;
    if (last && width === canvas.width && height === canvas.height && !changed(last, pixels)) {
      reply("unchanged");
      return;
    }
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    for (const quality of [0.88, 0.72, 0.52, 0.34]) {
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
      if (blob.size <= 409600) {
        last = pixels;
        reply({
          width,
          height,
          pixels,
          file: new File([blob], "frame.jpg", { type: blob.type }),
        });
        return;
      }
    }
  } finally {
    bitmap.close();
  }
  reply(null);
};
