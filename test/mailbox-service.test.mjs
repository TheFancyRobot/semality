import { test } from "node:test";
import assert from "node:assert/strict";
import { servicePlan } from "../scripts/mailbox-service.mjs";

test("service plan pins the checkout and captures output in the private settings directory", () => {
  const plan = servicePlan({ root: "/Users/example/Semality", home: "/Users/example", uid: 501 });
  assert.equal(plan.label, "com.semality.mailbox");
  assert.equal(plan.plistPath, "/Users/example/Library/LaunchAgents/com.semality.mailbox.plist");
  assert.equal(plan.domain, "gui/501");
  assert.match(plan.plist, /<key>WorkingDirectory<\/key>\s*<string>\/Users\/example\/Semality<\/string>/);
  assert.match(plan.plist, /<string>exec npm run mailbox:run<\/string>/);
  assert.match(plan.plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plan.plist, /\.secrets\/mailbox\/service\.log/);
});

test("service plan escapes XML in the checkout path", () => {
  const plan = servicePlan({ root: "/tmp/a&b", home: "/tmp/home", uid: 501 });
  assert.match(plan.plist, /<string>\/tmp\/a&amp;b<\/string>/);
});
