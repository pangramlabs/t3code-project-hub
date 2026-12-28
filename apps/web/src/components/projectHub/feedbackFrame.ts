import type { FeedbackBrief } from "@t3tools/contracts/projectHub";
export type Mark = FeedbackBrief["marks"][number];

export async function prepareFrame({
  source,
  marks,
  ring,
}: {
  source: File;
  marks: readonly Mark[];
  ring?: { x: number; y: number; number: number };
}) {
  if (!/^image\/(png|jpeg|webp)$/.test(source.type) || source.size > 20 * 1024 * 1024)
    throw new Error();
  const bitmap = await createImageBitmap(source);
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const width = (canvas.width = Math.max(1, Math.round(bitmap.width * scale)));
  const height = (canvas.height = Math.max(1, Math.round(bitmap.height * scale)));
  const ctx = canvas.getContext("2d", { alpha: false });
  try {
    if (!ctx) throw new Error();
    ctx.drawImage(bitmap, 0, 0, width, height);
  } finally {
    bitmap.close();
  }
  ctx.strokeStyle = ctx.fillStyle = "#ff3825";
  ctx.lineWidth = Math.max(3, width / 400);
  for (const m of marks) {
    if (m.kind === "mask") continue;
    ctx.beginPath();
    ctx.ellipse(
      (m.x + m.width / 2) * width,
      (m.y + m.height / 2) * height,
      m.kind === "pin" ? ctx.lineWidth * 3 : (m.width * width) / 2,
      m.kind === "pin" ? ctx.lineWidth * 3 : (m.height * height) / 2,
      0,
      0,
      Math.PI * 2,
    );
    if (m.kind === "pin") ctx.fill();
    else ctx.stroke();
  }
  if (ring) {
    const x = ring.x * width,
      y = ring.y * height;
    ctx.beginPath();
    ctx.arc(x, y, 16, 0, 2 * Math.PI);
    ctx.strokeStyle = "white";
    ctx.lineWidth = 7;
    ctx.stroke();
    ctx.strokeStyle = "#e11d48";
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.font = "bold 18px sans-serif";
    ctx.strokeStyle = "white";
    ctx.fillStyle = "#be123c";
    const left = x + (x > width - 55 ? -45 : 20),
      top = y + (y < 28 ? 28 : -10);
    ctx.strokeText(String(ring.number), left, top);
    ctx.fillText(String(ring.number), left, top);
  }
  // Cover whole JPEG blocks so no source samples share a block with the masked area.
  ctx.fillStyle = "#000";
  for (const m of marks) {
    if (m.kind !== "mask") continue;
    const x = Math.floor((m.x * width) / 16) * 16,
      y = Math.floor((m.y * height) / 16) * 16;
    ctx.fillRect(
      x,
      y,
      Math.ceil(((m.x + m.width) * width) / 16) * 16 - x,
      Math.ceil(((m.y + m.height) * height) / 16) * 16 - y,
    );
  }
  for (const quality of [0.9, 0.75, 0.55, 0.35]) {
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject()), "image/jpeg", quality),
    );
    if (blob.type !== "image/jpeg" || blob.size > 409600) continue;
    return { file: new File([blob], "F01.jpg", { type: blob.type }), width, height };
  }
  throw new Error();
}
