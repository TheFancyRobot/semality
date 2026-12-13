import { randomBytes } from "node:crypto";
import * as opaque from "@serenity-kit/opaque";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { seal, open } from "../privacy.ts";
import * as identity from "./store.ts";
import type { Runner } from "./routes.ts";

const prefix = "opaque-ristretto255-v1:";
export const isOpaqueCredential = (value: string) => value.startsWith(prefix);
const serverIdentity = "Semality managed credential v1";
const setupAad = "semality/opaque/server-setup/v1";
function encoded(input: unknown, bytes?: number) {
  if (typeof input !== "string" || !/^[A-Za-z0-9_-]{1,1536}$/.test(input))
    throw failure(400, "invalid_opaque_message");
  const raw = Buffer.from(input, "base64url");
  if (raw.toString("base64url") !== input || (bytes !== undefined && raw.length !== bytes))
    throw failure(400, "invalid_opaque_message");
  return input;
}

type Challenge = {
  username: string;
  purpose: "login" | "register" | "step";
  receipt?: { bucket: string; window: string };
  binding: string;
  credential: string | null;
  state: string;
};

export function opaqueExchange(run: Runner, key: Buffer) {
  let setup: Promise<string> | undefined;
  async function serverSetup() {
    await opaque.ready;
    setup ??= run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        const [present] = yield* db<{
          sealed_setup: string;
        }>`SELECT sealed_setup FROM opaque_server_setup WHERE singleton`;
        if (present) return open(key, setupAad, present.sealed_setup).toString();
        const proposed = opaque.server.createSetup();
        yield* db`INSERT INTO opaque_server_setup(sealed_setup) VALUES (${seal(key, setupAad, Buffer.from(proposed))}) ON CONFLICT DO NOTHING`;
        const [row] = yield* db<{
          sealed_setup: string;
        }>`SELECT sealed_setup FROM opaque_server_setup WHERE singleton`;
        return open(key, setupAad, row.sealed_setup).toString();
      }),
    ).catch((error) => {
      setup = undefined;
      throw error;
    });
    return setup;
  }
  async function registration(username: string, input: unknown) {
    const registrationRequest = encoded(input, 32);
    const serverSetupValue = await serverSetup();
    try {
      return opaque.server.createRegistrationResponse({
        serverSetup: serverSetupValue,
        userIdentifier: username,
        registrationRequest,
      });
    } catch {
      throw failure(400, "invalid_opaque_message");
    }
  }

  async function begin(
    username: string,
    input: unknown,
    purpose: Challenge["purpose"],
    binding: string,
    credential: string | null,
    receipt?: Challenge["receipt"],
  ) {
    const startLoginRequest = encoded(input);
    const registrationRecord =
      credential && isOpaqueCredential(credential) ? credential.slice(prefix.length) : null;
    const setupValue = await serverSetup();
    let start;
    try {
      start = opaque.server.startLogin({
        serverSetup: setupValue,
        userIdentifier: username,
        registrationRecord,
        startLoginRequest,
        identifiers: { client: username, server: serverIdentity },
      });
    } catch {
      throw failure(400, "invalid_opaque_message");
    }
    const challenge = randomBytes(32).toString("base64url");
    const digest = identity.sha256(Buffer.from(challenge));
    const transient: Challenge = {
      username,
      purpose,
      binding,
      receipt,
      credential: registrationRecord ? credential : null,
      state: start.serverLoginState,
    };
    const sealed = seal(
      key,
      "semality/opaque/challenge/v1/" + challenge,
      Buffer.from(JSON.stringify(transient)),
    );
    await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        yield* db`DELETE FROM opaque_login_challenges WHERE expires_at<=now()`;
        yield* db`INSERT INTO opaque_login_challenges(digest,sealed_state) VALUES (${digest},${sealed})`;
      }),
    );
    return { challenge, loginResponse: start.loginResponse };
  }

  async function finish(
    username: string,
    proof: unknown,
    purpose: Challenge["purpose"],
    binding: string,
  ) {
    if (!proof || typeof proof !== "object") throw failure(401, "invalid_credentials");
    const { challenge, finishLoginRequest } = proof as Record<string, unknown>;
    const token = encoded(challenge, 32);
    const ke3 = encoded(finishLoginRequest, 64);
    const digest = identity.sha256(Buffer.from(token));
    const row = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        const [pending] = yield* db<{ sealed_state: string }>`DELETE FROM opaque_login_challenges
        WHERE digest=${digest} AND expires_at>now() RETURNING sealed_state`;
        return pending;
      }),
    );
    if (!row) throw failure(401, "invalid_credentials");
    const pending: Challenge = JSON.parse(
      open(key, "semality/opaque/challenge/v1/" + token, row.sealed_state).toString(),
    );
    if (pending.username !== username || pending.purpose !== purpose || pending.binding !== binding)
      throw failure(401, "invalid_credentials");
    try {
      opaque.server.finishLogin({ serverLoginState: pending.state, finishLoginRequest: ke3 });
    } catch {
      throw failure(401, "invalid_credentials");
    }
    if (!pending.credential) throw failure(401, "invalid_credentials");
    // Release only the original username debit for a proven existing password.
    // Candidate enrollment proofs authenticate a caller-created record and never receive credit.
    if (purpose !== "register" && pending.receipt) {
      const { bucket, window } = pending.receipt;
      await run(
        Effect.gen(function* () {
          const db = yield* SqlClient.SqlClient;
          yield* db`UPDATE identity_rate_limits SET hits=GREATEST(0,hits-1)
          WHERE bucket=${bucket} AND window_start=${window}::timestamptz`;
        }),
      );
    }
    return pending.credential;
  }

  return { registration, begin, finish };
}

export const newOpaqueRecord = (record: unknown) => prefix + encoded(record, 192);
export type VaultInput = { vaultId: string; passwordWrap: string; recoveryWrap: string };
export const vaultFrame = (box: unknown) => encoded(box, 60);
export function vaultInput(value: unknown): VaultInput {
  if (!value || typeof value !== "object") throw failure(400, "invalid_vault");
  const { vaultId, passwordWrap, recoveryWrap } = value as Record<string, unknown>;
  if (
    typeof vaultId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(vaultId)
  )
    throw failure(400, "invalid_vault");
  return { vaultId, passwordWrap: vaultFrame(passwordWrap), recoveryWrap: vaultFrame(recoveryWrap) };
}
export const insertVault = (id: string, vault: VaultInput) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`INSERT INTO account_vaults(user_id,vault_id,password_wrap,recovery_wrap)
    VALUES(${id},${vault.vaultId},${vault.passwordWrap},${vault.recoveryWrap})`;
  });
export const accountVault = (id: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{
      vault_id: string;
      password_wrap: string | null;
      recovery_wrap: string;
      recipient_id: string | null;
      recipient_wrap: string | null;
      revision: string;
    }>`
    SELECT vault_id,password_wrap,recovery_wrap,recipient_id,recipient_wrap,revision::text FROM account_vaults WHERE user_id=${id}`;
    return row ?? null;
  });
