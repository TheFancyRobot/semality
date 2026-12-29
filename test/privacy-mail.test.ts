import assert from "node:assert/strict";
import { MailHtmlLimit, visibleMailText } from "../src/providers/visible-mail-text.ts";
import { previewTree } from "../src/providers/preview-format.ts";
import { assess } from "../src/review/triage.js";
import { passagesFor } from "../src/attention.ts";
import { summaryPassages } from "../src/tasks/summarize.ts";
import { test } from "node:test";
import { ConfigProvider, Effect } from "effect";
import {
  mailboxRedactionEnabled,
  onlyRedactionMarkers,
  sanitizeMailbox,
} from "../src/mail-privacy.ts";
import { detector } from "./fixtures/privacy-detector.ts";

test("only a query reduced to privacy markers loses semantic ranking", () => {
  for (const query of ["[EMAIL]", "“[PERSON]”", "[DOB], [ACCOUNT]/[ID]", "[SECRET][URL]… [PII]"])
    assert.equal(onlyRedactionMarkers(query), true);
  for (const query of ["", "?", "[invoice]", "[PERSON] 12", "🚲 [EMAIL]", "[PERSON] 東京"])
    assert.equal(onlyRedactionMarkers(query), false);
});

test("mailbox redaction defaults on and requires an explicit boolean setting", async (t) => {
  const original = process.env.PII_REDACTION_ENABLED;
  t.after(() => {
    if (original === undefined) delete process.env.PII_REDACTION_ENABLED;
    else process.env.PII_REDACTION_ENABLED = original;
  });
  delete process.env.PII_REDACTION_ENABLED;
  const enabled = () => Effect.runPromise(mailboxRedactionEnabled);
  assert.equal(await enabled(), true);
  for (const [setting, expected] of [
    ["true", true],
    [" FaLsE ", false],
  ] as const) {
    process.env.PII_REDACTION_ENABLED = setting;
    assert.equal(await enabled(), expected);
  }
  for (const setting of ["", " ", "off", "0", "typo"]) {
    process.env.PII_REDACTION_ENABLED = setting;
    await assert.rejects(enabled(), { code: "invalid_pii_redaction_setting" });
  }
});

const project = (url: string, ...args: Parameters<typeof sanitizeMailbox>) =>
  Effect.runPromise(
    sanitizeMailbox(...args).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ PRESIDIO_URL: url }),
      ),
    ),
  );

test("real-mail projection masks secrets before local analysis and applies code-point offsets and overlapping spans", async (t) => {
  const { requested: textRequests, url } = await detector(t, (text) => {
    const points = Array.from(text);
    const offset = points.indexOf("梧");
    if (offset < 0) return [];
    return [
      { entity_type: "PERSON", start: offset, end: offset + 3, score: 0.6 },
      {
        entity_type: "LOCATION",
        start: offset + 2,
        end: offset + 4,
        score: 0.6,
      },
    ];
  });
  const credentials = [
    "smr1_" + "c".repeat(43), "whsec_" + "d".repeat(43),
    "e".repeat(64), "f".repeat(64), "DatabaseMarker", "PrivatePhraseMarker",
  ];
  const dirty = [
    "🚲 Payment to 梧abcd was $42 on March 1.",
    "Contact Dana Example using dana@example.test",
    "https://reset.example.test/p?key=ResetMarker",
    "code: 847231",
    "authentication code is 173 902",
    "Bearer CanaryAccessToken",
    "_app_" + "a".repeat(64) + "_",
    "__review_" + "b".repeat(64) + "__",
    "_" + credentials[0] + "_", credentials[1],
    "MAILBOX_NEXT_REFRESH_KEY=" + credentials[2],
    "OWNER_TOKEN=" + credentials[3],
    "postgresql://user:DatabaseMarker@127.0.0.1/semality",
    "Recovery phrase: secret words PrivatePhraseMarker",
    'password="a private phrase"',
    "DOB: 01/02/2003",
    "account number: A1234789",
    "4111 1111 1111 1111",
    "-----BEGIN PRIVATE KEY-----",
    "SecretKeyMarker",
    "-----END PRIVATE KEY-----",
    "-- ",
    "SignatureMarker",
  ].join("\n");
  const result = await project(url, "Dana Example receipt", dirty, [
    "Dana Example",
  ]);
  assert.deepEqual(result.subject, "[PERSON] receipt");
  assert.match(result.body, /🚲 Payment to \[PII\]d was \$42 on March 1/);
  for (const secret of [
    ...credentials,
    "847231",
    "173 902",
    "CanaryAccessToken",
    "app_",
    "review_",
    "a private phrase",
    "Dana Example",
    "dana@example",
    "ResetMarker",
    "A1234789",
    "01/02/2003",
    "4111",
    "SecretKeyMarker",
    "SignatureMarker",
  ]) {
    assert.ok(!textRequests.some((text) => text.includes(secret)));
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.equal(textRequests.length, 2);
});

test("copied provider settings and JSON credentials stay out of detector input and projections", async t => {
  const { requested, url } = await detector(t, () => []);
  const body = [
    "export GMAIL_WEB_CLIENT_SECRET=AlphaMarker-/=+",
    "GMAIL_CLIENT_SECRET='BetaMarker and spaces'",
    "HOTMAIL_WEB_CLIENT_SECRET=GammaMarker",
    "MICROSOFT365_WEB_CLIENT_SECRET='WorkMarker~+&='",
    "AZURE_OPENAI_API_KEY=DeltaMarker",
    "DASHBOARD_PASSWORD='EpsilonMarker; more'",
    "TRAINING_STORAGE_KEY=ZetaMarker",
    "INFERENCE_PROXY_TOKEN=EtaMarker",
    "HF_TOKEN=ThetaMarker",
    "MAILBOX_NEXT_REFRESH_KEY=\n" + "a".repeat(64),
    '{"access_token":\n "MultilineMarker", "amount": "$61.42"}',
    JSON.stringify({ client_secret: 'quote" in IotaMarker', refresh_token: "KappaMarker", total: "$44.30" }),
    "GMAIL_WEB_CLIENT_SECRET=",
    "GMAIL_WEB_CLIENT_ID=public-id",
  ].join("\n");
  const result = await project(url, "TRAINING_COLLECTOR_TOKEN=SubjectMarker", body);
  assert.equal(requested.length, 2);
  assert.doesNotMatch(JSON.stringify([result, requested]), /Marker|and spaces|; more|a{64}/);
  assert.match(result.body, /\$44\.30/);
  assert.match(result.body, /\$61\.42/);
  assert.match(result.body, /GMAIL_WEB_CLIENT_ID=public-id/);
});

test("new inline answers are redacted and separated before inference while history stays out of detection", async t => {
  const { url, requested } = await detector(t, () => []);
  const inline = "Please review the invoice for a@example.org.";
  const body = ["Paid.", "On Tuesday, Someone wrote:", "> OldMarker", inline, "> EarlierMarker",
    "Password: KeyMarker", "-- ", "SignatureMarker"].join("\r\n");
  const clean = await project(url, "Receipt", body);
  assert.deepEqual(passagesFor(clean).parts.slice(1).map(p => p.text),
    ["Paid.", "Please review the invoice for [EMAIL].", "[SECRET]"]);
  const authored = "On Friday we close the books.\nPlease send the signed form.\nAs the note said, they wrote: it is urgent.";
  const mixed = await project(url, "", authored + "\nOn Friday, Someone wrote: OldMarker");
  assert.equal(mixed.body, authored);
  const reply = await project(url, "", "Done.\nOn Tuesday, Alex Jr. <alex@example.org> wrote:\nPlease send OldMarker.");
  assert.equal(reply.body, "Done.");
  for (const tag of ['blockquote', 'div class="gmail_quote other"', 'div class="yahoo_quoted"']) {
    const html = '<p>Paid.</p><' + tag + '>OldMarker</' + tag.split(" ")[0] + '><p>' + inline + '</p>';
    const projected = await project(url, "Receipt", visibleMailText(html));
    assert.deepEqual(passagesFor(projected).parts.slice(1).map(p => p.text),
      ["Paid.", "Please review the invoice for [EMAIL]."]);
  }
  assert.doesNotMatch(JSON.stringify(requested), /Marker|Someone|@example/);
});

test("HTML-only replies retain new answers inside Gmail and Yahoo quote wrappers", async t => {
  const { url, requested } = await detector(t, () => []);
  const answer = "Please send the invoice by Friday.";
  for (const wrapper of ["gmail_quote", "yahoo_quoted"]) {
    const html = `<div class="other ${wrapper}"><div class="gmail_attr">Am Mo., 5. Jan. 2026 schrieb Kim:</div>
      <blockquote class="${wrapper}">Can you pay?</blockquote><div>${answer}</div>
      <div><blockquote>Regards</blockquote></div></div>`;
    const body = visibleMailText(html);
    assert.equal(body, answer);
    const clean = await project(url, "Re: Follow-up", body);
    assert.equal(assess(clean).kind, "action");
    assert.deepEqual(passagesFor(clean).parts.slice(1).map(p => p.text), [answer]);
    assert.deepEqual(summaryPassages([{ ...clean, messageId: "1", receivedAt: "2026-12-15" }])
      .passages.map(p => p.quote), [answer]);
    const [preview] = previewTree(html);
    assert.ok(typeof preview !== "string" && !preview.quoted);
    assert.ok(preview.children.some(n => typeof n !== "string" && !n.quoted && n.children.includes(answer)));
    assert.ok(preview.children.some(n => typeof n !== "string" && n.quoted && n.children.includes("Can you pay?")));
    for (const attr of ["hidden", 'style="display:none"', 'aria-hidden="true"'])
      assert.equal(visibleMailText(`<div class="${wrapper}">OldMarker<blockquote ${attr}>Hidden</blockquote></div>`), "");
    const multiple = `<div class="${wrapper}"><section>First.<blockquote>OldMarker</blockquote>Second.</section>
      <div class="${wrapper}">EarlierMarker</div>Third.</div>`;
    assert.deepEqual(passagesFor({subject:"", body:visibleMailText(multiple)}).parts.map(p => p.text),
      ["First.", "Second.", "Third."]);
  }
  assert.doesNotMatch(JSON.stringify(requested), /Kim|Can you pay|Regards/);
  assert.throws(() => visibleMailText('<div class="gmail_quote">' + "<br>".repeat(20001) + "<blockquote>x</blockquote></div>"), MailHtmlLimit);
});

test("excessive quote fragments stop the projection and cannot produce a complete assessment", async t => {
  const { url, requested } = await detector(t, () => []);
  const mail = { subject: "", body: "A\n> B\n".repeat(10_000) + "C", receivedAt: "2026-12-15", messageId: "1" };
  await assert.rejects(project(url, mail.subject, mail.body), {code: "mail_privacy_input_too_large"});
  assert.deepEqual(requested, []);
  assert.equal(passagesFor(mail).clipped, true);
  assert.deepEqual(summaryPassages([mail]), { clipped: true, passages: [] });
});

test("malformed spans, out-of-bounds offsets and an unavailable detector stop the projection", async (t) => {
  let value: unknown = [{ entity_type: "PERSON", start: 0, end: 80, score: 1 }];
  const { url, requested } = await detector(t, () => value);
  await assert.rejects(project(url, "Alice", "private"), {
    code: "local_privacy_analysis_failed",
  });
  value = { server_error: "sensitive response text" };
  await assert.rejects(project(url, "Alice", "private"), {
    code: "local_privacy_analysis_failed",
  });
  assert.equal(requested.length, 2);
  value = new Response("raw error", { status: 503 });
  await assert.rejects(project(url, "Alice", "private"), {
    code: "local_privacy_analysis_failed",
  });
});

test("display names mask whole names without changing secret placeholders or other words", async (t) => {
  const { url, requested } = await detector(t, () => []);
  const displayNames = ["Ann", "SECRET", "[URL]", "李小龍", "A. Example"];
  const result = await project(url, "Ann's Annual update", "李小龍 and A. Example. password=redact-this", displayNames);
  assert.deepEqual(result, {
    subject: "[PERSON]'s Annual update",
    body: "[PERSON] and [PERSON]. [SECRET]",
  });
  assert.deepEqual(requested, [result.subject, result.body]);
});

test("oversize input and external analyzer URLs fail before any network call", async (t) => {
  const { url, requested } = await detector(t, () => []);
  await assert.rejects(
    project("https://external.example.test/analyze", "private", "body"),
    {
      code: "invalid_local_privacy_endpoint",
    },
  );
  await assert.rejects(project(url, "", "x".repeat(1024 * 1024 + 1)), {
    code: "mail_privacy_input_too_large",
  });
  assert.equal(requested.length, 0);
});

test("long mail uses overlapping windows and discards the whole projection if a later window fails", async (t) => {
  const marker = "Sensitive Person";
  let outage = false;
  let call = 0;
  const { url, requested } = await detector(t, (text) => {
    call++;
    if (outage && call === 2) return new Response("failed", { status: 503 });
    const i = text.indexOf(marker);
    if (i === -1) return [];
    const start = Array.from(text.slice(0, i)).length;
    return [
      { entity_type: "PERSON", start, end: start + marker.length, score: 0.9 },
    ];
  });
  const prefix = "🚲" + "x".repeat(65530);
  const suffix = " available.";
  const body = prefix + marker + suffix;
  const projected = await project(url, "", body);
  assert.equal(projected.body, prefix + "[PERSON]" + suffix);
  assert.equal(requested.length, 2);
  assert.ok(requested.every((s) => Array.from(s).length <= 65536));
  outage = true;
  call = 0;
  await assert.rejects(project(url, "", body), {
    code: "local_privacy_analysis_failed",
  });
  assert.equal(call, 2);
});
