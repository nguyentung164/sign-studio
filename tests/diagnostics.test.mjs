import test from "node:test";
import assert from "node:assert/strict";
import { redactLog } from "../src/lib/redactLog.ts";

test("shared diagnostic hides credentials, account, device and local username", () => {
  const input = "user@example.invalid 00008110-0011223344556677 C:\\Users\\ExampleUser\\app.ipa " +
    "https://example.invalid/ipa?token=private password=\"some password\" 123456 Bearer secret.token " +
    "ApplicationVerificationFailed";
  const safe = redactLog(input);
  assert.doesNotMatch(safe, /user@|00008110|ExampleUser|private|some password|123456|secret.token/);
  assert.match(safe, /ApplicationVerificationFailed/);
});
