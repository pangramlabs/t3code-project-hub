import { msg } from "gt-react-native";

// Keep the mobile catalogs append-only when GT prunes retired sidebar strings.
// This catalog source is never imported into the app bundle.
export const legacyHubMessages = (
  inFlight: number,
  ready: number,
  blocked: number,
  count: number,
  project: string,
) => [
  msg`${{ inFlight }} in flight · ${{ ready }} ready · ${{ blocked }} blocked`,
  msg`${{ inFlight }} in flight · ${{ ready }} ready`,
  msg("Show fewer hubs"),
  msg`Show all ${{ count }}`,
  msg`Set up a Hub for ${{ project }}`,
  msg("Set up a Hub"),
];
