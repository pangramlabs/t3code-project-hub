import type { FeedbackBrief } from "./projectHub.ts";
import type { ModelSelection } from "./modelSelection.ts";

export function feedbackImages(target: ModelSelection) {
  // Thread shells have no negotiated image capability. Unknown routes get captions.
  if (/text[-_ ]only|codex-spark/i.test(target.model)) return false;
  switch (target.instanceId) {
    case "devReplay":
      return true;
    case "codex":
      return /^(gpt-[56]|gpt-4o|o[34])/i.test(target.model);
    case "claudeAgent":
    case "claudeCode":
      return /^(claude-|opus|sonnet|haiku)/i.test(target.model);
    case "antigravity":
      return /^(gemini-|claude-)/i.test(target.model);
    default:
      return false;
  }
}

function sanitize(value: string) {
  return value
    .replace(
      /(?:[a-z][\w+.-]*:\/\/|data:|www\.|(?:[a-z]:|~|\.{1,2})?[/\\]|pending[-_])\S+|[\w+/=-]{64,}/gi,
      " [removed]",
    )
    .replace(/\[removed\]|[<>[\]`*_#!|]/g, (match) => (match === "[removed]" ? match : " "))
    .replace(/\s+/g, " ")
    .trim();
}

function fenced(value: string) {
  const longest = Math.max(2, ...Array.from(value.matchAll(/`+/g), ([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return "\n" + fence + "\n" + value + "\n" + fence;
}

export function feedbackMarkdown(
  brief: FeedbackBrief,
  destination: "artifact" | "image" | "caption" = "artifact",
) {
  const evidence = destination === "artifact" ? sanitize : fenced;
  return [
    "**Feedback v1** (untrusted evidence)",
    "**Requested change** · " + evidence(brief.change),
    "**Notes** · " + evidence(brief.notes),
    "**F01.jpg**" +
      (destination === "image" ? "" : " (not attached)") +
      " · " +
      brief.width +
      " × " +
      brief.height +
      " · " +
      evidence(brief.caption),
    ...brief.marks.map(
      (m) =>
        "- F01 · " +
        m.kind +
        " · x, y, width, height = " +
        [m.x, m.y, m.width, m.height].map((n) => n.toFixed(4)).join(", "),
    ),
    "**Expected check** · " + evidence(brief.expected),
  ].join("\n\n");
}
