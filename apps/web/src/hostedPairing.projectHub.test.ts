import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { configuredHostedAppUrl } from "./hostedPairing";

describe("hostedPairing (Project Hub)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults the hosted app URL to app.b3hub.dev when VITE_HOSTED_APP_URL is unset or malformed", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");
    expect(configuredHostedAppUrl()).toBe("https://app.b3hub.dev");

    vi.stubEnv("VITE_HOSTED_APP_URL", "https://user:pass@app.custom.dev");
    expect(configuredHostedAppUrl()).toBe("https://app.b3hub.dev");

    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.custom.dev/nested");
    expect(configuredHostedAppUrl()).toBe("https://app.b3hub.dev");
  });
});
