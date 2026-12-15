import assert from "node:assert/strict";
import { client, ready } from "@serenity-kit/opaque";
import type { openAccountsDemo } from "../../scripts/accounts-demo.ts";

const startPath = "/api/account/opaque/start";

export function accountProofs(demo: Awaited<ReturnType<typeof openAccountsDemo>>, username: string, password: string) {
  const identifiers = { client: username, server: "Semality managed credential v1" };
  const post = (path: string, body: unknown, cookie?: string) => demo.call("POST", path, body, cookie);
  async function proof(
    purpose: "register" | "login" | "step",
    extra: Record<string, unknown> = {},
    cookie = "",
  ) {
    await ready;
    const { clientLoginState, startLoginRequest } = client.startLogin({ password });
    const response = await post(startPath, { username, purpose, startLoginRequest, ...extra }, cookie);
    assert.equal(response.status, 200);
    const { challenge, loginResponse } = await response.json();
    const result = client.finishLogin({
      password,
      clientLoginState,
      loginResponse,
      identifiers,
      keyStretching: "memory-constrained",
    });
    assert.ok(result);
    return { challenge, finishLoginRequest: result.finishLoginRequest };
  }
  async function registrationRecord() {
    await ready;
    const { clientRegistrationState, registrationRequest } = client.startRegistration({ password });
    const response = await post(startPath, { username, purpose: "registration", registrationRequest });
    assert.equal(response.status, 200);
    const { registrationResponse } = await response.json();
    const { registrationRecord } = client.finishRegistration({
      password,
      clientRegistrationState,
      registrationResponse,
      identifiers,
      keyStretching: "memory-constrained",
    });
    return registrationRecord;
  }
  return { proof, registrationRecord };
}
