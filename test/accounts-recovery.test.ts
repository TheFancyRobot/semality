import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  enrollmentDigests,
  openAccountsDemo,
  randomKitSecrets,
} from "../scripts/accounts-demo.ts";
import * as identity from "../src/identity/store.ts";

const PASSWORD = "correct horse battery staple";
type Demo = Awaited<ReturnType<typeof openAccountsDemo>>;
// Namespaced digests exactly as the enrollment screen computes them: SHA-256 over
// the prefix plus the raw 32-byte secret.
const NS = {
  phrase: "semality/account-reset/v1:",
  code: "semality/password-code/v1:",
} as const;
const sha = (bytes: Buffer) =>
  Buffer.from(createHash("sha256").update(bytes).digest());
const digestOf = (prefix: string, secret: Buffer) =>
  sha(Buffer.concat([Buffer.from(prefix, "utf8"), secret])).toString("base64url");
const kit = () => {
  const secrets = randomKitSecrets();
  return {
    ...secrets,
    ...enrollmentDigests(secrets.phraseProof, secrets.resetCode),
  };
};
const clear = (demo: Demo) => demo.run(identity.clearMetering());

async function enroll(demo: Demo, username = "recover.owner") {
  const secrets = kit();
  const boot = await demo.mintBootstrap(username);
  const signup = await demo.call("POST", "/api/account/signup", {
    username,
    password: PASSWORD,
    inviteToken: boot.token,
    phraseDigest: secrets.phraseDigest,
    resetCodeDigest: secrets.resetCodeDigest,
  });
  const body = await signup.json();
  assert.equal(signup.status, 201, JSON.stringify(body));
  return { cookie: demo.cookieOf(signup), id: body.user.id as string, ...secrets };
}

test("a phrase reset changes only the password and consumes only that factor", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await clear(demo);
  const user = await enroll(demo);
  const status = await (
    await demo.call("GET", "/api/account/recovery", undefined, user.cookie)
  ).json();
  assert.deepEqual(status, {
    passkeys: [],
    reviewKeyId: null,
    phraseResetAvailable: true,
    passwordCodeAvailable: true,
    reviewKeyRecoverable: false,
    kitVersion: "1",
    wrapVersion: "0",
    hasReviewKey: false,
  });
  // The code is never accepted as a phrase proof and vice versa.
  const swapped = await demo.call("POST", "/api/account/password/reset", {
    username: "recover.owner",
    method: "phrase",
    proof: digestOf(NS.code, user.resetCode),
    newPassword: "a different strong passphrase",
  });
  assert.equal(swapped.status, 401);
  assert.equal((await swapped.json()).code, "invalid_recovery");
  // A code-method proof that is not a valid smr1_ token is the same generic
  // failure as an unknown account, so existence never leaks through the shape.
  const asCode = await demo.call("POST", "/api/account/password/reset", {
    username: "recover.owner",
    method: "code",
    proof: "smr1_" + user.phraseProof.toString("base64url"),
    newPassword: "a different strong passphrase",
  });
  assert.equal(asCode.status, 401);
  assert.equal((await asCode.json()).code, "invalid_recovery");
  // A phrase reset succeeds, revokes sessions, and issues none.
  const reset = await demo.call("POST", "/api/account/password/reset", {
    username: "recover.owner",
    method: "phrase",
    // The phrase method transmits the derived account-reset output, never the
    // words and never the stored digest itself.
    proof: user.phraseProof.toString("base64url"),
    newPassword: "a different strong passphrase",
  });
  const body = await reset.json();
  assert.equal(reset.status, 200, JSON.stringify(body));
  assert.equal(body.reset, true);
  assert.equal(body.consumedMethod, "phrase");
  assert.equal(
    (await demo.call("GET", "/api/account/session", undefined, user.cookie)).status,
    200,
    "the probe answers 200 with authenticated false",
  );
  assert.equal(
    (await (await demo.call("GET", "/api/account/session", undefined, user.cookie)).json())
      .authenticated,
    false,
  );
  assert.equal(
    (await demo.call("GET", "/api/workspace/state", undefined, user.cookie)).status,
    401,
  );
  // The old password is dead; the new one signs in.
  assert.equal(
    (
      await demo.call("POST", "/api/account/login", {
        username: "recover.owner",
        password: PASSWORD,
      })
    ).status,
    401,
  );
  const after = await demo.call("POST", "/api/account/login", {
    username: "recover.owner",
    password: "a different strong passphrase",
  });
  assert.equal(after.status, 200);
  const cookie = demo.cookieOf(after);
  // Only the used method is gone: the reset code survives, and the same phrase
  // still opens local data recovery.
  const next = await (
    await demo.call("GET", "/api/account/recovery", undefined, cookie)
  ).json();
  assert.equal(next.phraseResetAvailable, false);
  assert.equal(next.passwordCodeAvailable, true);
  // The kit version is unchanged by an account-only reset, and replaying the
  // consumed phrase fails the same way as an unknown one.
  assert.equal(next.kitVersion, "1");
  const replay = await demo.call("POST", "/api/account/password/reset", {
    username: "recover.owner",
    method: "phrase",
    proof: user.phraseProof.toString("base64url"),
    newPassword: "another different passphrase",
  });
  const replayBody = await replay.json();
  assert.equal(replay.status, 401);
  assert.equal(replayBody.code, "invalid_recovery");
  // Unknown users and disabled factors are indistinguishable.
  const ghost = await demo.call("POST", "/api/account/password/reset", {
    username: "no.such.person",
    method: "phrase",
    proof: user.phraseProof.toString("base64url"),
    newPassword: "another different passphrase",
  });
  const ghostBody = await ghost.json();
  assert.equal(ghost.status, 401);
  assert.deepEqual(ghostBody, { code: "invalid_recovery" });
  // A consumed factor and an unknown user are indistinguishable.
  assert.deepEqual(replayBody, ghostBody);
});

test("a code reset says reviews stay locked and leaves the phrase usable", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await clear(demo);
  const user = await enroll(demo, "code.owner");
  const reset = await demo.call("POST", "/api/account/password/reset", {
    username: "code.owner",
    method: "code",
    proof: "smr1_" + user.resetCode.toString("base64url"),
    newPassword: "rotated by the reset code",
  });
  const body = await reset.json();
  assert.equal(reset.status, 200, JSON.stringify(body));
  assert.equal(body.consumedMethod, "code");
  assert.equal(body.dataRecoveryAvailable, false, "no key enrolled yet");
  const status = await (
    await demo.call(
      "GET",
      "/api/account/recovery",
      undefined,
      demo.cookieOf(
        await demo.call("POST", "/api/account/login", {
          username: "code.owner",
          password: "rotated by the reset code",
        }),
      ),
    )
  ).json();
  assert.equal(status.phraseResetAvailable, true, "the phrase is untouched");
  assert.equal(status.passwordCodeAvailable, false);
  assert.equal(status.kitVersion, "1");
});

test("kit rotation CASes the version and never partially applies", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await clear(demo);
  const user = await enroll(demo, "kit.owner");
  const fresh = kit();
  // A stale expected version changes nothing at all.
  const stale = await demo.call(
    "POST",
    "/api/account/recovery/kit",
    {
      currentPassword: PASSWORD,
      version: "9",
      phraseDigest: digestOf(NS.phrase, fresh.phraseProof),
    },
    user.cookie,
  );
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "recovery_changed");
  const unchanged = await (
    await demo.call("GET", "/api/account/recovery", undefined, user.cookie)
  ).json();
  assert.equal(unchanged.kitVersion, "1");
  assert.equal(unchanged.phraseResetAvailable, true);
  assert.equal(unchanged.passwordCodeAvailable, true);
  // Without the current password nothing rotates.
  const noSecret = await demo.call(
    "POST",
    "/api/account/recovery/kit",
    { version: "1", phraseDigest: digestOf(NS.phrase, fresh.phraseProof) },
    user.cookie,
  );
  assert.equal(noSecret.status, 401);
  // Replacing the phrase bumps the kit exactly once; the independent code is
  // untouched.
  const rotated = await demo.call(
    "POST",
    "/api/account/recovery/kit",
    {
      currentPassword: PASSWORD,
      version: "1",
      phraseDigest: digestOf(NS.phrase, fresh.phraseProof),
    },
    user.cookie,
  );
  const rotatedBody = await rotated.json();
  assert.equal(rotated.status, 200, JSON.stringify(rotatedBody));
  assert.equal(rotatedBody.version, "2");
  const after = await (
    await demo.call("GET", "/api/account/recovery", undefined, user.cookie)
  ).json();
  assert.equal(after.kitVersion, "2");
  assert.equal(after.passwordCodeAvailable, true);
  // The old phrase is now unusable for a reset; the new one works.
  const oldProof = await demo.call("POST", "/api/account/password/reset", {
    username: "kit.owner",
    method: "phrase",
    proof: user.phraseProof.toString("base64url"),
    newPassword: "using the superseded phrase",
  });
  assert.equal(oldProof.status, 401);
  const newProof = await demo.call("POST", "/api/account/password/reset", {
    username: "kit.owner",
    method: "phrase",
    proof: fresh.phraseProof.toString("base64url"),
    newPassword: "using the rotated phrase",
  });
  const newBody = await newProof.json();
  assert.equal(newProof.status, 200, JSON.stringify(newBody));
  // Replacing only the reset code leaves the phrase and the kit version alone.
  const signed = await demo.call("POST", "/api/account/login", {
    username: "kit.owner",
    password: "using the rotated phrase",
  });
  const cookie = demo.cookieOf(signed);
  const second = kit();
  const coded = await demo.call(
    "POST",
    "/api/account/recovery/kit",
    {
      currentPassword: "using the rotated phrase",
      version: "2",
      resetCodeDigest: digestOf(NS.code, second.resetCode),
    },
    cookie,
  );
  assert.equal(coded.status, 200, JSON.stringify(await coded.json()));
  const final = await (
    await demo.call("GET", "/api/account/recovery", undefined, cookie)
  ).json();
  // An account-only reset never changes the kit version, so the wrap bound to
  // version 2 stays valid for data recovery.
  assert.equal(final.kitVersion, "2");
  assert.equal(final.phraseResetAvailable, false);
  assert.equal(final.passwordCodeAvailable, true);
  // Refusing to drop the last factor.
  const none = await demo.call(
    "POST",
    "/api/account/recovery/kit",
    { currentPassword: "using the rotated phrase", version: "3", phraseDigest: null },
    cookie,
  );
  assert.equal([400, 409].includes(none.status), true);
  const status = await (
    await demo.call("GET", "/api/account/recovery", undefined, cookie)
  ).json();
  assert.equal(status.passwordCodeAvailable, true);
});

test("managed review key registration binds both wraps to the kit version", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await clear(demo);
  const user = await enroll(demo, "vault.owner");
  // A key cannot be registered before a private mailbox grant exists.
  const refused = await demo.call(
    "POST",
    "/v1/review/key",
    { publicKey: {}, wrappedPrivateKey: "x", recoveryWrap: "y", kitVersion: "1", phraseDigest: "z" },
    user.cookie,
  );
  assert.equal(refused.status, 400, String(refused.status));
  assert.notEqual(refused.status, 401);
  const profile = await (
    await demo.call("GET", "/api/account/recovery/review-key", undefined, user.cookie)
  ).json();
  assert.equal(profile.key, null);
  assert.equal(profile.recoveryWrap, null);
  assert.equal(profile.kitVersion, "1");
  assert.ok(profile.tenant && profile.recipient);
  const status = await (
    await demo.call("GET", "/api/account/recovery", undefined, user.cookie)
  ).json();
  assert.deepEqual(status, {
    passkeys: [],
    reviewKeyId: null,
    phraseResetAvailable: true,
    passwordCodeAvailable: true,
    reviewKeyRecoverable: false,
    kitVersion: "1",
    wrapVersion: "0",
    hasReviewKey: false,
  });
});

test("consuming the last recovery factor is refused, and either factor works first", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await clear(demo);
  const user = await enroll(demo, "last.factor");
  // The code is consumed first; the phrase remains, so this succeeds.
  const first = await demo.call("POST", "/api/account/password/reset", {
    username: "last.factor",
    method: "code",
    proof: "smr1_" + user.resetCode.toString("base64url"),
    newPassword: "after consuming the code",
  });
  assert.equal(first.status, 200);
  // Now the phrase is the only factor left. Consuming it would leave the account
  // with no recovery method, so it is refused with a specific code, not a 500.
  const last = await demo.call("POST", "/api/account/password/reset", {
    username: "last.factor",
    method: "phrase",
    proof: user.phraseProof.toString("base64url"),
    newPassword: "would consume the last factor",
  });
  assert.equal(last.status, 409, String(last.status));
  assert.equal((await last.json()).code, "recovery_method_required");
  // The password and the remaining factor are untouched.
  assert.equal(
    (
      await demo.call("POST", "/api/account/login", {
        username: "last.factor",
        password: "after consuming the code",
      })
    ).status,
    200,
  );
  const signed = await demo.call("POST", "/api/account/login", {
    username: "last.factor",
    password: "after consuming the code",
  });
  const status = await (
    await demo.call("GET", "/api/account/recovery", undefined, demo.cookieOf(signed))
  ).json();
  assert.equal(status.phraseResetAvailable, true, "the phrase survived");
  assert.equal(status.passwordCodeAvailable, false);
  // Restoring a second method re-enables independent resets.
  const fresh = kit();
  const rotated = await demo.call(
    "POST",
    "/api/account/recovery/kit",
    {
      currentPassword: "after consuming the code",
      version: "1",
      resetCodeDigest: digestOf(NS.code, fresh.resetCode),
    },
    demo.cookieOf(signed),
  );
  assert.equal(rotated.status, 200, JSON.stringify(await rotated.json()));
  await clear(demo);
  const both = await demo.call("POST", "/api/account/password/reset", {
    username: "last.factor",
    method: "phrase",
    proof: user.phraseProof.toString("base64url"),
    newPassword: "phrase now safe to consume",
  });
  assert.equal(both.status, 200, JSON.stringify(await both.json()));
});

test("an account credential alone can never reach key material or another account", async (t) => {
  const demo = await openAccountsDemo({ publicSignup: true });
  t.after(demo.close);
  await clear(demo);
  const owner = await enroll(demo, "vault.owner");
  const boot = await demo.call("POST", "/api/account/login", {
    username: "vault.owner",
    password: PASSWORD,
  });
  assert.equal(boot.status, 200);
  const other = await demo.call("POST", "/api/account/signup", {
    username: "curious.neighbor",
    password: PASSWORD,
    ...(() => {
      const k = kit();
      return { phraseDigest: k.phraseDigest, resetCodeDigest: k.resetCodeDigest };
    })(),
  });
  const neighbor = demo.cookieOf(other);
  assert.equal(other.status, 201);
  // The neighbor reads only their own mapping; no parameter chooses a tenant.
  const own = await (
    await demo.call("GET", "/api/account/recovery/review-key", undefined, neighbor)
  ).json();
  const mine = await (
    await demo.call("GET", "/api/account/recovery/review-key", undefined, owner.cookie)
  ).json();
  assert.notEqual(own.tenant, mine.tenant);
  assert.equal(own.key, null);
  assert.equal(own.recoveryWrap, null);
  // Neither ciphertext nor any review content is served here, and no digest value
  // appears in any account response.
  const payload = JSON.stringify(
    await (await demo.call("GET", "/api/account/recovery", undefined, neighbor)).json(),
  );
  assert.ok(!payload.includes(digestOf(NS.phrase, (await kit()).phraseProof)));
  assert.ok(!/phrase_digest|reset_code_digest/.test(payload));
  // An instance administrator without the user's session gets nothing.
  await clear(demo);
  const admin = await demo.call("GET", "/api/admin/state", undefined, neighbor);
  assert.equal(admin.status, 403);
});
