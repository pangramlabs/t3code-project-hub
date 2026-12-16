import { expect, it } from "vite-plus/test";
import { hubCallActivitySnapshot } from "./hubCallActivitySnapshot";

const labels = {
  channel: "Call",
  listening: "Listening",
  waiting: "Waiting",
  mute: "Mute",
  skip: "Skip",
  end: "End",
};

it("projects only private status and call controls onto the lock screen", () => {
  const data = {
    ...labels,
    hubName: "Secret",
    transcript: "private speech",
    proposal: "private task",
  };
  expect(hubCallActivitySnapshot(data)).toEqual({
    title: "Call",
    status: "Listening",
    waiting: "Waiting",
    count: 0,
    muted: false,
    mute: "Mute",
    skip: "Skip",
    end: "End",
  });
});

it("shows the name only when explicitly supplied", () => {
  expect(hubCallActivitySnapshot(labels, "Studio").title).toBe("Studio");
});
