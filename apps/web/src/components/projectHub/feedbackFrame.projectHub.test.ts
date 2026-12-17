import { chromium } from "playwright";
import { beforeAll, expect, it } from "vite-plus/test";
import { prepareFrame } from "./feedbackFrame";

let pixels: number[], metadata: boolean;
beforeAll(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const fixture = await page.evaluateHandle(async () => {
      const c = document.createElement("canvas");
      c.width = c.height = 128;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, 128, 128);
      const jpeg = await new Promise<Blob>((resolve) => c.toBlob((b) => resolve(b!), "image/jpeg"));
      const comment = new Uint8Array([255, 254, 0, 8, ...new TextEncoder().encode("SECRET")]);
      const source = new File([jpeg.slice(0, 2), comment, jpeg.slice(2)], "raw.jpg", {
        type: "image/jpeg",
      });
      return {
        source,
        marks: [{ kind: "mask" as const, x: 0.25, y: 0.25, width: 0.5, height: 0.5 }],
      };
    });
    const output = await page.evaluateHandle(prepareFrame, fixture);
    ({ pixels, metadata } = await output.evaluate(async ({ file }) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.drawImage(await createImageBitmap(file), 0, 0);
      return {
        pixels: [...ctx.getImageData(64, 64, 1, 1).data, ...ctx.getImageData(0, 0, 1, 1).data],
        metadata: (await file.text()).includes("SECRET"),
      };
    }));
  } finally {
    await browser.close();
  }
});
it("burns an opaque mask into decoded JPEG pixels", () =>
  expect(pixels).toEqual([0, 0, 0, 255, 255, 255, 255, 255]));
it("drops the source JPEG comment", () => expect(metadata).toBe(false));
