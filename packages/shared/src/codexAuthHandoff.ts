import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";
import { oauthCallbackUrl } from "./oauthCallback.ts";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

export const CodexAuthHandoff = Schema.Struct({
  authorizationUrl: Schema.String.check(Schema.isMaxLength(16_384)),
  returnUrl: Schema.String.check(Schema.isMaxLength(4_096)),
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  flowId: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
});
export type CodexAuthHandoff = typeof CodexAuthHandoff.Type;
const Delivery = Schema.Struct({
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  flowId: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  callbackUrl: Schema.String.check(Schema.isMaxLength(16_384)),
  returnHash: Schema.String.check(Schema.isMaxLength(128)),
});

const encodeHandoff = Schema.encodeSync(Schema.fromJsonString(CodexAuthHandoff));
const decodeHandoff = Schema.decodeUnknownSync(Schema.fromJsonString(CodexAuthHandoff));
const encodeDelivery = Schema.encodeSync(Schema.fromJsonString(Delivery));
const decodeDelivery = Schema.decodeUnknownSync(Schema.fromJsonString(Delivery));

export function codexAuthorizationRequest(value: string) {
  const url = new URL(value);
  if (
    value.length > 16_384 ||
    url.origin !== "https://auth.openai.com" ||
    url.pathname !== "/api/accounts/authorize" ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Invalid ChatGPT sign-in request.");
  const single = (key: string) => {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || !values[0]) throw new Error("Invalid ChatGPT sign-in request.");
    return values[0];
  };
  const redirectUri = single("redirect_uri");
  const redirect = new URL(redirectUri);
  const state = single("state");
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/auth\/callback$/u.test(redirectUri) ||
    Number(redirect.port) > 65_535 ||
    !/^[\w-]{16,128}$/u.test(state) ||
    single("response_type") !== "code" ||
    single("code_challenge_method") !== "S256" ||
    !/^[\w-]{43}$/u.test(single("code_challenge")) ||
    !/^(dynamic_agent_client|oaiapp_[\w-]+)$/u.test(single("client_id"))
  )
    throw new Error("Invalid ChatGPT sign-in request.");
  return { authorizationUrl: url.toString(), redirectUri, state };
}

export function codexCallbackUrl(value: string, redirectUri: string, state: string) {
  const callback = oauthCallbackUrl(value, redirectUri, state);
  const clients = callback.searchParams.getAll("client_id");
  if (clients.length > 1 || (clients.length === 1 && !/^oaiapp_[\w-]+$/u.test(clients[0]!)))
    throw new Error("This redirect URL does not belong to the current sign-in.");
  return callback;
}

// `projecthub` is the B3 Project Hub fork's own scheme (brand/brand.json).
const CODEX_AUTH_APP_SCHEME = /^(?:t3code(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?|projecthub)$/u;

function resolveCodexAuthHandoffScheme(
  development = false,
  customScheme?: string | undefined,
): string {
  const trimmed = customScheme?.trim().toLowerCase();
  if (!trimmed) {
    return development ? "t3code-dev" : "t3code";
  }
  if (!CODEX_AUTH_APP_SCHEME.test(trimmed)) {
    throw new Error(`Invalid T3 Code URL scheme "${customScheme}".`);
  }
  return trimmed;
}

export function codexAuthHandoffUrl(
  input: CodexAuthHandoff,
  development = false,
  customScheme?: string | undefined,
) {
  const scheme = resolveCodexAuthHandoffScheme(development, customScheme);
  const url = new URL(`${scheme}://auth/codex`);
  url.searchParams.set("request", encodeHandoff(input));
  return url.toString();
}

/** `customSchemes` is every scheme the app registers; producers use only the first. */
export function readCodexAuthHandoff(
  value: string,
  development: boolean,
  customSchemes?: string | ReadonlyArray<string> | undefined,
  hostedAppUrl?: string | undefined,
) {
  try {
    const custom = typeof customSchemes === "string" ? [customSchemes] : (customSchemes ?? []);
    const accepted = (custom.length > 0 ? custom : [undefined]).map(
      (scheme) => `${resolveCodexAuthHandoffScheme(development, scheme)}:`,
    );
    const url = new URL(value);
    if (
      value.length > 32_768 ||
      !accepted.includes(url.protocol) ||
      url.host !== "auth" ||
      url.pathname !== "/codex" ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.getAll("request").length !== 1
    )
      return undefined;
    const input = decodeHandoff(url.searchParams.get("request"));
    codexAuthorizationRequest(input.authorizationUrl);
    if (!providerAuthReturnUrl(input.returnUrl, hostedAppUrl)) return undefined;
    return input;
  } catch {
    return undefined;
  }
}

/** Codes travel in a fragment, never in hosted web requests or a token store on the helper. */
export function codexAuthDeliveryUrl(
  input: CodexAuthHandoff,
  callbackUrl: string,
  hostedAppUrl?: string | undefined,
) {
  const request = codexAuthorizationRequest(input.authorizationUrl);
  codexCallbackUrl(callbackUrl, request.redirectUri, request.state);
  const destination = providerAuthReturnUrl(input.returnUrl, hostedAppUrl);
  if (!destination) throw new Error("Invalid T3 Code return address.");
  const url = new URL(destination);
  const delivery = {
    environmentId: input.environmentId,
    instanceId: input.instanceId,
    flowId: input.flowId,
    callbackUrl,
    returnHash: url.hash,
  };
  url.hash = `codex-auth=${encodeURIComponent(encodeDelivery(delivery))}`;
  return url.toString();
}

export function readCodexAuthDelivery(value: string, hostedAppUrl?: string | undefined) {
  try {
    const url = new URL(value);
    if (!url.hash.startsWith("#codex-auth=") || url.hash.length > 32_768) return undefined;
    const input = decodeDelivery(decodeURIComponent(url.hash.slice("#codex-auth=".length)));
    const destination = providerAuthReturnUrl(value, hostedAppUrl);
    if (!destination) return undefined;
    const returnUrl = new URL(destination);
    returnUrl.hash = input.returnHash;
    const sanitized = providerAuthReturnUrl(returnUrl.toString(), hostedAppUrl);
    if (!sanitized) return undefined;
    return { ...input, returnUrl: sanitized };
  } catch {
    return undefined;
  }
}
