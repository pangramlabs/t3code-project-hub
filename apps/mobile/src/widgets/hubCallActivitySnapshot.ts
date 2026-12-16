export function hubCallActivitySnapshot(
  labels: {
    channel: string;
    listening: string;
    waiting: string;
    mute: string;
    skip: string;
    end: string;
  },
  visibleHubName?: string,
) {
  return {
    title: visibleHubName?.slice(0, 48) || labels.channel,
    status: labels.listening,
    waiting: labels.waiting,
    count: 0,
    mute: labels.mute,
    muted: false,
    skip: labels.skip,
    end: labels.end,
  };
}
