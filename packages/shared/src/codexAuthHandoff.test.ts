import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  codexAuthorizationRequest,
  codexAuthDeliveryUrl,
  codexAuthHandoffUrl,
  codexCallbackUrl,
  readCodexAuthDelivery,
  readCodexAuthHandoff,
} from "./codexAuthHandoff.ts";

const authorizationUrl = () => {
  const url = new URL("https://auth.openai.com/api/accounts/authorize");
  url.search = new URLSearchParams({
    client_id: "dynamic_agent_client",
    response_type: "code",
    redirect_uri: "http://127.0.0.1:54213/auth/callback",
    state: "a".repeat(43),
    code_challenge_method: "S256",
    code_challenge: "b".repeat(43),
  }).toString();
  return url.toString();
};
const input = {
  authorizationUrl: authorizationUrl(),
  returnUrl: "https://app.b3hub.dev/welcome#agents:remote-environment",
  environmentId: EnvironmentId.make("remote-environment"),
  instanceId: ProviderInstanceId.make("work-codex"),
  flowId: "flow-one",
};
const callbackUrl = `http://127.0.0.1:54213/auth/callback?state=${"a".repeat(43)}&code=one-time-code&client_id=oaiapp_test`;

describe("Codex desktop handoff", () => {
  it("keeps the hosted return route, account, and environment with the code in a fragment", () => {
    expect(readCodexAuthHandoff(codexAuthHandoffUrl(input), false)).toEqual(input);
    const delivery = codexAuthDeliveryUrl(input, callbackUrl);
    expect(new URL(delivery).search).toBe("");
    expect(readCodexAuthDelivery(delivery)).toEqual({
      callbackUrl,
      environmentId: input.environmentId,
      instanceId: input.instanceId,
      flowId: input.flowId,
      returnHash: "#agents:remote-environment",
      returnUrl: input.returnUrl,
    });
  });
  it("supports custom coexistence t3code-* URL schemes without breaking official defaults", () => {
    const coexistLink = codexAuthHandoffUrl(input, false, "t3code-hub");
    expect(new URL(coexistLink).protocol).toBe("t3code-hub:");
    expect(readCodexAuthHandoff(coexistLink, false, "t3code-hub")).toEqual(input);
    expect(readCodexAuthHandoff(coexistLink, true, "t3code-hub")).toEqual(input);
    const forkLink = codexAuthHandoffUrl(input, false, "projecthub");
    expect(readCodexAuthHandoff(forkLink, false, "projecthub")).toEqual(input);
    // Official receivers do not accept coexistence handoff links and vice versa.
    expect(readCodexAuthHandoff(coexistLink, false)).toBeUndefined();
    expect(
      readCodexAuthHandoff(codexAuthHandoffUrl(input, false), false, "t3code-hub"),
    ).toBeUndefined();
    // A receiver accepts every scheme it registers; producers use only the first.
    const registered = ["projecthub", "t3code"];
    expect(readCodexAuthHandoff(codexAuthHandoffUrl(input, false), false, registered)).toEqual(
      input,
    );
    expect(readCodexAuthHandoff(forkLink, false, registered)).toEqual(input);
    expect(readCodexAuthHandoff(coexistLink, false, registered)).toBeUndefined();
    expect(readCodexAuthHandoff(coexistLink, false, [])).toBeUndefined();
    // Invalid custom schemes fail closed in both producer and receiver.
    expect(() => codexAuthHandoffUrl(input, false, "javascript")).toThrow();
    expect(readCodexAuthHandoff(coexistLink, false, "javascript")).toBeUndefined();
  });
  it("rejects other handlers, schemes, arbitrary return sites, and non-OpenAI authorization", () => {
    const link = codexAuthHandoffUrl(input);
    expect(readCodexAuthHandoff(link, true)).toBeUndefined();
    expect(readCodexAuthHandoff(link.replace("auth/codex", "auth/other"), false)).toBeUndefined();
    expect(
      readCodexAuthHandoff(
        codexAuthHandoffUrl({ ...input, returnUrl: "https://attacker.example/welcome" }),
        false,
      ),
    ).toBeUndefined();
    expect(
      readCodexAuthHandoff(
        codexAuthHandoffUrl({
          ...input,
          authorizationUrl: input.authorizationUrl.replace("auth.openai.com", "attacker.example"),
        }),
        false,
      ),
    ).toBeUndefined();
  });
  it("rejects duplicated authorization parameters and non-loopback callback addresses", () => {
    expect(() =>
      codexAuthorizationRequest(
        input.authorizationUrl + "&redirect_uri=http://localhost:1/auth/callback",
      ),
    ).toThrow();
    const url = new URL(input.authorizationUrl);
    url.searchParams.set("redirect_uri", "http://localhost:54213/auth/callback");
    expect(() => codexAuthorizationRequest(url.toString())).toThrow();
    url.searchParams.set("redirect_uri", "https://attacker.example/auth/callback");
    expect(() => codexAuthorizationRequest(url.toString())).toThrow();
    expect(() => codexAuthDeliveryUrl(input, callbackUrl + "&state=another")).toThrow();
  });
});

describe("pasted Codex callback", () => {
  const { redirectUri, state } = codexAuthorizationRequest(input.authorizationUrl);
  const copied = callbackUrl.slice("http://".length);

  it("accepts a callback copied without its scheme", () => {
    expect(codexCallbackUrl(copied, redirectUri, state).toString()).toBe(callbackUrl);
  });
  it("still rejects a scheme-less callback for another address or sign-in", () => {
    expect(() =>
      codexCallbackUrl(copied.replace("127.0.0.1", "localhost"), redirectUri, state),
    ).toThrow();
    expect(() => codexCallbackUrl(copied.replace("54213", "54214"), redirectUri, state)).toThrow();
    expect(() => codexCallbackUrl(`${copied}&state=another`, redirectUri, state)).toThrow();
  });
});
